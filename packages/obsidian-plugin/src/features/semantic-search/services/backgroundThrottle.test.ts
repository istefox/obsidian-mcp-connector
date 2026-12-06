import { describe, expect, test } from "bun:test";
import {
  createBackgroundThrottleGuard,
  withFullSpeedRebuild,
  type WebContentsLike,
} from "./backgroundThrottle";
import type { SemanticIndexer } from "./indexer";

function fakeWc() {
  const calls: boolean[] = [];
  const wc: WebContentsLike = {
    setBackgroundThrottling: (v) => void calls.push(v),
  };
  return { wc, calls };
}

function fakeIndexer(
  rebuild: () => Promise<void>,
  stop: () => Promise<void> = async () => {},
): SemanticIndexer {
  return {
    start: rebuild,
    rebuildAll: rebuild,
    stop,
    flush: async () => {},
    pending: () => 0,
  };
}

describe("backgroundThrottle guard", () => {
  test("off: never touches webContents", () => {
    const { wc, calls } = fakeWc();
    const g = createBackgroundThrottleGuard({
      enabled: () => false,
      getWebContents: () => wc,
    });
    g.acquire()();
    g.releaseAll();
    expect(calls).toEqual([]);
  });

  test("on: disables, then restores once", () => {
    const { wc, calls } = fakeWc();
    const g = createBackgroundThrottleGuard({
      enabled: () => true,
      getWebContents: () => wc,
    });
    const release = g.acquire();
    expect(calls).toEqual([false]);
    release();
    release();
    expect(calls).toEqual([false, true]);
  });

  test("overlapping holders restore only after the last one", () => {
    const { wc, calls } = fakeWc();
    const g = createBackgroundThrottleGuard({
      enabled: () => true,
      getWebContents: () => wc,
    });
    const a = g.acquire();
    const b = g.acquire();
    a();
    expect(calls).toEqual([false]);
    b();
    expect(calls).toEqual([false, true]);
  });

  test("releaseAll closes the guard: later acquires never disable throttling", () => {
    const { wc, calls } = fakeWc();
    const g = createBackgroundThrottleGuard({
      enabled: () => true,
      getWebContents: () => wc,
    });
    g.acquire();
    g.releaseAll();
    g.acquire()();
    expect(calls).toEqual([false, true]);
  });

  test("no webContents available is a silent no-op", () => {
    const g = createBackgroundThrottleGuard({
      enabled: () => true,
      getWebContents: () => null,
    });
    expect(() => g.acquire()()).not.toThrow();
  });

  test("a throwing webContents does not break the caller", () => {
    const wc: WebContentsLike = {
      setBackgroundThrottling: () => {
        throw new Error("boom");
      },
    };
    const g = createBackgroundThrottleGuard({
      enabled: () => true,
      getWebContents: () => wc,
    });
    expect(() => g.acquire()()).not.toThrow();
  });

  test("the toggle is read at acquire time", () => {
    const { wc, calls } = fakeWc();
    let on = false;
    const g = createBackgroundThrottleGuard({
      enabled: () => on,
      getWebContents: () => wc,
    });
    g.acquire()();
    on = true;
    g.acquire()();
    expect(calls).toEqual([false, true]);
  });
});

describe("withFullSpeedRebuild", () => {
  const setup = () => {
    const { wc, calls } = fakeWc();
    const guard = createBackgroundThrottleGuard({
      enabled: () => true,
      getWebContents: () => wc,
    });
    return { calls, guard };
  };

  test("finished rebuild restores", async () => {
    const { calls, guard } = setup();
    await withFullSpeedRebuild(
      fakeIndexer(async () => {}),
      guard,
    ).rebuildAll();
    expect(calls).toEqual([false, true]);
  });

  test("failed rebuild restores and rethrows", async () => {
    const { calls, guard } = setup();
    const idx = withFullSpeedRebuild(
      fakeIndexer(async () => {
        throw new Error("fail");
      }),
      guard,
    );
    await expect(idx.rebuildAll()).rejects.toThrow("fail");
    expect(calls).toEqual([false, true]);
  });

  test("start without initial rebuild does not touch throttling", async () => {
    const { calls, guard } = setup();
    await withFullSpeedRebuild(
      fakeIndexer(async () => {}),
      guard,
    ).start({
      initialRebuild: false,
    });
    expect(calls).toEqual([]);
  });

  test("stop (plugin unload) restores even if the rebuild never settles", async () => {
    const { calls, guard } = setup();
    const idx = withFullSpeedRebuild(
      fakeIndexer(() => new Promise<void>(() => {})),
      guard,
    );
    void idx.rebuildAll();
    expect(calls).toEqual([false]);
    await idx.stop();
    expect(calls).toEqual([false, true]);
  });

  test("one indexer's stop does not restore while another still rebuilds", async () => {
    const { calls, guard } = setup();
    let finishDlc!: () => void;
    const dlc = withFullSpeedRebuild(
      fakeIndexer(() => new Promise<void>((r) => (finishDlc = r))),
      guard,
    );
    const native = withFullSpeedRebuild(
      fakeIndexer(async () => {
        throw new Error("start failed");
      }),
      guard,
    );
    const dlcRun = dlc.rebuildAll();
    await expect(native.start()).rejects.toThrow("start failed");
    await native.stop();
    expect(calls).toEqual([false]);
    finishDlc();
    await dlcRun;
    expect(calls).toEqual([false, true]);
  });

  test("unload restores before a draining stop settles, and only once", async () => {
    const { calls, guard } = setup();
    let unblock!: () => void;
    const drain = new Promise<void>((r) => (unblock = r));
    const idx = withFullSpeedRebuild(
      fakeIndexer(
        () => drain,
        () => drain,
      ),
      guard,
    );
    const run = idx.rebuildAll();
    guard.releaseAll();
    const stopping = idx.stop();
    expect(calls).toEqual([false, true]);
    unblock();
    await Promise.all([run, stopping]);
    expect(calls).toEqual([false, true]);
  });
});
