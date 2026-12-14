/**
 * Live semantic indexer.
 *
 * Algorithm:
 *   - On `start`, run a full build over every markdown file currently
 *     in the vault (reused at first run + after a manual rebuild).
 *   - Subscribe to `vault.on('modify'|'create'|'delete')` and
 *     debounce per-path: rapid edits within `debounceMs` (default
 *     2000ms) collapse to a single re-process when the user stops
 *     typing on that file.
 *   - Per-file processing: read content, chunk, compare each new
 *     chunk's contentHash against the existing records for that
 *     filePath. Chunks whose hash matches reuse the existing
 *     vector (chunk-delta — no re-embed). New or changed chunks go
 *     through the embedder. Delete events (file gone) drop all
 *     records for that path.
 *
 * Vault access is injected via the `VaultLike` interface so the
 * production wiring (T11) supplies a thin wrapper around
 * `app.vault.on/getMarkdownFiles/read`, while tests use an in-memory
 * vault with synchronous event dispatch.
 */

import { logger } from "$/shared/logger";
import type { ChunkerFn } from "./chunker";
import { wrapChunkerWithOverlap } from "./chunker";
import type { EmbeddingRecord, EmbeddingStore } from "./store";
import type { EmbeddingProvider } from "../types";

export type { ChunkerFn };

export type VaultEvent = "modify" | "create" | "delete" | "rename";

export interface VaultLike {
  /**
   * `mtime` is optional so the live-mode tests (and the live wiring
   * itself, which doesn't need it) don't have to fabricate it. The
   * low-power indexer requires it; entries missing `mtime` are
   * processed on every scan (degraded fallback rather than skipped,
   * so a misconfigured wrapper still indexes — just less
   * efficiently).
   */
  getMarkdownFiles(): Array<{ path: string; mtime?: number }>;
  read(path: string): Promise<string>;
  /**
   * O(1) mtime lookup for a single path, used by the live event path
   * to capture the mtime BEFORE reading the file (recording it after
   * the read could stamp newer mtime on older content). Optional:
   * without it, live-edited files simply don't get a persisted mtime.
   */
  getFileMtime?(path: string): number | undefined;
  /**
   * Returns an unsubscribe function. A `rename` handler also receives
   * the path the file had before; the host emits it for files only
   * (extension-agnostic), never for folders.
   */
  on(
    event: VaultEvent,
    handler: (path: string, oldPath?: string) => void,
  ): () => void;
}

export type LiveIndexerOpts = {
  vault: VaultLike;
  chunker: ChunkerFn;
  embedder: EmbeddingProvider;
  store: EmbeddingStore;
  /**
   * Excluded-path predicate. Returns `true` for paths Obsidian's
   * `Files & Links → Excluded files` setting hides (built from
   * `MetadataCache.isUserIgnored` in production wiring). Excluded paths
   * are skipped by both the full rebuild and the live event listener, so
   * a file in an excluded folder never enters the index and a later edit
   * to it does not re-enter it. Omitted in tests / early lifecycle →
   * nothing is excluded.
   */
  isExcluded?: (path: string) => boolean;
  /** Per-file inactivity window before re-processing. Default 2000ms. */
  debounceMs?: number;
  /**
   * Idle window after the last `processOnePath` completes before the
   * in-memory store is flushed to disk. Coalesces a burst of edits into
   * a single `writeBinary` call. Default 5000ms. `stop()` and the public
   * `flush()` method both drain any pending flush before returning.
   */
  flushDebounceMs?: number;
  /**
   * Minimum time between checkpoint flushes during a rebuild. The debounced
   * flush never fires while files are processed back to back, so without
   * this a long rebuild persists nothing until it ends and a restart
   * begins again from zero. Default 5 minutes; 0 checkpoints after every
   * file. Each checkpoint also logs progress.
   */
  checkpointIntervalMs?: number;
};

export type StartOpts = {
  /**
   * Whether to run a full `rebuildAll()` immediately as part of `start()`.
   * Default `true` (existing behavior). Set to `false` when an existing
   * on-disk store is already current and you only need to subscribe to
   * future vault events — e.g. a DLC indexer auto-started at plugin load
   * for a provider whose store survived from a prior session.
   */
  initialRebuild?: boolean;
};

export type RebuildOpts = {
  /**
   * `true` (default) re-processes every file — the contract of the
   * manual "Rebuild index" button and of `startRebuildFor`. `false`
   * (used by `start()`) skips files whose persisted mtime matches and
   * whose records are present, so a session start does not re-read the
   * whole vault.
   */
  force?: boolean;
};

export interface SemanticIndexer {
  start(opts?: StartOpts): Promise<void>;
  stop(): Promise<void>;
  /** Full re-build over all markdown files. See {@link RebuildOpts}. */
  rebuildAll(opts?: RebuildOpts): Promise<void>;
  /**
   * Drain any pending debounce timers and await every in-flight
   * file processing. Test helper — production code does not need
   * this since the timers fire on their own.
   */
  flush(): Promise<void>;
  /** Number of file paths with a pending debounce timer. */
  pending(): number;
}

const isMarkdownPath = (path: string): boolean => path.endsWith(".md");

const DEFAULT_DEBOUNCE_MS = 2000;
const DEFAULT_FLUSH_DEBOUNCE_MS = 5000;
const DEFAULT_CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Periodic persistence and progress logging for a long rebuild loop.
 * Once `intervalMs` has passed since the last checkpoint `due()` turns
 * true; `run(done)` then awaits `flush` (which must not throw) and logs
 * files done/total, chunks stored and the chunk rate. The persisted
 * mtimes and segments are what lets `start()` resume after a restart.
 */
type RebuildCheckpointer = {
  due(): boolean;
  run(done: number): Promise<void>;
};

function createRebuildCheckpointer(args: {
  label: string;
  providerKey: string;
  store: EmbeddingStore;
  total: number;
  intervalMs: number;
  flush: () => Promise<void>;
}): RebuildCheckpointer {
  const startedAt = Date.now();
  const startChunks = args.store.size();
  let last = startedAt;
  return {
    due: () => Date.now() - last >= args.intervalMs,
    run: async (done) => {
      await args.flush();
      last = Date.now();
      const elapsedSec = Math.max(1, Math.round((last - startedAt) / 1000));
      const chunks = args.store.size();
      logger.info(`${args.label}: rebuild checkpoint`, {
        providerKey: args.providerKey,
        filesDone: done,
        fileCount: args.total,
        chunks,
        elapsedSec,
        chunksPerMin: Math.round(((chunks - startChunks) * 60) / elapsedSec),
      });
    },
  };
}

/**
 * Runs `processFile` over `files`, several at a time when the provider
 * can embed several at a time (ADR-0036).
 *
 * It starts with one file. `limit()` is read again whenever a file ends,
 * so a provider that reports more only once its model is loaded widens
 * the run from the second file on, and a run where every file is skipped
 * never asks for more than one.
 *
 * `processFile` resolves `true` for a file it processed and `false` for
 * one it skipped. A checkpoint that falls due after a processed file
 * holds the files not yet started, waits for the ones in flight, and
 * only then flushes: what reaches the disk is always whole files, as in
 * a run of one, and `done` counts the files that ended.
 *
 * The first failure stops new files from starting, lets the ones in
 * flight end, and is thrown. `stopped()` turning true ends the run the
 * same way, without an error.
 */
async function runFiles<T>(args: {
  files: readonly T[];
  limit: () => number;
  stopped?: () => boolean;
  processFile: (file: T) => Promise<boolean>;
  checkpoint: RebuildCheckpointer;
}): Promise<void> {
  const { files, checkpoint } = args;
  let next = 0;
  let done = 0;
  let active = 0;
  let lanes = 0;
  let failed = false;
  let failure: unknown;
  let gate: Promise<void> | null = null;
  let whenIdle: (() => void) | null = null;
  const running: Promise<void>[] = [];

  const halted = (): boolean => failed || (args.stopped?.() ?? false);

  const lane = async (): Promise<void> => {
    try {
      for (;;) {
        while (gate) await gate;
        if (halted() || next >= files.length) return;
        const file = files[next++] as T;
        active++;
        let processed = false;
        try {
          processed = await args.processFile(file);
        } catch (err) {
          if (!failed) {
            failed = true;
            failure = err;
          }
        } finally {
          active--;
          if (active === 0) whenIdle?.();
        }
        done++;
        if (processed && !halted() && !gate && checkpoint.due()) {
          const at = done;
          gate = (async () => {
            if (active > 0) {
              await new Promise<void>((resolve) => (whenIdle = resolve));
            }
            whenIdle = null;
            await checkpoint.run(Math.max(at, done));
          })().finally(() => {
            gate = null;
          });
        }
        widen();
      }
    } finally {
      lanes--;
    }
  };

  function widen(): void {
    const wanted = Math.max(1, Math.floor(args.limit()));
    while (lanes < wanted && next < files.length && !halted() && !gate) {
      lanes++;
      running.push(lane());
    }
  }

  widen();
  // Lanes are added while others run: wait until none is left.
  for (let i = 0; i < running.length; i++) await running[i];
  if (gate) await gate;
  if (failed) throw failure;
}

class LiveIndexerImpl implements SemanticIndexer {
  private timers = new Map<string, number>();
  private inFlight = new Map<string, Promise<boolean>>();
  /**
   * One set per running full pass: the notes that pass could not read.
   * Passes can overlap (the start pass and the Rebuild button), so each
   * keeps its own; a later successful read of a note (a live edit or
   * another pass) takes it out of every one of them as soon as the read
   * settles, before anything is written, so no pass drops
   * the records that read has just written.
   */
  private passUnreadable = new Set<Set<string>>();
  private unsubs: Array<() => void> = [];
  private running = false;
  /**
   * Bumped by `stop()`. A start or rebuild remembers the value it began
   * under and bails out after any await that finds it changed, so a
   * stop that lands mid-start is not undone by the start resuming.
   */
  private epoch = 0;
  private startInFlight: Promise<void> | null = null;
  /** Rebuilds still running, however they were started. */
  private rebuilds = new Set<Promise<void>>();
  private flushTimer: number | null = null;
  private flushInFlight: Promise<void> | null = null;
  private readonly debounceMs: number;
  private readonly flushDebounceMs: number;
  private readonly checkpointIntervalMs: number;
  private readonly opts: LiveIndexerOpts;

  constructor(opts: LiveIndexerOpts) {
    this.debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.flushDebounceMs = opts.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS;
    this.checkpointIntervalMs =
      opts.checkpointIntervalMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS;
    this.opts = { ...opts, chunker: wrapChunkerWithOverlap(opts.chunker) };
  }

  async start(opts: StartOpts = {}): Promise<void> {
    if (this.running) return;
    this.running = true;
    const run = this.runStart(opts, this.epoch);
    this.startInFlight = run;
    try {
      await run;
    } finally {
      if (this.startInFlight === run) this.startInFlight = null;
    }
  }

  private async runStart(opts: StartOpts, epoch: number): Promise<void> {
    // With lazy store loading the store may not be initialized yet.
    // processOnePath reads recordsFor() (sync, no defensive init): on
    // an un-inited store it would see zero records and silently
    // re-embed the whole vault. Idempotent, cheap when already inited.
    await this.opts.store.init();
    if (epoch !== this.epoch) return;

    this.unsubs.push(
      this.opts.vault.on("modify", (p) => this.schedule(p)),
      this.opts.vault.on("create", (p) => this.schedule(p)),
      this.opts.vault.on("delete", (p) => this.schedule(p)),
      // Obsidian emits only `rename` (never create/delete) when a file
      // moves: drop the old path's records, index the new path. A
      // folder rename arrives as one `rename` per file inside it.
      this.opts.vault.on("rename", (p, oldPath) => {
        if (oldPath !== undefined && isMarkdownPath(oldPath)) {
          this.schedule(oldPath);
        }
        if (isMarkdownPath(p)) this.schedule(p);
      }),
    );

    if (opts.initialRebuild !== false) {
      // Session start is not a user-requested rebuild: unchanged files
      // (persisted mtime matches, records present) are skipped.
      await this.rebuildAll({ force: false });
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.epoch++;
    for (const t of this.timers.values()) window.clearTimeout(t);
    this.timers.clear();
    for (const u of this.unsubs) u();
    this.unsubs = [];
    // A start still waiting on the store would otherwise install its
    // subscriptions and begin embedding after the caller closed the
    // store. It sees the new epoch and returns; wait for that.
    await this.startInFlight?.catch(() => {});
    // Same for a rebuild: it sees the new epoch at its next check, but
    // its prune or file loop may be mid-write right now.
    await Promise.allSettled([...this.rebuilds]);
    // Wait for any in-flight processing to finish so the store is
    // not mid-mutation when the caller drops it.
    await Promise.all(this.inFlight.values());
    // Drain any pending debounced flush + await an in-flight one so the
    // on-disk store reflects every event processed before stop().
    await this.drainFlush();
  }

  private isExcluded(path: string): boolean {
    return this.opts.isExcluded?.(path) ?? false;
  }

  async rebuildAll(opts: RebuildOpts = {}): Promise<void> {
    const run = this.runRebuild(opts);
    this.rebuilds.add(run);
    try {
      await run;
    } finally {
      this.rebuilds.delete(run);
    }
  }

  private async runRebuild(opts: RebuildOpts): Promise<void> {
    const force = opts.force ?? true;
    const epoch = this.epoch;
    if (!(await this.opts.embedder.isAvailable())) {
      logger.warn(
        "live indexer: embedding provider not available, skipping rebuild",
      );
      return;
    }
    if (epoch !== this.epoch) return;
    // See start(): guard against recordsFor() on an un-inited store.
    await this.opts.store.init();
    if (epoch !== this.epoch) return;
    const present = this.opts.vault.getMarkdownFiles();
    const files = present.filter((f) => !this.isExcluded(f.path));
    // A file renamed or deleted while no indexer was listening leaves
    // records nothing will ever replace. Paths still in the vault are
    // kept even when excluded, per the leave-in-place rule on schedule().
    const presentPaths = new Set(present.map((f) => f.path));
    const pruned = await this.opts.store.purge((p) => !presentPaths.has(p));
    if (epoch !== this.epoch) return;
    logger.info("live indexer: rebuildAll starting", {
      pruned,
      providerKey: this.opts.embedder.providerKey,
      fileCount: files.length,
      force,
    });
    let skipped = 0;
    const unreadable = new Set<string>();
    this.passUnreadable.add(unreadable);
    // Notes the previous pass could not read: always read again.
    const retry = new Set(this.opts.store.unreadablePaths());
    const checkpoint = createRebuildCheckpointer({
      label: "live indexer",
      providerKey: this.opts.embedder.providerKey,
      store: this.opts.store,
      total: files.length,
      intervalMs: this.checkpointIntervalMs,
      flush: async () => {
        // runFlush swallows and logs failures; wait for a debounced one
        // first so two store.flush() calls never overlap.
        if (this.flushInFlight) await this.flushInFlight;
        this.flushInFlight = this.runFlush();
        await this.flushInFlight;
      },
    });
    // Registered until the drop below is done: a live edit that reads a
    // note while the pass is ending takes it out of the set, and the
    // drop yields between deletes, so an edit can land in the middle of it.
    try {
      await runFiles({
        files,
        limit: () => this.opts.embedder.documentConcurrency?.() ?? 1,
        stopped: () => epoch !== this.epoch,
        checkpoint,
        processFile: async (f) => {
          // Session-start pass: a file whose persisted mtime matches and
          // whose records are present is current — skip the read entirely.
          // The hasRecords guard self-heals a stale sidecar (e.g. records
          // discarded by sentinel recovery while mtimes survived a crash
          // window elsewhere).
          if (
            !force &&
            f.mtime !== undefined &&
            f.mtime === this.opts.store.mtimeFor(f.path) &&
            this.opts.store.hasRecords(f.path) &&
            !retry.has(f.path)
          ) {
            skipped++;
            return false;
          }
          await this.processFile(f.path, f.mtime, unreadable);
          return true;
        },
      });
      if (epoch !== this.epoch) return;
      await this.dropUnread(unreadable);
    } finally {
      this.passUnreadable.delete(unreadable);
    }
    this.opts.store.markBuildComplete();
    logger.info("live indexer: rebuildAll finished", {
      providerKey: this.opts.embedder.providerKey,
      fileCount: files.length,
      skippedUnchanged: skipped,
    });
  }

  /**
   * End of a full pass: drop the notes it could not read and record them.
   */
  private async dropUnread(unreadable: Set<string>): Promise<void> {
    // Every file of the vault was visited (a stop returned above, and
    // runFiles throws on an embedding failure): the store now vouches
    // for the whole vault. A note still in the vault that could not be
    // read (a lock, an I/O error) does not hold the rest hostage: it is
    // recorded instead and reported. Its old records go: the
    // certificate covers what this pass read, and serving a version of
    // a note it could not check would answer with content the note may
    // no longer hold. Its mtime goes with them, so the next pass reads
    // it again. The caller's flush persists all of it.
    // A note read since (a live edit, another pass) left the set the
    // moment that read settled, before its fresh records were written,
    // and each delete yields: check the set again right before each
    // one, so an edit that lands in the middle of the drop keeps its
    // records at whatever point it settles.
    for (const path of [...unreadable]) {
      if (unreadable.has(path)) await this.opts.store.delete(path);
    }
    const unread = [...unreadable];
    this.opts.store.setUnreadablePaths(unread);
    if (unread.length > 0) {
      logger.warn("live indexer: rebuildAll could not read some notes", {
        providerKey: this.opts.embedder.providerKey,
        count: unread.length,
        paths: unread.slice(0, 20),
      });
    }
  }

  async flush(): Promise<void> {
    // Fire every pending timer immediately and wait for all the
    // resulting processing to settle.
    const pending = Array.from(this.timers.entries());
    for (const [, t] of pending) window.clearTimeout(t);
    this.timers.clear();
    await Promise.all(
      pending.map(async ([path]) => {
        await this.processFile(path);
      }),
    );
    await Promise.all(this.inFlight.values());
    // Persist whatever the processing produced so callers (tests and
    // production teardown alike) see a synchronous "everything settled,
    // including disk" boundary.
    await this.drainFlush();
  }

  pending(): number {
    return this.timers.size;
  }

  private schedule(path: string): void {
    if (!this.running) return;
    // The live event listener (modify/create/delete) bypasses
    // `getMarkdownFiles()`, so the rebuild-loop filter alone would let an
    // edit to a file in an excluded folder re-enter the index on the next
    // vault event. Guard the event path here too. Stale chunks from a
    // file excluded after indexing are left in place (no destructive
    // delete on a setting change) and hidden at query time; physical
    // cleanup is the manual Rebuild.
    if (this.isExcluded(path)) return;
    const existing = this.timers.get(path);
    if (existing) window.clearTimeout(existing);
    const handle = window.setTimeout(() => {
      this.timers.delete(path);
      this.processFile(path).catch((err) => {
        logger.error("live indexer: process failed", {
          path,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, this.debounceMs);
    this.timers.set(path, handle);
  }

  /**
   * Resolves false when a note still in the vault could not be read.
   * `unreadable` is the set of the full pass that asked, if any: a
   * failed read goes into it.
   */
  private async processFile(
    path: string,
    knownMtime?: number,
    unreadable?: Set<string>,
  ): Promise<boolean> {
    // Serialize per-path so a fast modify→delete sequence does not
    // race the in-flight processor for the prior modify event.
    const prior = this.inFlight.get(path);
    const next = (async () => {
      if (prior) await prior.catch(() => {});
      return this.doProcessFile(path, knownMtime, unreadable);
    })();
    this.inFlight.set(path, next);
    let read: boolean;
    try {
      read = await next;
      // Schedule a debounced flush so the upsert/delete the file just
      // produced eventually reaches disk. Coalesces bursts.
      this.scheduleFlush();
    } finally {
      // Only clear inFlight if our promise is still the current one
      // (a later schedule may have queued behind).
      if (this.inFlight.get(path) === next) this.inFlight.delete(path);
    }
    return read;
  }

  private async doProcessFile(
    path: string,
    knownMtime?: number,
    unreadable?: Set<string>,
  ): Promise<boolean> {
    // The pass sets change the moment the read settles, before any
    // write: the end-of-pass drop checks a set synchronously right
    // before each delete, so a note whose read succeeded is out of
    // every set before its fresh records exist, and a failed read is in
    // its pass's set before a queued live edit can read the note again.
    // A read that succeeded but was never written (the chunker, the
    // embedder or the store threw) indexed nothing: the note goes back
    // into the sets of the passes still running.
    const cleared: Set<string>[] = [];
    try {
      return await processOnePath(this.opts, path, knownMtime, (read) => {
        if (!read) unreadable?.add(path);
        else
          for (const set of this.passUnreadable)
            if (set.delete(path)) cleared.push(set);
      });
    } catch (err) {
      for (const set of cleared)
        if (this.passUnreadable.has(set)) set.add(path);
      throw err;
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) window.clearTimeout(this.flushTimer);
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      this.flushInFlight = this.runFlush();
    }, this.flushDebounceMs);
  }

  private async runFlush(): Promise<void> {
    const startedAt = Date.now();
    try {
      await this.opts.store.flush();
      logger.info("live indexer: flush completed", {
        providerKey: this.opts.embedder.providerKey,
        durationMs: Date.now() - startedAt,
      });
    } catch (err) {
      // Do not let a transient flush failure crash future processing —
      // the store still has `dirty = true` (or the next upsert will set
      // it), so the next debounced flush self-heals by rewriting both
      // bin and index from current in-memory state.
      logger.error("live indexer: flush failed", {
        providerKey: this.opts.embedder.providerKey,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.flushInFlight = null;
    }
  }

  /**
   * Force any pending debounced flush to run now, then await the
   * in-flight flush (if any) so the caller observes a synchronous
   * "store persisted" boundary. Used by `stop()` and `flush()`.
   */
  private async drainFlush(): Promise<void> {
    if (this.flushTimer) {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = null;
      this.flushInFlight = this.runFlush();
    }
    if (this.flushInFlight) {
      await this.flushInFlight;
    }
  }
}

export function createLiveIndexer(opts: LiveIndexerOpts): SemanticIndexer {
  return new LiveIndexerImpl(opts);
}

// ---------------------------------------------------------------------------
// Low-power indexer (opt-in)
// ---------------------------------------------------------------------------

export type LowPowerIndexerOpts = {
  vault: VaultLike;
  chunker: ChunkerFn;
  embedder: EmbeddingProvider;
  store: EmbeddingStore;
  /** See {@link LiveIndexerOpts.isExcluded}. */
  isExcluded?: (path: string) => boolean;
  /** Scan interval. Default 5 minutes (300_000 ms). */
  intervalMs?: number;
  /** See {@link LiveIndexerOpts.checkpointIntervalMs}. */
  checkpointIntervalMs?: number;
};

const DEFAULT_LOW_POWER_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Low-power indexer — interval-driven scan instead of event-driven
 * live updates. Each cycle:
 *   1. Snapshot vault.getMarkdownFiles().
 *   2. Diff against the in-memory `lastSeenMtime` map: only files
 *      whose mtime advanced (or that we've never seen) are
 *      re-processed.
 *   3. Process each affected file via the same path-level helper as
 *      the live indexer (chunk-delta reuse stays intact).
 *   4. Drop any path that disappeared from the vault.
 *   5. Single store.flush() at the end of the cycle, so a 5-minute
 *      run produces one writeBinary instead of one per file.
 *
 * `lastSeenMtime` is in-memory and lost on restart. That's intentional
 * — at first start after a restart everything looks "stale", but the
 * chunker contentHash check inside processOne means we still don't
 * re-embed unchanged content (we only re-read + re-chunk; embeds are
 * skipped because the hash matches an existing record).
 */
class LowPowerIndexerImpl implements SemanticIndexer {
  private timer: number | null = null;
  private running = false;
  private cycleInFlight: Promise<void> | null = null;
  private lastSeenMtime = new Map<string, number>();
  private bypassPersistedMtime = false;
  private readonly intervalMs: number;
  private readonly opts: LowPowerIndexerOpts;

  constructor(opts: LowPowerIndexerOpts) {
    this.intervalMs = opts.intervalMs ?? DEFAULT_LOW_POWER_INTERVAL_MS;
    this.opts = { ...opts, chunker: wrapChunkerWithOverlap(opts.chunker) };
  }

  async start(opts: StartOpts = {}): Promise<void> {
    if (this.running) return;
    this.running = true;
    // Run the first scan immediately so the user doesn't wait
    // `intervalMs` for indexing to begin (unless explicitly opted out).
    // Subsequent scans tick on the interval regardless.
    if (opts.initialRebuild !== false) {
      await this.runCycle();
    }
    // stop() during the first cycle must not be undone by an interval
    // installed after it.
    if (!this.running) return;
    this.timer = window.setInterval(() => {
      // Skip if a cycle is still in flight to avoid stacking.
      if (this.cycleInFlight) return;
      this.runCycle().catch((err) => {
        logger.error("low-power indexer: cycle failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, this.intervalMs);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    if (this.cycleInFlight) await this.cycleInFlight;
  }

  private isExcluded(path: string): boolean {
    return this.opts.isExcluded?.(path) ?? false;
  }

  async rebuildAll(opts: RebuildOpts = {}): Promise<void> {
    const force = opts.force ?? true;
    if (!(await this.opts.embedder.isAvailable())) {
      logger.warn(
        "low-power indexer: embedding provider not available, skipping rebuild",
      );
      return;
    }
    if (force) {
      // Force every file to be considered stale: clear the in-memory
      // map AND bypass the persisted mtimes for this cycle, otherwise
      // the sidecar would defeat the manual "Rebuild index" button.
      this.lastSeenMtime.clear();
      this.bypassPersistedMtime = true;
    }
    try {
      await this.runCycle();
    } finally {
      this.bypassPersistedMtime = false;
    }
  }

  async flush(): Promise<void> {
    // Test helper: trigger a cycle now and wait for it to finish.
    await this.runCycle();
  }

  pending(): number {
    return this.cycleInFlight ? 1 : 0;
  }

  private async runCycle(): Promise<void> {
    if (this.cycleInFlight) {
      await this.cycleInFlight;
      return;
    }
    const cycle = (async () => {
      // Guard against recordsFor()/mtimeFor() on an un-inited store
      // (lazy loading); idempotent.
      await this.opts.store.init();
      const files = this.opts.vault.getMarkdownFiles();
      const seenPaths = new Set<string>();
      const checkpoint = createRebuildCheckpointer({
        label: "low-power indexer",
        providerKey: this.opts.embedder.providerKey,
        store: this.opts.store,
        total: files.length,
        intervalMs:
          this.opts.checkpointIntervalMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS,
        flush: async () => {
          try {
            await this.opts.store.flush();
          } catch (err) {
            logger.error("low-power indexer: checkpoint flush failed", {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        },
      });

      await runFiles({
        files,
        // One file at a time: this mode exists to stay out of the way,
        // and several workers would not (ADR-0036).
        limit: () => 1,
        checkpoint,
        processFile: async (f) => {
          // Add to `seenPaths` before the exclusion check so an
          // already-indexed file that becomes excluded is treated as
          // "seen but skipped", not "vanished" — that keeps the
          // vanished-file cleanup below from destructively purging its
          // stale chunks on a settings change (D3: leave them in place,
          // hide at query time, physical cleanup only via manual Rebuild).
          seenPaths.add(f.path);
          if (this.isExcluded(f.path)) return false;
          // Seed from the persisted sidecar so the first cycle after a
          // restart skips unchanged files too. Guarded by hasRecords so
          // a stale sidecar without records self-heals, and bypassed
          // entirely during a forced rebuild.
          const persisted =
            this.bypassPersistedMtime || !this.opts.store.hasRecords(f.path)
              ? undefined
              : this.opts.store.mtimeFor(f.path);
          const prev = this.lastSeenMtime.get(f.path) ?? persisted;
          const cur = f.mtime ?? Number.POSITIVE_INFINITY; // unknown mtime → process every cycle
          if (prev !== undefined && cur <= prev) return false;
          await processOnePath(this.opts, f.path, f.mtime);
          if (f.mtime !== undefined) this.lastSeenMtime.set(f.path, f.mtime);
          return true;
        },
      });

      // Files that vanished from the vault since the last cycle:
      // drop their records from the store and forget their mtime.
      for (const knownPath of Array.from(this.lastSeenMtime.keys())) {
        if (!seenPaths.has(knownPath)) {
          await this.opts.store.delete(knownPath);
          this.lastSeenMtime.delete(knownPath);
        }
      }

      // Paths deleted or renamed before this process started are not in
      // `lastSeenMtime`, so the loop above cannot see them. Excluded
      // files are in `seenPaths` and stay, as above.
      await this.opts.store.purge((p) => !seenPaths.has(p));

      await this.opts.store.flush();
    })();
    this.cycleInFlight = cycle;
    try {
      await cycle;
    } finally {
      this.cycleInFlight = null;
    }
  }
}

export function createLowPowerIndexer(
  opts: LowPowerIndexerOpts,
): SemanticIndexer {
  return new LowPowerIndexerImpl(opts);
}

// ---------------------------------------------------------------------------
// Shared per-path processing
// ---------------------------------------------------------------------------

type ProcessDeps = {
  vault: VaultLike;
  chunker: ChunkerFn;
  embedder: EmbeddingProvider;
  store: EmbeddingStore;
};

/**
 * Module-level helper used by both indexers. Reads the file, chunks
 * it, reuses vectors for chunks whose contentHash matches an existing
 * record, embeds the rest, and replaces the path's record set
 * atomically (delete + upsert).
 *
 * A read failure is disambiguated against the vault's file list: if
 * the path is no longer listed it is a genuine deletion (drop the
 * records); if it is still listed the failure is transient (file
 * lock / I/O) — keep the existing vectors and retry on the next
 * cycle. Empty/below-threshold content is still a delete so the
 * index stays consistent with what `chunker` would produce on a
 * fresh re-build.
 */
async function processOnePath(
  deps: ProcessDeps,
  path: string,
  knownMtime?: number,
  onRead?: (read: boolean) => void,
): Promise<boolean> {
  // Capture the mtime BEFORE reading: stamping it after the read could
  // record a newer mtime for older content if the file changes in
  // between, and a too-old mtime only costs one redundant re-process.
  const mtime = knownMtime ?? deps.vault.getFileMtime?.(path);
  let content: string;
  try {
    content = await deps.vault.read(path);
  } catch (error) {
    const stillListed = deps.vault
      .getMarkdownFiles()
      .some((f) => f.path === path);
    if (stillListed) {
      // Transient error (file lock / I/O): preserve existing vectors;
      // the next live event or low-power cycle retries this path.
      logger.warn("live indexer: read failed but path still in vault", {
        path,
        error: error instanceof Error ? error.message : String(error),
      });
      onRead?.(false);
      return false;
    }
    // Genuine deletion: the path is gone from the vault.
    onRead?.(true);
    await deps.store.delete(path);
    return true;
  }
  onRead?.(true);

  const chunks = await deps.chunker(content);
  if (chunks.length === 0) {
    await deps.store.delete(path);
    return true;
  }

  const existingByHash = new Map<string, EmbeddingRecord>();
  for (const r of deps.store.recordsFor(path)) {
    existingByHash.set(r.contentHash, r);
  }

  // Two-pass: collect every chunk that needs an embed (deduped by
  // contentHash) and run ONE batched embedder call. Per-chunk calls
  // were batch-of-1 inferences — tokenization and the forward pass
  // batch far better in a single pipeline invocation.
  const vectors = new Array<Float32Array | undefined>(chunks.length);
  const toEmbedTexts: string[] = [];
  const slotsByHash = new Map<string, number[]>();
  chunks.forEach((c, i) => {
    const reused = existingByHash.get(c.contentHash);
    if (reused) {
      vectors[i] = reused.vector;
      return;
    }
    const slots = slotsByHash.get(c.contentHash);
    if (slots) {
      slots.push(i);
    } else {
      slotsByHash.set(c.contentHash, [i]);
      toEmbedTexts.push(c.text);
    }
  });

  if (toEmbedTexts.length > 0) {
    const embedded = await deps.embedder.embed(toEmbedTexts, "document");
    let k = 0;
    for (const slots of slotsByHash.values()) {
      const vector = embedded[k++];
      for (const i of slots) vectors[i] = vector;
    }
  }

  const records: EmbeddingRecord[] = chunks.map((c, i) => {
    const vector = vectors[i];
    if (!vector) {
      throw new Error(
        `indexer: missing embedding for chunk ${path}#${c.id} (batch result misaligned)`,
      );
    }
    return {
      chunkId: `${path}#${c.id}`,
      filePath: path,
      offset: c.offset,
      heading: c.heading,
      contentHash: c.contentHash,
      vector,
    };
  });

  // A save that didn't change the chunking (the common autosave case)
  // would otherwise mark the store dirty and trigger a full-store
  // rewrite at the next flush. The mtime is still recorded (sidecar
  // dirty only) so the next session-start rebuild can skip the file.
  if (sameRecordSet(records, deps.store.recordsFor(path))) {
    if (mtime !== undefined) deps.store.setMtime(path, mtime);
    return true;
  }

  await deps.store.delete(path);
  await deps.store.upsert(records);
  if (mtime !== undefined) deps.store.setMtime(path, mtime);
  return true;
}

/**
 * True when the freshly built records match the stored ones
 * field-for-field. Vectors are excluded: a matching contentHash means
 * the vector was reused from the matching stored record.
 */
function sameRecordSet(
  next: EmbeddingRecord[],
  current: Iterable<EmbeddingRecord>,
): boolean {
  const byId = new Map<string, EmbeddingRecord>();
  for (const r of current) byId.set(r.chunkId, r);
  if (byId.size !== next.length) return false;
  return next.every((r) => {
    const e = byId.get(r.chunkId);
    return (
      e !== undefined &&
      e.contentHash === r.contentHash &&
      e.offset === r.offset &&
      e.heading === r.heading
    );
  });
}
