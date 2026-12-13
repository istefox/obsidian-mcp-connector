/**
 * Persistent embedding store for the semantic-search feature.
 *
 * Format (segmented):
 * - `<dir>/embeddings.seg<k>.bin` (k in 0..15) — sequential Float32
 *   vectors. One vector per chunk, dimensions implicit from the model
 *   (default 384 for MiniLM-L6-v2). Vectors are written contiguously;
 *   the segment's JSON index carries byteOffset/byteLength to slice
 *   them back out.
 * - `<dir>/embeddings.seg<k>.index.json` — `{ version, records: [...] }`.
 *   Each record maps a chunkId to its `(filePath, offset, heading,
 *   contentHash, byteOffset, byteLength)`. Bumping `version` triggers
 *   a clean re-index on next `init()` (logged warning, no error).
 *
 * Records shard by filePath (FNV-1a % 16), so all of a file's chunks
 * live in one segment and an edit rewrites ~1/16 of the store instead
 * of all of it. The pre-segmentation single-pair layout
 * (`embeddings.bin` + `embeddings.index.json`) is migrated in place on
 * init — vectors are preserved, nothing re-embeds.
 *
 * Why flat-file instead of SQLite or HNSW:
 * - Vault sizes targeted at 0.4.0 are well under 100k chunks. Cosine
 *   flat scan over 100k × 384-dim Float32 (~150MB) takes ~20ms on
 *   modern CPU with vectorized typed-array math. HNSW indexing is
 *   deferred to 0.6.x if vault-size evidence demands it.
 * - SQLite adds a runtime dependency (better-sqlite3 / sql.js
 *   variants are heavy + platform-sensitive in Electron). Plain
 *   Float32 + JSON is simpler and bun-test-friendly.
 *
 * I/O is injected via `VaultAdapter` so tests can run with an
 * in-memory adapter without touching the real filesystem or
 * Obsidian's vault.adapter API.
 */

import { logger } from "$/shared/logger";

export type EmbeddingRecord = {
  chunkId: string;
  filePath: string;
  offset: number;
  heading: string | null;
  contentHash: string;
  vector: Float32Array;
};

export interface VaultAdapter {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  write(path: string, data: string): Promise<void>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  remove(path: string): Promise<void>;
  mkdir(path: string): Promise<void>;
}

export interface EmbeddingStore {
  init(): Promise<void>;
  size(): number;
  upsert(records: EmbeddingRecord[]): Promise<void>;
  delete(filePath: string): Promise<void>;
  /**
   * Drop every indexed path the predicate rejects, and flush.
   *
   * Exists for the hidden-folder policy (ADR-0020 §D15): `filePath` and
   * `heading` are stored in the clear, so a folder excluded after it was
   * indexed leaves its structure readable on disk until this runs. The
   * predicate is passed in rather than a folder list because the two
   * exclusion sources — Obsidian's own list and this plugin's policy —
   * are separate decisions and only the caller knows which one it is
   * acting on.
   *
   * Returns how many paths were removed, so the caller can stay silent
   * when there was nothing to remove.
   */
  purge(isExcluded: (filePath: string) => boolean): Promise<number>;
  /** O(chunks-in-file) lookup via secondary index. Use instead of scan()+filter for per-path access. */
  recordsFor(filePath: string): Iterable<EmbeddingRecord>;
  /** O(1): true when the path has at least one record. */
  hasRecords(filePath: string): boolean;
  /**
   * Last successfully indexed mtime for the path, persisted in the
   * `mtimes.json` sidecar. Lets a session-start rebuild skip unchanged
   * files without reading them. Accepted risk: a sync tool that
   * preserves mtime while changing content defeats the skip — same
   * exposure as the low-power indexer's in-memory map; the manual
   * "Rebuild index" button forces a full pass.
   */
  mtimeFor(filePath: string): number | undefined;
  /** Record the mtime for a successfully indexed path (sidecar-dirty only). */
  setMtime(filePath: string, mtime: number): void;
  /**
   * Cheap readiness probe: reads only the `embeddings.meta.json`
   * sidecar (fallback: one parse of the index JSON, for stores written
   * before the sidecar existed), never the bin, and never initializes
   * the store. Returns null when nothing is persisted or the dirty
   * sentinel is present — a pending init() would discard those records,
   * so reporting them as ready would be a lie.
   */
  probe(): Promise<StoreProbe | null>;
  /**
   * The shortest-section threshold the records in this store were built
   * with. For a store with no records, or one that has not been loaded
   * yet, the threshold a new record set would be built with.
   */
  minSectionTokens?(): number;
  /** Changes whenever the records are replaced wholesale (reset, wipe). */
  chunkEpoch?(): number;
  /**
   * Atomically swap one file's records, but only if `epoch` is still the
   * store's current one. False means the store was reset since the chunks
   * were built and nothing was written.
   */
  replaceFile?(
    filePath: string,
    records: EmbeddingRecord[],
    epoch: number,
    mtime?: number,
  ): boolean;
  /**
   * Drop every record and mtime, record `minSectionTokens` as the
   * threshold the next records are built with, and persist that at once.
   * A rebuild calls it first, so the store never holds records built under
   * two thresholds. A crash inside it leaves the dirty sentinel up, which
   * discards the store on the next init.
   */
  resetMinSectionTokens?(minSectionTokens: number): Promise<void>;
  scan(): AsyncIterable<EmbeddingRecord>;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export type EmbeddingStoreOpts = {
  adapter: VaultAdapter;
  binPath: string;
  indexPath: string;
  /** Expected vector dimensionality. Records that don't match are
   *  rejected with an error to keep the store self-consistent. */
  vectorDim?: number;
  /**
   * Which vectors this provider's records hold, next to the layout
   * version. Bumped when the same model starts producing different
   * vectors, so only that provider's index is rebuilt. A record set
   * written under another revision loads as a version mismatch.
   * Default 0, which is also what a store written before this field
   * existed reads as.
   */
  vectorRevision?: number;
  /**
   * Threshold a store with no records is built with. A store that already
   * holds records keeps the one they were built with, whatever this says.
   * Default 20, which is also what an index written before the setting
   * existed reads as.
   */
  minSectionTokens?: number | (() => number);
};

export type StoreProbe = {
  version: number;
  /** 0 when the store predates the field. */
  revision: number;
  recordCount: number;
  /** Absent when it is 20, which is also what a store predating the field reads as. */
  minSectionTokens?: number;
};

// v4: chunk size now derived from provider.getMaxInputTokens() (WebGPU lets
// EmbeddingGemma use its full 2K context). Stored hashes from v3 differ from
// v4 for the same source files, so the index is wiped on upgrade.
export const FORMAT_VERSION = 4;
const DEFAULT_VECTOR_DIM = 384;

/**
 * Number of persistence segments. 16 keeps the per-edit rewrite near
 * 1/16 of the store while the startup init stays a handful of small
 * sequential reads. Changing this constant reshuffles the path→segment
 * assignment; the loader tolerates that (records are keyed by chunkId,
 * segments are only a persistence grouping) but the next flush after a
 * change rewrites every dirty segment it touches.
 *
 * Exported for the stale-store wipe in productionWiring.ts, which must
 * remove every segment pair.
 */
export const SEGMENT_COUNT = 16;

/**
 * Deterministic FNV-1a path hash — segment assignment must be stable
 * across sessions. Exported so tests can compute how many segments a
 * fixture's paths span.
 */
export function segmentOfPath(filePath: string): number {
  let h = 2166136261;
  for (let i = 0; i < filePath.length; i++) {
    h = (h ^ filePath.charCodeAt(i)) >>> 0;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h % SEGMENT_COUNT;
}

type IndexRecord = {
  chunkId: string;
  filePath: string;
  offset: number;
  heading: string | null;
  contentHash: string;
  byteOffset: number;
  byteLength: number;
};

type IndexFile = {
  version: number;
  revision?: number;
  /** Only written when it differs from 20, so default indexes stay byte-identical. */
  minSection?: number;
  records: IndexRecord[];
};

const revisionOf = (parsed: { revision?: unknown }): number =>
  typeof parsed.revision === "number" ? parsed.revision : 0;

const DEFAULT_MIN_SECTION_TOKENS = 20;
const minSectionOf = (parsed: { minSection?: unknown }): number =>
  typeof parsed.minSection === "number" &&
  Number.isInteger(parsed.minSection) &&
  parsed.minSection >= 1
    ? parsed.minSection
    : DEFAULT_MIN_SECTION_TOKENS;
const minSectionProbeField = (n: number): { minSectionTokens?: number } =>
  n === DEFAULT_MIN_SECTION_TOKENS ? {} : { minSectionTokens: n };
const minSectionField = (n: number): { minSection?: number } =>
  n === DEFAULT_MIN_SECTION_TOKENS ? {} : { minSection: n };

class EmbeddingStoreImpl implements EmbeddingStore {
  private records = new Map<string, EmbeddingRecord>();
  private fileIndex = new Map<string, Set<string>>();
  /** Segments whose on-disk pair no longer matches memory. */
  private dirtySegments = new Set<number>();
  // Per-file mtimes live in their own sidecar with their own dirty
  // flag: an autosave that only advances mtime must cost one small
  // JSON write, never the full bin+index rewrite.
  private fileMtimes = new Map<string, number>();
  private mtimeDirty = false;
  private initialized = false;
  private readonly vectorDim: number;
  // Dirty-sentinel: written before the bin/index pair, removed only
  // after both succeed. Its presence at init means a prior flush was
  // interrupted, so the on-disk pair may be a new bin with a stale
  // index (valid JSON, matching version, garbage offsets). Derived
  // from indexPath so no extra opt is needed.
  private readonly sentinelPath: string;

  /** Sidecar next to the index file, e.g. `<dir>/mtimes.json`. */
  private readonly mtimesPath: string;
  /** Tiny readiness sidecar, e.g. `<dir>/embeddings.meta.json`. */
  private readonly metaPath: string;

  private readonly vectorRevision: number;
  private minSection: number;
  /** Bumped whenever the records are replaced wholesale (reset, wipe, adopt). */
  private epoch = 0;

  constructor(private opts: EmbeddingStoreOpts) {
    this.vectorDim = opts.vectorDim ?? DEFAULT_VECTOR_DIM;
    this.vectorRevision = opts.vectorRevision ?? 0;
    this.minSection = this.desiredMinSection();
    this.sentinelPath = `${opts.indexPath}.writing`;
    const dir = opts.indexPath.split("/").slice(0, -1).join("/");
    this.mtimesPath = dir ? `${dir}/mtimes.json` : "mtimes.json";
    this.metaPath = dir
      ? `${dir}/embeddings.meta.json`
      : "embeddings.meta.json";
  }

  /** `<dir>/embeddings.seg<k>.bin`, derived from the legacy binPath. */
  private segBinPath(seg: number): string {
    return this.opts.binPath.replace(/\.bin$/, `.seg${seg}.bin`);
  }

  /** `<dir>/embeddings.seg<k>.index.json`, derived from the legacy indexPath. */
  private segIndexPath(seg: number): string {
    return this.opts.indexPath.replace(
      /\.index\.json$/,
      `.seg${seg}.index.json`,
    );
  }

  private markAllSegmentsDirty(): void {
    for (let k = 0; k < SEGMENT_COUNT; k++) this.dirtySegments.add(k);
  }

  async probe(): Promise<StoreProbe | null> {
    if (await this.opts.adapter.exists(this.sentinelPath)) return null;
    try {
      if (await this.opts.adapter.exists(this.metaPath)) {
        const parsed = JSON.parse(
          await this.opts.adapter.read(this.metaPath),
        ) as {
          version?: unknown;
          revision?: unknown;
          recordCount?: unknown;
          minSection?: unknown;
        };
        if (
          typeof parsed.version === "number" &&
          typeof parsed.recordCount === "number"
        ) {
          return {
            version: parsed.version,
            revision: revisionOf(parsed),
            recordCount: parsed.recordCount,
            ...minSectionProbeField(minSectionOf(parsed)),
          };
        }
      }
    } catch {
      // Corrupt meta: fall through to the index parse below.
    }
    try {
      // Legacy single-pair store (pre-sidecar): one index parse.
      if (await this.opts.adapter.exists(this.opts.indexPath)) {
        const parsed = JSON.parse(
          await this.opts.adapter.read(this.opts.indexPath),
        ) as IndexFile;
        if (typeof parsed.version !== "number") return null;
        return {
          version: parsed.version,
          revision: revisionOf(parsed),
          recordCount: parsed.records?.length ?? 0,
          ...minSectionProbeField(minSectionOf(parsed)),
        };
      }
      // Segmented store with a missing/corrupt meta sidecar: sum the
      // segment indexes so a healthy store is not misreported as absent.
      let version: number | null = null;
      let revision = 0;
      let minSectionTokens = DEFAULT_MIN_SECTION_TOKENS;
      let recordCount = 0;
      for (let seg = 0; seg < SEGMENT_COUNT; seg++) {
        const indexPath = this.segIndexPath(seg);
        if (!(await this.opts.adapter.exists(indexPath))) continue;
        const parsed = JSON.parse(
          await this.opts.adapter.read(indexPath),
        ) as IndexFile;
        if (typeof parsed.version !== "number") return null;
        if (version === null) {
          revision = revisionOf(parsed);
          minSectionTokens = minSectionOf(parsed);
        }
        version ??= parsed.version;
        recordCount += parsed.records?.length ?? 0;
      }
      return version === null
        ? null
        : {
            version,
            revision,
            recordCount,
            ...minSectionProbeField(minSectionTokens),
          };
    } catch {
      return null;
    }
  }

  async init(): Promise<void> {
    if (this.initialized) return;

    if (await this.opts.adapter.exists(this.sentinelPath)) {
      // A previous flush was interrupted mid-write. The touched
      // segments on disk are known-inconsistent; loading them would
      // silently slice vectors at wrong offsets. The lost records are
      // re-derivable (the indexer re-embeds from the vault), so
      // discard and rebuild instead of trusting garbage.
      logger.warn("embedding store was mid-write, discarding and rebuilding");
      await this.removeSentinel();
      this.initialized = true;
      this.markAllSegmentsDirty(); // next flush rewrites clean pairs
      // Discard mtimes too: a sidecar claiming "current" while the
      // records are gone would make the rebuild skip everything.
      this.fileMtimes.clear();
      this.mtimeDirty = true;
      this.minSection = this.desiredMinSection();
      this.epoch++;
      return;
    }

    // Legacy single-pair layout (`embeddings.bin` + `embeddings.index.json`)
    // → migrate in place: load it with the same validation, then rewrite
    // as segments and remove the legacy pair. Vectors are preserved —
    // nothing re-embeds. A crash during the migration flush leaves the
    // sentinel up, which degrades to the discard-and-rebuild path above
    // (same guarantee a crash during any flush has always had).
    if (await this.opts.adapter.exists(this.opts.indexPath)) {
      const outcome = await this.loadPairIntoMemory(
        this.opts.binPath,
        this.opts.indexPath,
      );
      this.initialized = true;
      if (outcome === "version-mismatch" || outcome === "unreadable") {
        this.markAllSegmentsDirty();
      } else {
        logger.info(
          "embedding store: migrating single-pair layout to segments",
          {
            records: this.records.size,
          },
        );
        this.markAllSegmentsDirty();
        await this.loadMtimes();
        await this.flush();
      }
      // Legacy pair is superseded either way (migrated or scheduled for
      // re-index); remove it so the next init takes the segment path.
      await this.removeQuietly(this.opts.indexPath);
      await this.removeQuietly(this.opts.binPath);
      return;
    }

    // Segmented layout: load every existing segment pair.
    let anyVersionMismatch = false;
    for (let seg = 0; seg < SEGMENT_COUNT; seg++) {
      const indexPath = this.segIndexPath(seg);
      if (!(await this.opts.adapter.exists(indexPath))) continue;
      const outcome = await this.loadPairIntoMemory(
        this.segBinPath(seg),
        indexPath,
      );
      if (outcome === "version-mismatch") {
        anyVersionMismatch = true;
        break;
      }
      if (outcome !== "ok") this.dirtySegments.add(seg);
    }
    if (anyVersionMismatch) {
      // Segments are always written together under one FORMAT_VERSION;
      // a mismatch means a plugin upgrade with incompatible hashes —
      // same clean re-index the single-pair layout performed.
      this.records.clear();
      this.fileIndex.clear();
      this.minSection = this.desiredMinSection();
      this.epoch++;
      this.markAllSegmentsDirty();
    }
    this.initialized = true;
    await this.loadMtimes();
  }

  /**
   * Load one bin+index pair into memory with bounds validation.
   * Returns "ok", "ok-partial" (some records skipped — caller marks
   * the segment dirty so the next flush self-heals), "unreadable", or
   * "version-mismatch".
   */
  private async loadPairIntoMemory(
    binPath: string,
    indexPath: string,
  ): Promise<"ok" | "ok-partial" | "unreadable" | "version-mismatch"> {
    let parsed: IndexFile;
    try {
      const text = await this.opts.adapter.read(indexPath);
      parsed = JSON.parse(text) as IndexFile;
    } catch (error) {
      logger.warn("embedding index unreadable, starting fresh", {
        indexPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return "unreadable";
    }

    // v1 is intentionally not grandfathered: all v1 stores were migrated
    // to v2 by migrateV1FlatStore; any remaining v1 index is stale and
    // is treated as a version mismatch (triggers re-index).
    if (parsed.version !== FORMAT_VERSION) {
      logger.warn("embedding index format version mismatch, re-indexing", {
        expected: FORMAT_VERSION,
        found: parsed.version,
      });
      return "version-mismatch";
    }
    if (revisionOf(parsed) !== this.vectorRevision) {
      logger.warn("embedding index vector revision mismatch, re-indexing", {
        expected: this.vectorRevision,
        found: revisionOf(parsed),
      });
      return "version-mismatch";
    }

    // The records on disk say which threshold they were built with; an
    // empty pair says nothing, so it leaves the store's own value alone.
    if (parsed.records.length > 0) {
      this.minSection = minSectionOf(parsed);
      this.epoch++;
    }
    if (parsed.records.length === 0) return "ok";
    if (!(await this.opts.adapter.exists(binPath))) {
      return parsed.records.length > 0 ? "ok-partial" : "ok";
    }

    const buf = await this.opts.adapter.readBinary(binPath);
    const all = new Float32Array(buf);

    let skippedAny = false;
    for (const idx of parsed.records) {
      // Defense-in-depth behind the sentinel: a corrupt/truncated bin
      // or a stale index that slipped past the sentinel must never
      // yield a wrong-dimension Float32Array. On any inconsistency,
      // skip the record and mark dirty so the next flush self-heals.
      if (
        idx.byteOffset < 0 ||
        idx.byteLength < 0 ||
        idx.byteOffset % 4 !== 0 ||
        idx.byteLength % 4 !== 0 ||
        idx.byteOffset + idx.byteLength > buf.byteLength
      ) {
        logger.warn("embedding record out of bounds, skipping", {
          chunkId: idx.chunkId,
          byteOffset: idx.byteOffset,
          byteLength: idx.byteLength,
          bufByteLength: buf.byteLength,
        });
        skippedAny = true;
        continue;
      }
      const startFloat = idx.byteOffset / 4;
      const lenFloat = idx.byteLength / 4;
      // Copy into a fresh Float32Array so each record owns its buffer
      // independently of the read-side ArrayBuffer lifetime.
      const vector = new Float32Array(
        all.subarray(startFloat, startFloat + lenFloat),
      );
      this.records.set(idx.chunkId, {
        chunkId: idx.chunkId,
        filePath: idx.filePath,
        offset: idx.offset,
        heading: idx.heading,
        contentHash: idx.contentHash,
        vector,
      });
      let fileSet = this.fileIndex.get(idx.filePath);
      if (!fileSet) {
        fileSet = new Set();
        this.fileIndex.set(idx.filePath, fileSet);
      }
      fileSet.add(idx.chunkId);
    }

    return skippedAny ? "ok-partial" : "ok";
  }

  /** Remove a file, tolerating absence and adapter errors. */
  private async removeQuietly(path: string): Promise<void> {
    try {
      if (await this.opts.adapter.exists(path)) {
        await this.opts.adapter.remove(path);
      }
    } catch (error) {
      logger.warn("could not remove superseded store file", {
        path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Best-effort load of the mtimes sidecar; absent/corrupt → empty map. */
  private async loadMtimes(): Promise<void> {
    try {
      if (!(await this.opts.adapter.exists(this.mtimesPath))) return;
      const parsed = JSON.parse(
        await this.opts.adapter.read(this.mtimesPath),
      ) as Record<string, unknown>;
      for (const [path, mtime] of Object.entries(parsed)) {
        if (typeof mtime === "number") this.fileMtimes.set(path, mtime);
      }
    } catch (error) {
      logger.warn("mtimes sidecar unreadable, ignoring", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  size(): number {
    return this.records.size;
  }

  hasRecords(filePath: string): boolean {
    const set = this.fileIndex.get(filePath);
    return set !== undefined && set.size > 0;
  }

  mtimeFor(filePath: string): number | undefined {
    return this.fileMtimes.get(filePath);
  }

  setMtime(filePath: string, mtime: number): void {
    if (this.fileMtimes.get(filePath) === mtime) return;
    this.fileMtimes.set(filePath, mtime);
    this.mtimeDirty = true;
  }

  async upsert(records: EmbeddingRecord[]): Promise<void> {
    if (!this.initialized) await this.init();
    this.upsertNow(records);
  }

  chunkEpoch(): number {
    return this.epoch;
  }

  replaceFile(
    filePath: string,
    records: EmbeddingRecord[],
    epoch: number,
    mtime?: number,
  ): boolean {
    // Synchronous from the check to the last write: nothing can reset the
    // store in between, so results built before a reset never land after it.
    if (!this.initialized || epoch !== this.epoch) return false;
    this.deleteNow(filePath);
    this.upsertNow(records);
    if (mtime !== undefined) this.setMtime(filePath, mtime);
    return true;
  }

  private upsertNow(records: EmbeddingRecord[]): void {
    for (const r of records) {
      if (r.vector.length !== this.vectorDim) {
        throw new Error(
          `embedding dim mismatch: chunkId=${r.chunkId} expected ${this.vectorDim} got ${r.vector.length}`,
        );
      }
      // If the chunkId already exists under a different filePath, remove it
      // from the old fileIndex entry before overwriting — and mark the
      // old path's segment dirty so the moved record vanishes on disk.
      const existing = this.records.get(r.chunkId);
      if (existing && existing.filePath !== r.filePath) {
        const oldSet = this.fileIndex.get(existing.filePath);
        if (oldSet) {
          oldSet.delete(r.chunkId);
          if (oldSet.size === 0) this.fileIndex.delete(existing.filePath);
        }
        this.dirtySegments.add(segmentOfPath(existing.filePath));
      }
      this.records.set(r.chunkId, r);
      let fileSet = this.fileIndex.get(r.filePath);
      if (!fileSet) {
        fileSet = new Set();
        this.fileIndex.set(r.filePath, fileSet);
      }
      fileSet.add(r.chunkId);
      this.dirtySegments.add(segmentOfPath(r.filePath));
    }
  }

  async delete(filePath: string): Promise<void> {
    if (!this.initialized) await this.init();
    this.deleteNow(filePath);
  }

  private deleteNow(filePath: string): void {
    if (this.fileMtimes.delete(filePath)) this.mtimeDirty = true;
    const chunkIds = this.fileIndex.get(filePath);
    if (!chunkIds || chunkIds.size === 0) return;
    for (const chunkId of chunkIds) {
      this.records.delete(chunkId);
    }
    this.fileIndex.delete(filePath);
    this.dirtySegments.add(segmentOfPath(filePath));
  }

  async purge(isExcluded: (filePath: string) => boolean): Promise<number> {
    if (!this.initialized) await this.init();
    // Both maps, not just `fileIndex`: a file that chunked to nothing
    // (an empty note) holds an mtime and no records, and leaving that
    // mtime behind would make the next rebuild skip the file for good
    // once the folder is un-excluded again.
    const doomed = new Set<string>();
    for (const filePath of this.fileIndex.keys()) {
      if (isExcluded(filePath)) doomed.add(filePath);
    }
    for (const filePath of this.fileMtimes.keys()) {
      if (isExcluded(filePath)) doomed.add(filePath);
    }
    if (doomed.size === 0) return 0;

    for (const filePath of doomed) {
      await this.delete(filePath);
    }
    // Flushed here rather than left to the caller: the whole point is
    // that the paths stop being on disk, and a purge that only reached
    // memory would be undone by the next reload.
    await this.flush();
    return doomed.size;
  }

  recordsFor(filePath: string): Iterable<EmbeddingRecord> {
    const chunkIds = this.fileIndex.get(filePath);
    if (!chunkIds) return [];
    const out: EmbeddingRecord[] = [];
    for (const chunkId of chunkIds) {
      const r = this.records.get(chunkId);
      if (r) out.push(r);
    }
    return out;
  }

  async *scan(): AsyncIterable<EmbeddingRecord> {
    if (!this.initialized) await this.init();
    for (const rec of this.records.values()) {
      yield rec;
    }
  }

  /** What a store with no records starts with: the setting, when given. */
  private desiredMinSection(): number {
    const want = this.opts.minSectionTokens;
    if (typeof want === "function") return want();
    return want ?? DEFAULT_MIN_SECTION_TOKENS;
  }

  /**
   * The threshold the records here were built with. It never follows the
   * setting by itself: only a reset (or a wipe) moves it, and each of those
   * bumps {@link chunkEpoch}, so a chunker that reads it and an upsert that
   * writes it see one value for the whole operation.
   */
  minSectionTokens(): number {
    return this.minSection;
  }

  async resetMinSectionTokens(minSectionTokens: number): Promise<void> {
    await this.init();
    this.records.clear();
    this.fileIndex.clear();
    this.fileMtimes.clear();
    this.mtimeDirty = true;
    this.minSection = minSectionTokens;
    this.epoch++;
    this.markAllSegmentsDirty();
    await this.flush();
  }

  /** Flushes run one at a time: a reset's empty write must not interleave with an older flush. */
  private flushTail: Promise<unknown> = Promise.resolve();

  flush(): Promise<void> {
    const run = this.flushTail.then(() => this.flushNow());
    this.flushTail = run.catch(() => undefined);
    return run;
  }

  private async flushNow(): Promise<void> {
    if (this.dirtySegments.size === 0) {
      // mtime-only change (the common autosave case): one small JSON
      // write, no sentinel needed — the sidecar is advisory and the
      // record pairs are untouched.
      if (this.mtimeDirty) await this.flushMtimes();
      return;
    }

    // One snapshot, taken synchronously: this flush's own dirty batch (the
    // shared set is detached now, so a reset or write landing during the
    // I/O below marks segments for the NEXT flush instead of being wiped by
    // this one), and the records, threshold, count and mtimes that go with
    // it. Nothing below reads live state again.
    const batch = new Set(this.dirtySegments);
    this.dirtySegments.clear();
    const minSection = this.minSectionTokens();
    const recordCount = this.records.size;
    const mtimesBatch = this.mtimeDirty
      ? JSON.stringify(Object.fromEntries(this.fileMtimes))
      : null;
    this.mtimeDirty = false;
    const bySegment = new Map<number, EmbeddingRecord[]>();
    for (const seg of batch) bySegment.set(seg, []);
    for (const r of this.records.values()) {
      bySegment.get(segmentOfPath(r.filePath))?.push(r);
    }

    try {
      // Ensure the parent directory exists before writing — on a fresh
      // install the per-providerKey subdirectory may not exist yet.
      const dir = this.opts.binPath.split("/").slice(0, -1).join("/");
      if (dir) await this.opts.adapter.mkdir(dir);

      // Raise the sentinel before touching any file: if the process dies
      // mid-flush the sentinel stays, signalling the next init() that the
      // touched segments are inconsistent.
      await this.opts.adapter.write(this.sentinelPath, "1");

      for (const [seg, recordList] of bySegment) {
        let totalFloats = 0;
        for (const r of recordList) totalFloats += r.vector.length;

        // `new Float32Array(n)` owns a fresh ArrayBuffer of exactly n*4
        // bytes (byteOffset 0) — write it directly, no copy needed.
        const bin = new Float32Array(totalFloats);
        const indexRecs: IndexRecord[] = [];
        let floatOffset = 0;
        for (const r of recordList) {
          const byteOffset = floatOffset * 4;
          const byteLength = r.vector.length * 4;
          bin.set(r.vector, floatOffset);
          floatOffset += r.vector.length;
          indexRecs.push({
            chunkId: r.chunkId,
            filePath: r.filePath,
            offset: r.offset,
            heading: r.heading,
            contentHash: r.contentHash,
            byteOffset,
            byteLength,
          });
        }

        await this.opts.adapter.writeBinary(this.segBinPath(seg), bin.buffer);
        const indexFile: IndexFile = {
          version: FORMAT_VERSION,
          revision: this.vectorRevision,
          ...minSectionField(minSection),
          records: indexRecs,
        };
        await this.opts.adapter.write(
          this.segIndexPath(seg),
          JSON.stringify(indexFile),
        );
      }

      // After the pairs, inside the sentinel window: a crash here leaves
      // the sentinel up, so init() discards records AND mtimes together.
      if (mtimesBatch !== null) await this.writeMtimes(mtimesBatch);

      // Meta sidecar last, still inside the window: it doubles as the
      // commit marker probe() trusts, so it must never describe segments
      // that didn't finish writing.
      await this.opts.adapter.write(
        this.metaPath,
        JSON.stringify({
          version: FORMAT_VERSION,
          revision: this.vectorRevision,
          ...minSectionField(minSection),
          recordCount,
        }),
      );

      // All writes succeeded — the segments are consistent, clear the sentinel.
      await this.removeSentinel();
    } catch (error) {
      // Hand the batch back so the next flush retries it.
      for (const seg of batch) this.dirtySegments.add(seg);
      if (mtimesBatch !== null) this.mtimeDirty = true;
      throw error;
    }
  }

  private async flushMtimes(): Promise<void> {
    const body = JSON.stringify(Object.fromEntries(this.fileMtimes));
    this.mtimeDirty = false;
    try {
      await this.writeMtimes(body);
    } catch (error) {
      this.mtimeDirty = true;
      throw error;
    }
  }

  private async writeMtimes(body: string): Promise<void> {
    const dir = this.mtimesPath.split("/").slice(0, -1).join("/");
    if (dir) await this.opts.adapter.mkdir(dir);
    await this.opts.adapter.write(this.mtimesPath, body);
  }

  /** Remove the sentinel, tolerating it already being gone. */
  private async removeSentinel(): Promise<void> {
    try {
      if (await this.opts.adapter.exists(this.sentinelPath)) {
        await this.opts.adapter.remove(this.sentinelPath);
      }
    } catch (error) {
      // A failed sentinel removal is non-fatal: a leftover sentinel
      // only triggers a (safe) discard-and-rebuild on next init().
      logger.warn("could not remove embedding store sentinel", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async close(): Promise<void> {
    await this.flush();
    this.records.clear();
    this.fileIndex.clear();
    this.fileMtimes.clear();
    this.dirtySegments.clear();
    this.mtimeDirty = false;
    this.initialized = false;
  }
}

export function createEmbeddingStore(opts: EmbeddingStoreOpts): EmbeddingStore {
  return new EmbeddingStoreImpl(opts);
}
