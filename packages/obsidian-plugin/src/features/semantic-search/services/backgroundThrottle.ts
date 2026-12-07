import { logger } from "$/shared/logger";
import type { RebuildOpts, SemanticIndexer, StartOpts } from "./indexer";

/**
 * The slice of Electron's `WebContents` this module uses.
 */
export interface WebContentsLike {
  setBackgroundThrottling(allowed: boolean): void;
}

/**
 * Finds the current window's `webContents`, or `null` where there is
 * none (mobile, a future Electron without `remote`). Every step is
 * feature-checked: an absent piece means a no-op, never an error.
 */
export function getElectronWebContents(): WebContentsLike | null {
  try {
    const req = (globalThis as { require?: (id: string) => unknown }).require;
    if (typeof req !== "function") return null;
    const electron = req("electron") as {
      remote?: { getCurrentWebContents?: () => unknown };
    } | null;
    const wc = electron?.remote?.getCurrentWebContents?.() as
      | Partial<WebContentsLike>
      | null
      | undefined;
    return typeof wc?.setBackgroundThrottling === "function"
      ? (wc as WebContentsLike)
      : null;
  } catch {
    return null;
  }
}

export interface BackgroundThrottleGuard {
  /**
   * Turns background throttling off while the returned release has not
   * run. Reference counted: it goes back on when the last holder
   * releases. A no-op when the option is off or no webContents exists.
   * Releasing twice is harmless.
   */
  acquire(): () => void;
  /**
   * Releases every holder at once and closes the guard for good: later
   * `acquire()` calls are no-ops. For plugin unload, where a rebuild
   * queued behind a layout-ready callback must not switch throttling
   * off after the unload began.
   */
  releaseAll(): void;
}

export function createBackgroundThrottleGuard(deps: {
  enabled: () => boolean;
  getWebContents?: () => WebContentsLike | null;
}): BackgroundThrottleGuard {
  const getWebContents = deps.getWebContents ?? getElectronWebContents;
  const holders = new Set<symbol>();
  let closed = false;
  // The webContents we switched off, so the restore hits the same one.
  let held: WebContentsLike | null = null;

  const set = (wc: WebContentsLike, allowed: boolean) => {
    try {
      wc.setBackgroundThrottling(allowed);
    } catch (err) {
      logger.warn("semantic-search: setBackgroundThrottling failed", {
        allowed,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const restore = () => {
    if (!held) return;
    const wc = held;
    held = null;
    set(wc, true);
  };

  return {
    acquire() {
      if (closed || !deps.enabled()) return () => {};
      const id = Symbol("throttle-holder");
      holders.add(id);
      if (!held) {
        const wc = getWebContents();
        if (wc) {
          held = wc;
          set(wc, false);
        }
      }
      return () => {
        if (!holders.delete(id)) return;
        if (holders.size === 0) restore();
      };
    },
    releaseAll() {
      closed = true;
      holders.clear();
      restore();
    },
  };
}

/**
 * Brackets every rebuild of `inner` with the guard: acquired when the
 * rebuild starts, released in a `finally` (finished, failed or cut short
 * by stop()). `stop()` releases this indexer's own holders before it
 * waits for the inner stop, so a rebuild that never settles cannot hold
 * throttling off. Other indexers sharing the guard are not affected;
 * the plugin teardown calls `guard.releaseAll()` for the global restore.
 *
 * Note: restoring throttling does not demote a window that is already
 * hidden; the demotion returns the next time the window is hidden.
 */
export function withFullSpeedRebuild(
  inner: SemanticIndexer,
  guard: BackgroundThrottleGuard,
): SemanticIndexer {
  // Holders of THIS indexer only: the guard is shared with other
  // indexers, so stop() must not release theirs.
  const mine = new Set<() => void>();
  const bracket = async (work: () => Promise<void>) => {
    const release = guard.acquire();
    mine.add(release);
    try {
      await work();
    } finally {
      mine.delete(release);
      release();
    }
  };
  return {
    start: (opts?: StartOpts) =>
      opts?.initialRebuild === false
        ? inner.start(opts)
        : bracket(() => inner.start(opts)),
    rebuildAll: (opts?: RebuildOpts) => bracket(() => inner.rebuildAll(opts)),
    async stop() {
      // Release first: inner.stop() waits for pending rebuilds, which may
      // never settle (unload), and stop() ends this indexer's rebuilds.
      for (const release of [...mine]) release();
      mine.clear();
      await inner.stop();
    },
    flush: () => inner.flush(),
    pending: () => inner.pending(),
  };
}
