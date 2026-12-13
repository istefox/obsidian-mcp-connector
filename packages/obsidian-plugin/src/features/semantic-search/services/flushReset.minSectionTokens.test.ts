import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { wireSemanticSearch, withMinSectionRealign } from "./productionWiring";
import { createEmbeddingGemmaProvider } from "./embeddingGemmaProvider";
import { createNativeEmbeddingProvider } from "./nativeEmbeddingProvider";
import {
  createEmbeddingStore,
  type EmbeddingRecord,
  type VaultAdapter,
} from "./store";
import type { SemanticIndexer } from "./indexer";
import { applySettings } from "../index";
import {
  mockPlugin,
  resetMockVault,
  setMockFile,
  setMockFileStat,
} from "$/test-setup";

/** In-memory adapter whose first matching call can be parked. */
function gatedAdapter() {
  const f = new Map<string, string>();
  const b = new Map<string, ArrayBuffer>();
  let armed: { match: (p: string, d: ArrayBuffer) => boolean } | null = null;
  let reached!: () => void;
  let open!: () => void;
  let hit = new Promise<void>((r) => (reached = r));
  let gate = new Promise<void>((r) => (open = r));
  const adapter: VaultAdapter = {
    exists: async (p) => f.has(p) || b.has(p),
    read: async (p) => {
      const v = f.get(p);
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v;
    },
    write: async (p, d) => void f.set(p, d),
    readBinary: async (p) => {
      const v = b.get(p);
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v.slice(0);
    },
    writeBinary: async (p, d) => {
      if (armed?.match(p, d)) {
        armed = null;
        reached();
        await gate;
      }
      b.set(p, d.slice(0));
    },
    remove: async (p) => {
      f.delete(p);
      b.delete(p);
    },
    mkdir: async () => {},
  };
  return {
    adapter,
    files: f,
    /** Park the next non-empty segment write, after the flush's snapshot. */
    parkNextNonEmptyWrite() {
      hit = new Promise<void>((r) => (reached = r));
      gate = new Promise<void>((r) => (open = r));
      armed = { match: (_p, d) => d.byteLength > 0 };
    },
    hit: () => hit,
    release: () => open(),
  };
}

const rec = (chunkId: string, filePath: string): EmbeddingRecord => ({
  chunkId,
  filePath,
  heading: null,
  contentHash: "h",
  offset: 0,
  vector: new Float32Array([1, 0, 0, 0]),
});

const opts = (adapter: VaultAdapter) => ({
  adapter,
  binPath: "/p/e.bin",
  indexPath: "/p/e.index.json",
  vectorDim: 4,
  minSectionTokens: 20,
});

describe("store: a flush snapshots once, a reset in the middle cannot relabel old records (R1)", () => {
  test("reset to 5 after the flush's snapshot: a fresh init finds no old record, tagged 5", async () => {
    const g = gatedAdapter();
    const store = createEmbeddingStore(opts(g.adapter));
    await store.init();
    await store.upsert([rec("a#0", "a.md"), rec("b#0", "b.md")]);

    g.parkNextNonEmptyWrite();
    const flushing = store.flush(); // snapshot taken, parked on the first write
    await g.hit();
    const resetting = store.resetMinSectionTokens?.(5);
    g.release();
    await Promise.all([flushing, resetting]);

    const fresh = createEmbeddingStore(opts(g.adapter));
    await fresh.init();
    expect(fresh.size()).toBe(0);
    expect(fresh.hasRecords("a.md")).toBe(false);
    expect(fresh.hasRecords("b.md")).toBe(false);
    expect((await fresh.probe())?.minSectionTokens).toBe(5);
  });

  test("a write landing during the flush's I/O is flushed by the next flush, not lost", async () => {
    const g = gatedAdapter();
    const store = createEmbeddingStore(opts(g.adapter));
    await store.init();
    await store.upsert([rec("a#0", "a.md")]);

    g.parkNextNonEmptyWrite();
    const flushing = store.flush();
    await g.hit();
    await store.upsert([rec("c#0", "c.md")]); // dirties its segment mid-flush
    g.release();
    await flushing;
    await store.flush();

    const fresh = createEmbeddingStore(opts(g.adapter));
    await fresh.init();
    expect(fresh.hasRecords("a.md")).toBe(true);
    expect(fresh.hasRecords("c.md")).toBe(true);
  });

  test("a failed flush hands its batch back: the next flush writes it", async () => {
    const g = gatedAdapter();
    let fail = true;
    const flaky: VaultAdapter = {
      ...g.adapter,
      writeBinary: async (p, d) => {
        if (fail) {
          fail = false;
          throw new Error("disk full");
        }
        return g.adapter.writeBinary(p, d);
      },
    };
    const store = createEmbeddingStore(opts(flaky));
    await store.init();
    await store.upsert([rec("a#0", "a.md")]);
    await expect(store.flush()).rejects.toThrow("disk full");
    await store.flush();
    const fresh = createEmbeddingStore(opts(g.adapter));
    await fresh.init();
    expect(fresh.hasRecords("a.md")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Wiring harness (DLC rebuild + teardown), no indexer spies.
// ---------------------------------------------------------------------------

const turn = () => new Promise<void>((r) => setImmediate(r));
const until = async (done: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await turn();
};
const words = (n: number) =>
  Array.from({ length: n }, (_, i) => `word${i}`).join(" ");

function host(
  semanticSearch: Record<string, unknown>,
  adapter: VaultAdapter,
  note = `# T\n\n${words(11)}\n\n## U\n\n${words(40)}`,
) {
  resetMockVault();
  let data: Record<string, unknown> = { semanticSearch };
  const plugin = mockPlugin({
    loadData: async () => data,
    saveData: async (next: unknown) => {
      data = next as Record<string, unknown>;
    },
  });
  const app = plugin.app as unknown as { vault: Record<string, unknown> };
  app.vault.adapter = adapter;
  app.vault.configDir = ".obsidian";
  (plugin.manifest as { dir?: string }).dir = "/p";
  setMockFile("Notes/n.md", note);
  setMockFileStat("Notes/n.md", { mtime: 1 });
  return plugin;
}

const restores: Array<() => void> = [];
afterEach(() => {
  for (const r of restores.splice(0)) r();
});

function standInGemma() {
  const proto = Object.getPrototypeOf(
    createEmbeddingGemmaProvider(async () => {
      throw new Error("no model");
    }),
  ) as {
    embed: (t: string[]) => Promise<Float32Array[]>;
    getMaxInputTokens: () => Promise<number>;
  };
  const embed = spyOn(proto, "embed").mockImplementation(async (t) =>
    t.map(() => new Float32Array(768).fill(1)),
  );
  const tokens = spyOn(proto, "getMaxInputTokens").mockResolvedValue(512);
  restores.push(() => {
    embed.mockRestore();
    tokens.mockRestore();
  });
  return embed;
}

describe("DLC startRebuildFor (R1): a flush in flight while the rebuild realigns", () => {
  test("old records never end up on disk tagged with the new threshold", async () => {
    standInGemma();
    const g = gatedAdapter();
    const plugin = host(
      { provider: "embedding-gemma", indexingMode: "live" },
      g.adapter,
    );
    const state = (await wireSemanticSearch(plugin))!;
    try {
      state.startRebuildFor?.("embedding-gemma-300m");
      await until(
        () => state.isRebuildingFor?.("embedding-gemma-300m") === false,
      );
      const store = state.registry!.storeFor("embedding-gemma-300m", 768);
      expect(store.minSectionTokens?.()).toBe(20);
      expect(store.hasRecords("Notes/n.md")).toBe(true);

      // A flush of old records parks after its snapshot...
      await store.upsert([
        { ...rec("stale#0", "stale.md"), vector: new Float32Array(768) },
      ]);
      g.parkNextNonEmptyWrite();
      const flushing = store.flush();
      await g.hit();
      // ...while the user saves 5 and the rebuild realigns the store.
      await applySettings(plugin, state, {
        ...state.settings,
        minSectionTokens: 5,
      });
      state.startRebuildFor?.("embedding-gemma-300m");
      g.release();
      await flushing;
      await until(
        () => state.isRebuildingFor?.("embedding-gemma-300m") === false,
      );
      await store.flush();

      expect(store.minSectionTokens?.()).toBe(5);
      // On disk: no old record, and every segment that holds records
      // carries the new tag (the default 20 is the absent field).
      const indexes = [...g.files.entries()].filter(
        ([p, v]) => p.endsWith(".json") && v.includes('"records"'),
      );
      expect(indexes.length).toBeGreaterThan(0);
      for (const [, v] of indexes) {
        expect(v).not.toContain("stale.md");
        const parsed = JSON.parse(v) as {
          records: unknown[];
          minSection?: number;
        };
        if (parsed.records.length > 0) expect(parsed.minSection).toBe(5);
      }
      expect(store.hasRecords("stale.md")).toBe(false);
      expect(store.hasRecords("Notes/n.md")).toBe(true);
    } finally {
      await state.teardown();
    }
  });
});

describe("withMinSectionRealign: teardown during the preflight (R2)", () => {
  function fakeInner() {
    const calls: string[] = [];
    const inner: SemanticIndexer = {
      start: async () => void calls.push("start"),
      stop: async () => void calls.push("stop"),
      rebuildAll: async () => void calls.push("rebuildAll"),
      flush: async () => void calls.push("flush"),
      pending: () => 0,
    };
    return { inner, calls };
  }
  function gate() {
    let open!: () => void;
    const p = new Promise<void>((r) => (open = r));
    return { p, open };
  }

  test("start stopped while realigning never reaches the inner indexer", async () => {
    const { inner, calls } = fakeInner();
    const g = gate();
    const w = withMinSectionRealign(inner, () => g.p);
    const starting = w.start();
    const stopping = w.stop();
    g.open();
    await Promise.all([starting, stopping]);
    expect(calls).toEqual(["stop"]);
  });

  test("a forced rebuild stopped while realigning never reaches the inner indexer", async () => {
    const { inner, calls } = fakeInner();
    const g = gate();
    const w = withMinSectionRealign(inner, () => g.p);
    const rebuilding = w.rebuildAll();
    await turn();
    const stopping = w.stop();
    g.open();
    await Promise.all([rebuilding, stopping]);
    expect(calls).not.toContain("rebuildAll");
    expect(calls.at(-1)).toBe("stop");
  });

  test("stop waits for the realign to finish before stopping the inner indexer", async () => {
    const { inner, calls } = fakeInner();
    const g = gate();
    let realigned = false;
    const w = withMinSectionRealign(inner, async () => {
      await g.p;
      realigned = true;
    });
    void w.start();
    const stopping = w.stop();
    await turn();
    expect(calls).toEqual([]);
    g.open();
    await stopping;
    expect(realigned).toBe(true);
  });

  test("after stop, a new start works again (retry path)", async () => {
    const { inner, calls } = fakeInner();
    const w = withMinSectionRealign(inner, async () => {});
    await w.stop();
    await w.start();
    await w.rebuildAll();
    expect(calls).toEqual(["stop", "start", "flush", "rebuildAll"]);
  });
});

describe("wiring teardown while a start or rebuild is still realigning (R2)", () => {
  test("DLC: no indexer starts and nothing embeds after teardown", async () => {
    const embed = standInGemma();
    const g = gatedAdapter();
    // Realign needs the store open: park its first read so teardown comes
    // while the preflight is still waiting.
    let held: (() => void) | null = null;
    const slowExists = new Promise<void>((r) => (held = r));
    let arm = false;
    const adapter: VaultAdapter = {
      ...g.adapter,
      exists: async (p) => {
        if (arm) await slowExists;
        return g.adapter.exists(p);
      },
    };
    const plugin = host(
      {
        provider: "embedding-gemma",
        indexingMode: "live",
        minSectionTokens: 5,
      },
      adapter,
    );
    const state = (await wireSemanticSearch(plugin))!;
    arm = true;
    state.startRebuildFor?.("embedding-gemma-300m");
    const tearing = state.teardown();
    await turn();
    held!();
    await tearing;
    await until(
      () => state.isRebuildingFor?.("embedding-gemma-300m") === false,
    );
    expect(embed).not.toHaveBeenCalled();
    expect(state.dlcIndexers?.size ?? 0).toBe(0);
  });

  test("native: a rebuild requested before teardown starts nothing after it", async () => {
    const proto = Object.getPrototypeOf(
      createNativeEmbeddingProvider({
        embed: async () => new Float32Array(384),
        embedBatch: async () => [],
        unload: async () => undefined,
        isLoaded: () => true,
      }),
    ) as {
      embed: (t: string[]) => Promise<Float32Array[]>;
      getMaxInputTokens: () => Promise<number>;
    };
    const embed = spyOn(proto, "embed").mockImplementation(async (t) =>
      t.map(() => new Float32Array(384).fill(1)),
    );
    const tokens = spyOn(proto, "getMaxInputTokens").mockResolvedValue(512);
    restores.push(() => {
      embed.mockRestore();
      tokens.mockRestore();
    });
    const g = gatedAdapter();
    let held!: () => void;
    const slow = new Promise<void>((r) => (held = r));
    let arm = false;
    const adapter: VaultAdapter = {
      ...g.adapter,
      exists: async (p) => {
        if (arm) await slow;
        return g.adapter.exists(p);
      },
    };
    const plugin = host(
      { provider: "native", indexingMode: "live", minSectionTokens: 5 },
      adapter,
    );
    const state = (await wireSemanticSearch(plugin))!;
    arm = true;
    const starting = state.indexer!.start();
    const rebuilding = state.indexer!.rebuildAll();
    const tearing = state.teardown();
    await turn();
    held();
    await Promise.allSettled([starting, rebuilding, tearing]);
    expect(embed).not.toHaveBeenCalled();
  });
});
