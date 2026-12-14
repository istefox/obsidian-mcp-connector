import { describe, expect, test, beforeEach } from "bun:test";
import {
  createLiveIndexer,
  createLowPowerIndexer,
  type VaultEvent,
  type VaultLike,
} from "./indexer";
import type { EmbeddingProvider } from "../types";
import {
  createEmbeddingStore,
  segmentOfPath,
  type EmbeddingRecord,
  type VaultAdapter,
} from "./store";
import type { Chunk } from "./chunker";

const DIM = 4;

/** In-memory vault with synchronous event dispatch. */
function makeVault(initial: Record<string, string> = {}): {
  vault: VaultLike;
  files: Map<string, string>;
  emit(event: VaultEvent, path: string, oldPath?: string): void;
} {
  const files = new Map<string, string>(Object.entries(initial));
  const handlers: Record<
    VaultEvent,
    Set<(p: string, oldPath?: string) => void>
  > = {
    modify: new Set(),
    create: new Set(),
    delete: new Set(),
    rename: new Set(),
  };
  const vault: VaultLike = {
    getMarkdownFiles: () => Array.from(files.keys()).map((path) => ({ path })),
    read: async (path) => {
      const v = files.get(path);
      if (v === undefined) throw new Error(`ENOENT ${path}`);
      return v;
    },
    on: (event, handler) => {
      handlers[event].add(handler);
      return () => {
        handlers[event].delete(handler);
      };
    },
  };
  function emit(event: VaultEvent, path: string, oldPath?: string) {
    for (const h of handlers[event]) h(path, oldPath);
  }
  return { vault, files, emit };
}

function memAdapter(): VaultAdapter {
  const f = new Map<string, string>();
  const b = new Map<string, ArrayBuffer>();
  return {
    async exists(p) {
      return f.has(p) || b.has(p);
    },
    async read(p) {
      const v = f.get(p);
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v;
    },
    async write(p, d) {
      f.set(p, d);
    },
    async readBinary(p) {
      const v = b.get(p);
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v.slice(0);
    },
    async writeBinary(p, d) {
      b.set(p, d.slice(0));
    },
    async remove(p) {
      f.delete(p);
      b.delete(p);
    },
    async mkdir() {},
  };
}

async function makeStore() {
  const store = createEmbeddingStore({
    adapter: memAdapter(),
    binPath: "/p/embeddings.bin",
    indexPath: "/p/embeddings.index.json",
    vectorDim: DIM,
  });
  await store.init();
  return store;
}

/**
 * Simple chunker: splits content on `---CHUNK---` markers.
 * Each chunk's contentHash is its position-stripped text so that
 * tests can reason about chunk-delta reuse without depending on
 * the real SHA-256 helper.
 */
async function fakeChunker(content: string): Promise<Chunk[]> {
  if (content.length === 0) return [];
  const parts = content
    .split("---CHUNK---")
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.map((text, i) => ({
    id: String(i),
    text,
    heading: null,
    offset: i * 10,
    contentHash: `h:${text}`,
  }));
}

function fakeEmbeddingProvider(): {
  embedder: EmbeddingProvider;
  embeds: () => string[];
  /** One entry per embed() invocation, preserving the batch shape. */
  embedCalls: () => string[][];
} {
  const calls: string[] = [];
  const shapes: string[][] = [];
  const embedder: EmbeddingProvider = {
    providerKey: "test-provider",
    dimensions: DIM,
    maxInputTokens: 512,
    getMaxInputTokens: async () => 512,
    embed: async (texts, _role) => {
      shapes.push([...texts]);
      for (const text of texts) calls.push(text);
      return texts.map((text) => {
        const v = new Float32Array(DIM);
        v[0] = text.length;
        return v;
      });
    },
    isAvailable: async () => true,
    getModelSizeBytes: () => 0,
  };
  return {
    embedder,
    embeds: () => [...calls],
    embedCalls: () => shapes.map((s) => [...s]),
  };
}

async function collect(
  store: Awaited<ReturnType<typeof makeStore>>,
): Promise<EmbeddingRecord[]> {
  const out: EmbeddingRecord[] = [];
  for await (const r of store.scan()) out.push(r);
  return out;
}

function pathsOf(recs: EmbeddingRecord[]): Set<string> {
  return new Set(recs.map((r) => r.filePath));
}

describe("live indexer", () => {
  let store: Awaited<ReturnType<typeof makeStore>>;

  beforeEach(async () => {
    store = await makeStore();
  });

  test("full build on start: indexes all markdown files", async () => {
    const { vault } = makeVault({
      "a.md": "alpha",
      "b.md": "bravo---CHUNK---bravo two",
    });
    const { embedder, embeds } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await indexer.start();
    await indexer.stop();

    expect(store.size()).toBe(3); // 1 + 2
    expect(embeds()).toEqual(
      expect.arrayContaining(["alpha", "bravo", "bravo\nbravo two"]),
    );
    const recs = await collect(store);
    expect(new Set(recs.map((r) => r.filePath))).toEqual(
      new Set(["a.md", "b.md"]),
    );
  });

  test("modify event re-embeds only changed chunks (chunk-delta)", async () => {
    const { vault, files, emit } = makeVault({
      "f.md": "one---CHUNK---two---CHUNK---three",
    });
    const { embedder, embeds } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await indexer.start();

    expect(embeds()).toEqual(["one", "one\ntwo", "two\nthree"]);

    // Edit: replace chunk 2 only.
    files.set("f.md", "one---CHUNK---TWO!---CHUNK---three");
    emit("modify", "f.md");
    await indexer.flush();

    // "one" reuses its vector via contentHash match. Chunk 2 changed
    // outright; chunk 3's OWN text is unchanged but its overlap prefix
    // (previous chunk's tail) changed, and the hash covers the enriched
    // text, so it re-embeds too instead of serving a stale vector.
    expect(embeds()).toEqual([
      "one",
      "one\ntwo",
      "two\nthree",
      "one\nTWO!",
      "TWO!\nthree",
    ]);
    expect(store.size()).toBe(3);

    await indexer.stop();
  });

  test("create event embeds new chunks", async () => {
    const { vault, files, emit } = makeVault({});
    const { embedder, embeds } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await indexer.start();

    expect(store.size()).toBe(0);

    files.set("new.md", "fresh content");
    emit("create", "new.md");
    await indexer.flush();

    expect(embeds()).toEqual(["fresh content"]);
    expect(store.size()).toBe(1);

    await indexer.stop();
  });

  test("delete event removes all chunks for the path", async () => {
    const { vault, files, emit } = makeVault({
      "doomed.md": "a---CHUNK---b---CHUNK---c",
      "kept.md": "x",
    });
    const { embedder } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await indexer.start();

    expect(store.size()).toBe(4);

    files.delete("doomed.md");
    emit("delete", "doomed.md");
    await indexer.flush();

    expect(store.size()).toBe(1);
    const recs = await collect(store);
    expect(recs[0]?.filePath).toBe("kept.md");

    await indexer.stop();
  });

  test("rename: drops the old path's records and indexes the new path", async () => {
    const { vault, files, emit } = makeVault({
      "old.md": "alpha---CHUNK---beta",
      "kept.md": "x",
    });
    const { embedder } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await indexer.start();
    expect(store.size()).toBe(3);

    files.set("new.md", files.get("old.md") as string);
    files.delete("old.md");
    emit("rename", "new.md", "old.md");
    await indexer.flush();

    const paths = new Set((await collect(store)).map((r) => r.filePath));
    expect(paths).toEqual(new Set(["new.md", "kept.md"]));
    expect(store.size()).toBe(3);

    await indexer.stop();
  });

  test("rename: a folder rename arrives as one event per file and covers each", async () => {
    const { vault, files, emit } = makeVault({
      "dir/a.md": "alpha",
      "dir/sub/b.md": "bravo",
    });
    const { embedder } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await indexer.start();

    files.set("moved/a.md", "alpha");
    files.set("moved/sub/b.md", "bravo");
    files.delete("dir/a.md");
    files.delete("dir/sub/b.md");
    emit("rename", "moved/a.md", "dir/a.md");
    emit("rename", "moved/sub/b.md", "dir/sub/b.md");
    await indexer.flush();

    const paths = (await collect(store)).map((r) => r.filePath).sort();
    expect(paths).toEqual(["moved/a.md", "moved/sub/b.md"]);

    await indexer.stop();
  });

  test("rename: to a non-markdown name drops the old records and indexes nothing", async () => {
    const { vault, files, emit } = makeVault({ "a.md": "alpha" });
    const { embedder, embeds } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await indexer.start();
    const embedsAfterBuild = embeds().length;

    files.set("a.txt", "alpha");
    files.delete("a.md");
    emit("rename", "a.txt", "a.md");
    await indexer.flush();

    expect(store.size()).toBe(0);
    expect(embeds().length).toBe(embedsAfterBuild);

    await indexer.stop();
  });

  test("rename: of a non-indexable file schedules nothing", async () => {
    const { vault, emit } = makeVault({ "a.md": "alpha" });
    const { embedder } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await indexer.start();

    emit("rename", "img/new.png", "img/old.png");
    expect(indexer.pending()).toBe(0);
    expect(store.size()).toBe(1);

    await indexer.stop();
  });

  test("debounce: rapid edits within debounceMs collapse to one process", async () => {
    const { vault, files, emit } = makeVault({
      "f.md": "v1",
    });
    const { embedder, embeds } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 50,
    });
    await indexer.start();

    files.set("f.md", "v2");
    emit("modify", "f.md");
    files.set("f.md", "v3");
    emit("modify", "f.md");
    files.set("f.md", "v4");
    emit("modify", "f.md");

    // Only one path has a pending timer (the same one keeps getting
    // rescheduled).
    expect(indexer.pending()).toBe(1);

    await indexer.flush();
    // Final state reflects v4. Initial build embedded "v1"; after
    // flush there is exactly one further embed for the new content.
    // Total embeds since start: ["v1", "v4"] — three rapid edits
    // collapsed into one re-process.
    expect(embeds()).toEqual(["v1", "v4"]);
    expect(store.size()).toBe(1);

    await indexer.stop();
  });

  test("stop unsubscribes from vault events (no further processing)", async () => {
    const { vault, files, emit } = makeVault({});
    const { embedder, embeds } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await indexer.start();
    await indexer.stop();

    files.set("post-stop.md", "should not embed");
    emit("create", "post-stop.md");
    // Wait long enough that any pending timer would have fired.
    await new Promise((r) => setTimeout(r, 80));

    expect(embeds()).toEqual([]); // nothing embedded after stop
    expect(store.size()).toBe(0);
  });

  test("rebuildAll re-processes the entire vault", async () => {
    const { vault, files } = makeVault({
      "a.md": "one",
      "b.md": "two",
    });
    const { embedder, embeds } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await indexer.start();
    expect(embeds()).toEqual(["one", "two"]);

    // Mutate vault directly without firing events; rebuildAll should
    // pick the new state up.
    files.set("a.md", "ONE!");
    files.set("c.md", "three");
    await indexer.rebuildAll();

    expect(embeds()).toEqual(["one", "two", "ONE!", "three"]);
    expect(store.size()).toBe(3);

    await indexer.stop();
  });

  test("rebuildAll checkpoints the store while it is still running", async () => {
    const { vault } = makeVault({
      "a.md": "one",
      "b.md": "two",
      "c.md": "three",
    });
    const { embedder } = fakeEmbeddingProvider();
    const flushedAt: number[] = [];
    const realFlush = store.flush.bind(store);
    store.flush = async () => {
      flushedAt.push(store.size());
      await realFlush();
    };
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      // The debounced flush cannot fire inside this test, so any flush
      // seen before the rebuild ends is a checkpoint.
      flushDebounceMs: 60_000,
      checkpointIntervalMs: 0,
    });
    await indexer.rebuildAll();
    expect(flushedAt).toEqual([1, 2, 3]);
    await indexer.stop();
  });

  test("with the default interval a short rebuild does not checkpoint", async () => {
    const { vault } = makeVault({ "a.md": "one", "b.md": "two" });
    const { embedder } = fakeEmbeddingProvider();
    let flushes = 0;
    const realFlush = store.flush.bind(store);
    store.flush = async () => {
      flushes++;
      await realFlush();
    };
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      flushDebounceMs: 60_000,
    });
    await indexer.rebuildAll();
    expect(flushes).toBe(0);
    await indexer.stop();
  });

  test("an interrupted rebuild leaves its checkpointed files on disk", async () => {
    const adapter = memAdapter();
    const mk = async () => {
      const s = createEmbeddingStore({
        adapter,
        binPath: "/p/embeddings.bin",
        indexPath: "/p/embeddings.index.json",
        vectorDim: DIM,
      });
      await s.init();
      return s;
    };
    const first = await mk();
    const { vault } = makeVault({
      "a.md": "one",
      "b.md": "two",
      "c.md": "boom",
    });
    const { embedder } = fakeEmbeddingProvider();
    const crashing: EmbeddingProvider = {
      ...embedder,
      embed: async (texts, role) => {
        if (texts.includes("boom")) throw new Error("crash");
        return embedder.embed(texts, role);
      },
    };
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder: crashing,
      store: first,
      flushDebounceMs: 60_000,
      checkpointIntervalMs: 0,
    });
    await indexer.rebuildAll().catch(() => {});
    // Simulated restart: a new store over the same files.
    const second = await mk();
    expect(second.size()).toBe(2);
    await indexer.stop();
  });

  test("chunker yielding zero chunks deletes any prior records for the path", async () => {
    const { vault, files, emit } = makeVault({
      "f.md": "content",
    });
    const { embedder } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await indexer.start();
    expect(store.size()).toBe(1);

    files.set("f.md", ""); // empty → fakeChunker returns []
    emit("modify", "f.md");
    await indexer.flush();
    expect(store.size()).toBe(0);

    await indexer.stop();
  });

  test("transient read error while path is still listed: records preserved (not a deletion)", async () => {
    const { vault, files, emit } = makeVault({
      "f.md": "one---CHUNK---two",
    });
    const { embedder } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await indexer.start();
    expect(store.size()).toBe(2);

    // Make read() throw while getMarkdownFiles() STILL lists the path
    // (file-lock / transient I/O — not a deletion).
    const realRead = vault.read.bind(vault);
    vault.read = async (p: string) => {
      if (p === "f.md") throw new Error("EBUSY simulated file lock");
      return realRead(p);
    };
    emit("modify", "f.md");
    await indexer.flush();

    // Vectors must survive: a transient error must not be treated as
    // a deletion.
    expect(store.size()).toBe(2);

    // Recover: read works again, no records were lost.
    vault.read = realRead;
    emit("modify", "f.md");
    await indexer.flush();
    expect(store.size()).toBe(2);

    await indexer.stop();
  });

  test("rebuildAll skips processing when isAvailable returns false", async () => {
    const { vault } = makeVault({ "a.md": "content" });
    const embeds: string[] = [];
    const unavailableProvider: EmbeddingProvider = {
      providerKey: "unavailable",
      dimensions: DIM,
      maxInputTokens: 512,
      getMaxInputTokens: async () => 512,
      embed: async (texts, _role) => {
        for (const t of texts) embeds.push(t);
        return texts.map(() => new Float32Array(DIM));
      },
      isAvailable: async () => false,
      getModelSizeBytes: () => 0,
    };
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder: unavailableProvider,
      store,
      debounceMs: 30,
    });
    await indexer.start();
    await indexer.stop();

    expect(embeds).toEqual([]);
    expect(store.size()).toBe(0);
  });

  test("only a pass that visits the whole vault marks the store's build complete (#694)", async () => {
    const { vault } = makeVault({ "a.md": "content" });
    const unavailable = fakeEmbeddingProvider().embedder;
    unavailable.isAvailable = async () => false;
    const skipped = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder: unavailable,
      store,
      debounceMs: 30,
    });
    store.markBuildIncomplete();
    await skipped.start();
    await skipped.stop();
    await store.flush();
    // A pass that never ran (model not available) vouches for nothing:
    // the store stays as unverified as it was (here, nothing on disk).
    expect((await store.probe())?.complete).not.toBe(true);

    const { embedder } = fakeEmbeddingProvider();
    const full = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await full.start();
    await full.stop();
    await store.flush();
    expect((await store.probe())?.complete).toBe(true);
  });

  test("a note still in the vault that cannot be read is recorded, not allowed to hold the index unready (#694)", async () => {
    const { vault } = makeVault({ "a.md": "alpha", "b.md": "bravo" });
    const read = vault.read;
    vault.read = async (path) => {
      if (path === "b.md") throw new Error("EBUSY b.md");
      return read(path);
    };
    const { embedder } = fakeEmbeddingProvider();
    const adapter = memAdapter();
    const open = () =>
      createEmbeddingStore({
        adapter,
        binPath: "/p/embeddings.bin",
        indexPath: "/p/embeddings.index.json",
        vectorDim: DIM,
      });
    const own = open();
    await own.init();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store: own,
      debounceMs: 30,
    });
    own.markBuildIncomplete();
    await indexer.start();
    await indexer.stop();
    await own.flush();
    // Certified without it, and the note to retry is on disk.
    expect(own.hasRecords("a.md")).toBe(true);
    expect(own.hasRecords("b.md")).toBe(false);
    expect((await own.probe())?.complete).toBe(true);
    const reopened = open();
    await reopened.init();
    expect(reopened.unreadablePaths()).toEqual(["b.md"]);

    // The next pass reads it again, embeds it, and clears the record.
    vault.read = read;
    const retry = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store: own,
      debounceMs: 30,
    });
    await retry.start();
    await retry.stop();
    await own.flush();
    expect(own.hasRecords("b.md")).toBe(true);
    expect(own.unreadablePaths()).toEqual([]);
  });

  test("a full pass that cannot read an indexed note drops its old records instead of serving them (#694)", async () => {
    const { vault } = makeVault({ "a.md": "alpha", "b.md": "bravo" });
    const { embedder } = fakeEmbeddingProvider();
    const first = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await first.start();
    await first.stop();
    expect(store.hasRecords("b.md")).toBe(true);

    const read = vault.read;
    vault.read = async (path) => {
      if (path === "b.md") throw new Error("EBUSY b.md");
      return read(path);
    };
    const next = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await next.rebuildAll();
    await next.stop();
    // The certificate covers what the pass read: b.md is out of search
    // until a later pass reads it, and it is named as unreadable.
    expect(store.hasRecords("b.md")).toBe(false);
    expect(store.hasRecords("a.md")).toBe(true);
    expect(store.unreadablePaths()).toEqual(["b.md"]);
    expect(store.isBuildComplete()).toBe(true);
  });

  test("an overlapping pass that reads a note keeps it from the other pass's end-of-pass drop (#694)", async () => {
    const { vault } = makeVault({ "b.md": "bravo", "c.md": "charlie" });
    const { embedder } = fakeEmbeddingProvider();
    let parked!: () => void;
    const parkedAt = new Promise<void>((r) => (parked = r));
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let firstC = true;
    const embed = embedder.embed;
    embedder.embed = async (texts, role) => {
      if (firstC && texts.some((t) => t.startsWith("charlie"))) {
        firstC = false;
        parked();
        await released;
      }
      return embed(texts, role);
    };
    const read = vault.read;
    let failOnce = true;
    vault.read = async (path) => {
      if (path === "b.md" && failOnce) {
        failOnce = false;
        throw new Error("EBUSY b.md");
      }
      return read(path);
    };
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 5,
    });
    const first = indexer.start();
    await parkedAt;
    // A second pass (the Rebuild button) reads b.md fine.
    const second = indexer.rebuildAll();
    const end = Date.now() + 2000;
    while (!store.hasRecords("b.md") && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(store.hasRecords("b.md")).toBe(true);
    release();
    await Promise.all([first, second]);
    await indexer.stop();
    expect(store.hasRecords("b.md")).toBe(true);
    expect(store.unreadablePaths()).toEqual([]);
  });

  for (const landing of ["before", "after"] as const) {
    test(`a live edit landing ${landing} the end-of-pass drop reaches it keeps its fresh records (#694)`, async () => {
      // Locked notes ahead of b.md give the drop enough turns for the
      // live edit to land in the middle of it.
      const locked = Array.from(
        { length: 25 },
        (_, i) => `a${String(i).padStart(2, "0")}.md`,
      );
      const { vault, files, emit } = makeVault({
        ...Object.fromEntries(locked.map((p) => [p, `alpha ${p}`])),
        "b.md": "bravo",
        "c.md": "charlie",
      });
      const { embedder } = fakeEmbeddingProvider();
      const gate = () => {
        let open!: () => void;
        const opened = new Promise<void>((r) => (open = r));
        return { open, opened };
      };
      const cParked = gate();
      const cRelease = gate();
      const bParked = gate();
      const bRelease = gate();
      const embed = embedder.embed;
      embedder.embed = async (texts, role) => {
        if (texts.some((t) => t.startsWith("charlie"))) {
          cParked.open();
          await cRelease.opened;
        }
        if (texts.some((t) => t.startsWith("bravo two"))) {
          bParked.open();
          await bRelease.opened;
        }
        return embed(texts, role);
      };
      const read = vault.read;
      let failB = true;
      vault.read = async (path) => {
        if (path.startsWith("a")) throw new Error(`EBUSY ${path}`);
        if (path === "b.md" && failB) {
          failB = false;
          throw new Error("EBUSY b.md");
        }
        return read(path);
      };
      // The drop runs the locked notes first, then b.md. Let the live edit
      // of b.md finish at the drop of a00.md (before b.md's turn) or once
      // the drop is over (after it). A read that succeeded takes b.md out
      // of the set at once, so the drop never reaches a delete of b.md.
      const del = store.delete.bind(store);
      store.delete = async (path) => {
        if (landing === "before" && path === "a00.md") bRelease.open();
        await del(path);
      };
      const setUnread = store.setUnreadablePaths.bind(store);
      store.setUnreadablePaths = (paths) => {
        if (landing === "after") bRelease.open();
        setUnread(paths);
      };
      const indexer = createLiveIndexer({
        vault,
        chunker: fakeChunker,
        embedder,
        store,
        debounceMs: 5,
      });
      try {
        const pass = indexer.start();
        await cParked.opened;
        // The pass gave up on b.md; a live edit now reads it fine and is
        // still embedding when the pass ends.
        files.set("b.md", "bravo two");
        emit("modify", "b.md");
        await bParked.opened;
        cRelease.open();
        await pass;
        const end = Date.now() + 2000;
        while (!store.hasRecords("b.md") && Date.now() < end) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await indexer.flush();
        expect(store.hasRecords("b.md")).toBe(true);
        expect(store.hasRecords("a00.md")).toBe(false);
        expect(store.unreadablePaths()).toContain("a00.md");
        if (landing === "before") {
          expect(store.unreadablePaths()).toEqual(locked);
        }
      } finally {
        cRelease.open();
        bRelease.open();
        store.delete = del;
        store.setUnreadablePaths = setUnread;
        await indexer.stop();
      }
    });
  }

  test("a live edit settling anywhere in the end-of-pass drop keeps its fresh records, at every position of its note (#694)", async () => {
    // The reviewer's orderings: b.md sits after `position` locked notes,
    // and its live edit is released at the drop's first delete, so it
    // settles somewhere between that delete and b.md's own turn.
    const failures: number[] = [];
    for (let position = 1; position <= 14; position++) {
      const store = await makeStore();
      const locks = Array.from({ length: 18 }, (_, i) => `lock${i}.md`);
      const order = [
        ...locks.slice(0, position),
        "b.md",
        ...locks.slice(position),
        "c.md",
      ];
      const { vault, files, emit } = makeVault(
        Object.fromEntries(
          order.map((p) => [p, p === "b.md" ? "bravo" : `text ${p}`]),
        ),
      );
      const { embedder } = fakeEmbeddingProvider();
      const gate = () => {
        let open!: () => void;
        const opened = new Promise<void>((r) => (open = r));
        return { open, opened };
      };
      const cParked = gate();
      const cRelease = gate();
      const bParked = gate();
      const bRelease = gate();
      const embed = embedder.embed;
      embedder.embed = async (texts, role) => {
        if (texts.some((t) => t.startsWith("text c.md changed"))) {
          cParked.open();
          await cRelease.opened;
        }
        if (texts.some((t) => t.startsWith("bravo two"))) {
          bParked.open();
          await bRelease.opened;
        }
        return embed(texts, role);
      };
      const indexer = createLiveIndexer({
        vault,
        chunker: fakeChunker,
        embedder,
        store,
        debounceMs: 1,
      });
      await indexer.start();
      const read = vault.read;
      let failB = true;
      vault.read = async (path) => {
        if (path.startsWith("lock")) throw new Error(`EBUSY ${path}`);
        if (path === "b.md" && failB) {
          failB = false;
          throw new Error("EBUSY b.md");
        }
        return read(path);
      };
      const del = store.delete.bind(store);
      store.delete = async (path) => {
        if (path === "lock0.md") bRelease.open();
        await del(path);
      };
      try {
        files.set("c.md", "text c.md changed");
        const pass = indexer.rebuildAll();
        await cParked.opened;
        files.set("b.md", "bravo two");
        emit("modify", "b.md");
        await bParked.opened;
        cRelease.open();
        await pass;
        await indexer.flush();
        const fresh = [...store.recordsFor("b.md")].some((r) =>
          r.contentHash.includes("bravo two"),
        );
        if (!fresh) failures.push(position);
      } finally {
        cRelease.open();
        bRelease.open();
        store.delete = del;
        await indexer.stop();
      }
    }
    expect(failures).toEqual([]);
  });

  test("a live edit that reads a note the pass could not but then fails to embed it leaves the note unread (#694)", async () => {
    const { vault, files, emit } = makeVault({
      "b.md": "bravo",
      "c.md": "charlie",
    });
    const { embedder } = fakeEmbeddingProvider();
    let cParked!: () => void;
    const cAt = new Promise<void>((r) => (cParked = r));
    let cRelease!: () => void;
    const cReleased = new Promise<void>((r) => (cRelease = r));
    let bFailed!: () => void;
    const bFailedAt = new Promise<void>((r) => (bFailed = r));
    const embed = embedder.embed;
    embedder.embed = async (texts, role) => {
      if (texts.some((t) => t.startsWith("charlie two"))) {
        cParked();
        await cReleased;
      }
      if (texts.some((t) => t.startsWith("bravo two"))) {
        bFailed();
        throw new Error("embed failed");
      }
      return embed(texts, role);
    };
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 1,
    });
    await indexer.start();
    expect(store.hasRecords("b.md")).toBe(true);
    const read = vault.read;
    let failB = true;
    vault.read = async (path) => {
      if (path === "b.md" && failB) {
        failB = false;
        throw new Error("EBUSY b.md");
      }
      return read(path);
    };
    try {
      files.set("c.md", "charlie two");
      const pass = indexer.rebuildAll();
      await cAt;
      // The pass gave up on b.md. A live edit reads it fine, then
      // cannot embed it: nothing fresh was written, so the note is no
      // more indexed than when the pass failed to read it.
      files.set("b.md", "bravo two");
      emit("modify", "b.md");
      await bFailedAt;
      await new Promise((r) => setTimeout(r, 5));
      cRelease();
      await pass;
      expect(store.hasRecords("b.md")).toBe(false);
      expect(store.unreadablePaths()).toEqual(["b.md"]);
    } finally {
      cRelease();
      await indexer.stop();
    }
  });

  test("a note the pass could not read but a live edit then indexed keeps its fresh records (#694)", async () => {
    const { vault, files, emit } = makeVault({
      "b.md": "bravo",
      "c.md": "charlie",
    });
    const { embedder } = fakeEmbeddingProvider();
    let parked!: () => void;
    const parkedAt = new Promise<void>((r) => (parked = r));
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const embed = embedder.embed;
    embedder.embed = async (texts, role) => {
      if (texts.some((t) => t.startsWith("charlie"))) {
        parked();
        await released;
      }
      return embed(texts, role);
    };
    const read = vault.read;
    let failOnce = true;
    vault.read = async (path) => {
      if (path === "b.md" && failOnce) {
        failOnce = false;
        throw new Error("EBUSY b.md");
      }
      return read(path);
    };
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 5,
    });
    const pass = indexer.start();
    await parkedAt;
    // The pass has given up on b.md; a live edit now reads it fine.
    files.set("b.md", "bravo two");
    emit("modify", "b.md");
    const end = Date.now() + 2000;
    while (!store.hasRecords("b.md") && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(store.hasRecords("b.md")).toBe(true);
    release();
    await pass;
    await indexer.stop();
    expect(store.hasRecords("b.md")).toBe(true);
    expect(store.unreadablePaths()).toEqual([]);
    expect(store.isBuildComplete()).toBe(true);
  });

  test("a recorded note whose records look current is still read again by the next pass (#694)", async () => {
    const { vault } = makeVault({ "a.md": "alpha" });
    const { embedder } = fakeEmbeddingProvider();
    const first = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await first.start();
    await first.stop();
    store.setUnreadablePaths(["a.md"]);
    const reads: string[] = [];
    const read = vault.read;
    vault.read = async (path) => {
      reads.push(path);
      return read(path);
    };
    const next = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await next.start();
    await next.stop();
    expect(reads).toContain("a.md");
    expect(store.unreadablePaths()).toEqual([]);
  });

  test("a path renamed or deleted while no indexer ran is pruned on the next start", async () => {
    const { vault, files } = makeVault({
      "old.md": "alpha",
      "kept.md": "bravo",
      "gone.md": "charlie",
    });
    const { embedder } = fakeEmbeddingProvider();
    const first = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await first.start();
    await first.stop();
    expect(pathsOf(await collect(store))).toEqual(
      new Set(["old.md", "kept.md", "gone.md"]),
    );

    // Offline: one file renamed, one deleted.
    files.set("new.md", files.get("old.md") ?? "");
    files.delete("old.md");
    files.delete("gone.md");
    const second = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await second.start();
    await second.stop();

    expect(pathsOf(await collect(store))).toEqual(
      new Set(["new.md", "kept.md"]),
    );
    expect(store.mtimeFor("old.md")).toBeUndefined();
  });

  test("prune keeps records of a file that is excluded but still in the vault", async () => {
    const { vault } = makeVault({ "keep.md": "alpha", "later.md": "bravo" });
    const { embedder } = fakeEmbeddingProvider();
    const excluded = new Set<string>();
    const make = () =>
      createLiveIndexer({
        vault,
        chunker: fakeChunker,
        embedder,
        store,
        isExcluded: (p) => excluded.has(p),
        debounceMs: 30,
      });
    const first = make();
    await first.start();
    await first.stop();

    excluded.add("later.md");
    const second = make();
    await second.start();
    await second.stop();

    expect(pathsOf(await collect(store))).toEqual(
      new Set(["keep.md", "later.md"]),
    );
  });

  test("overlap context is prepended to consecutive chunk embed inputs", async () => {
    const { vault } = makeVault({
      "f.md": "first---CHUNK---second---CHUNK---third",
    });
    const { embedder, embeds } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await indexer.start();
    await indexer.stop();

    // No punctuation → extractLastSentence returns the full previous text.
    // chunk[1] gets "first\nsecond"; chunk[2] gets "second\nthird".
    expect(embeds()).toEqual(["first", "first\nsecond", "second\nthird"]);
  });

  test("read error while path is absent from getMarkdownFiles: genuine deletion", async () => {
    const { vault, files, emit } = makeVault({
      "f.md": "one---CHUNK---two",
    });
    const { embedder } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 30,
    });
    await indexer.start();
    expect(store.size()).toBe(2);

    // The file is gone: removed from the map so getMarkdownFiles()
    // no longer lists it and read() throws ENOENT.
    files.delete("f.md");
    emit("delete", "f.md");
    await indexer.flush();

    expect(store.size()).toBe(0);

    await indexer.stop();
  });
});

/**
 * Wrap an `EmbeddingStore` so its `flush()` call count can be observed by
 * tests. The wrapper proxies every method to the wrapped store; only
 * `flush` is instrumented.
 */
function wrapStoreWithFlushSpy(store: Awaited<ReturnType<typeof makeStore>>): {
  store: typeof store;
  flushCalls: () => number;
} {
  let calls = 0;
  // Class methods on `store` are not enumerable own properties, so a
  // spread would lose them. Delegate explicitly.
  const wrapped: typeof store = {
    init: () => store.init(),
    size: () => store.size(),
    scan: () => store.scan(),
    recordsFor: (path) => store.recordsFor(path),
    hasRecords: (path) => store.hasRecords(path),
    mtimeFor: (path) => store.mtimeFor(path),
    setMtime: (path, mtime) => store.setMtime(path, mtime),
    probe: () => store.probe(),
    markBuildIncomplete: () => store.markBuildIncomplete(),
    markBuildComplete: () => store.markBuildComplete(),
    isBuildComplete: () => store.isBuildComplete(),
    setUnreadablePaths: (paths) => store.setUnreadablePaths(paths),
    unreadablePaths: () => store.unreadablePaths(),
    purge: (isExcluded) => store.purge(isExcluded),
    upsert: (records) => store.upsert(records),
    delete: (path) => store.delete(path),
    close: () => store.close(),
    flush: async () => {
      calls++;
      await store.flush();
    },
  };
  return { store: wrapped, flushCalls: () => calls };
}

describe("live indexer — flush debounce", () => {
  let rawStore: Awaited<ReturnType<typeof makeStore>>;

  beforeEach(async () => {
    rawStore = await makeStore();
  });

  test("create event flushes store after flushDebounceMs of idle", async () => {
    const { vault, files, emit } = makeVault({});
    const { embedder } = fakeEmbeddingProvider();
    const { store, flushCalls } = wrapStoreWithFlushSpy(rawStore);

    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 10,
      flushDebounceMs: 20,
    });
    await indexer.start();
    expect(flushCalls()).toBe(0);

    files.set("new.md", "fresh content");
    emit("create", "new.md");

    // Wait for processFile debounce + flush debounce + slack.
    await new Promise((r) => setTimeout(r, 80));
    expect(flushCalls()).toBeGreaterThanOrEqual(1);

    await indexer.stop();
  });

  test("modify event flushes store after flushDebounceMs", async () => {
    const { vault, files, emit } = makeVault({ "a.md": "v1" });
    const { embedder } = fakeEmbeddingProvider();
    const { store, flushCalls } = wrapStoreWithFlushSpy(rawStore);

    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 10,
      flushDebounceMs: 20,
    });
    await indexer.start();
    const startCalls = flushCalls();

    files.set("a.md", "v2");
    emit("modify", "a.md");
    await new Promise((r) => setTimeout(r, 80));

    expect(flushCalls()).toBeGreaterThan(startCalls);

    await indexer.stop();
  });

  test("delete event flushes store after flushDebounceMs", async () => {
    const { vault, files, emit } = makeVault({ "a.md": "v1" });
    const { embedder } = fakeEmbeddingProvider();
    const { store, flushCalls } = wrapStoreWithFlushSpy(rawStore);

    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 10,
      flushDebounceMs: 20,
    });
    await indexer.start();
    const startCalls = flushCalls();

    files.delete("a.md");
    emit("delete", "a.md");
    await new Promise((r) => setTimeout(r, 80));

    expect(flushCalls()).toBeGreaterThan(startCalls);

    await indexer.stop();
  });

  test("rapid burst of edits coalesces to a single debounced flush", async () => {
    const { vault, files, emit } = makeVault({ "a.md": "v1" });
    const { embedder } = fakeEmbeddingProvider();
    const { store, flushCalls } = wrapStoreWithFlushSpy(rawStore);

    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 10,
      flushDebounceMs: 50,
    });
    await indexer.start();
    const startCalls = flushCalls();

    // Three edits, each within the flush debounce window.
    files.set("a.md", "v2");
    emit("modify", "a.md");
    await new Promise((r) => setTimeout(r, 20));
    files.set("a.md", "v3");
    emit("modify", "a.md");
    await new Promise((r) => setTimeout(r, 20));
    files.set("a.md", "v4");
    emit("modify", "a.md");

    // Wait for the final debounce cycle to settle.
    await new Promise((r) => setTimeout(r, 120));

    // Exactly one flush for the whole burst.
    expect(flushCalls() - startCalls).toBe(1);

    await indexer.stop();
  });

  test("stop() forces pending debounced flush to run", async () => {
    const { vault, files, emit } = makeVault({});
    const { embedder } = fakeEmbeddingProvider();
    const { store, flushCalls } = wrapStoreWithFlushSpy(rawStore);

    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 5,
      // Long enough that the timer would not fire before stop() does.
      flushDebounceMs: 10_000,
    });
    await indexer.start();
    const startCalls = flushCalls();

    files.set("new.md", "fresh");
    emit("create", "new.md");
    // Wait only long enough for processFile to complete and schedule the
    // flush timer — not long enough for the 10-second timer to fire.
    await new Promise((r) => setTimeout(r, 40));

    await indexer.stop();

    // stop() must have drained the pending flush.
    expect(flushCalls() - startCalls).toBe(1);
  });

  test("public flush() drains pending debounced flush", async () => {
    const { vault, files, emit } = makeVault({});
    const { embedder } = fakeEmbeddingProvider();
    const { store, flushCalls } = wrapStoreWithFlushSpy(rawStore);

    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 5,
      flushDebounceMs: 10_000,
    });
    await indexer.start();
    const startCalls = flushCalls();

    files.set("new.md", "fresh");
    emit("create", "new.md");

    // flush() drains both the pending processFile timer AND the pending
    // flush timer, so the caller observes "fully persisted" synchronously.
    await indexer.flush();

    expect(flushCalls() - startCalls).toBeGreaterThanOrEqual(1);

    await indexer.stop();
  });
});

describe("live indexer — start({ initialRebuild: false })", () => {
  let rawStore: Awaited<ReturnType<typeof makeStore>>;

  beforeEach(async () => {
    rawStore = await makeStore();
  });

  test("subscribes without running rebuildAll", async () => {
    const { vault } = makeVault({
      "a.md": "alpha",
      "b.md": "bravo",
    });
    const { embedder, embeds } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store: rawStore,
      debounceMs: 10,
      flushDebounceMs: 10,
    });

    await indexer.start({ initialRebuild: false });

    // No embeds because rebuildAll was skipped.
    expect(embeds()).toEqual([]);
    expect(rawStore.size()).toBe(0);

    await indexer.stop();
  });

  test("subscribes so a subsequent vault create event triggers processFile + flush", async () => {
    const { vault, files, emit } = makeVault({});
    const { embedder, embeds } = fakeEmbeddingProvider();
    const { store, flushCalls } = wrapStoreWithFlushSpy(rawStore);

    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 10,
      flushDebounceMs: 20,
    });
    await indexer.start({ initialRebuild: false });
    expect(embeds()).toEqual([]);

    // The whole point of an auto-subscribed DLC indexer: future events
    // flow into the store + persist to disk without an explicit rebuild.
    files.set("new.md", "fresh content");
    emit("create", "new.md");
    await new Promise((r) => setTimeout(r, 80));

    expect(embeds()).toContain("fresh content");
    expect(store.size()).toBeGreaterThan(0);
    expect(flushCalls()).toBeGreaterThanOrEqual(1);

    await indexer.stop();
  });

  test("explicit rebuildAll() after subscribe-only start still indexes the vault", async () => {
    const { vault } = makeVault({ "a.md": "alpha" });
    const { embedder, embeds } = fakeEmbeddingProvider();

    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store: rawStore,
      debounceMs: 5,
      flushDebounceMs: 5,
    });
    await indexer.start({ initialRebuild: false });
    expect(embeds()).toEqual([]);

    await indexer.rebuildAll();
    expect(embeds()).toContain("alpha");

    await indexer.stop();
  });
});

/** mtime-aware in-memory vault for the low-power tests. */
function makeMtimeVault(
  initial: Record<string, { content: string; mtime: number }>,
): {
  vault: VaultLike;
  files: Map<string, { content: string; mtime: number }>;
} {
  const files = new Map(Object.entries(initial));
  const vault: VaultLike = {
    getMarkdownFiles: () =>
      Array.from(files.entries()).map(([path, { mtime }]) => ({ path, mtime })),
    read: async (path) => {
      const v = files.get(path);
      if (v === undefined) throw new Error(`ENOENT ${path}`);
      return v.content;
    },
    on: () => () => undefined, // low-power doesn't subscribe
  };
  return { vault, files };
}

/** Adapter that counts writeBinary calls so we can assert batching. */
function countingAdapter(): {
  adapter: VaultAdapter;
  writeBinaryCount: () => number;
} {
  const f = new Map<string, string>();
  const b = new Map<string, ArrayBuffer>();
  let writeBinary = 0;
  const adapter: VaultAdapter = {
    async exists(p) {
      return f.has(p) || b.has(p);
    },
    async read(p) {
      const v = f.get(p);
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v;
    },
    async write(p, d) {
      f.set(p, d);
    },
    async readBinary(p) {
      const v = b.get(p);
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v.slice(0);
    },
    async writeBinary(p, d) {
      writeBinary += 1;
      b.set(p, d.slice(0));
    },
    async remove(p) {
      f.delete(p);
      b.delete(p);
    },
    async mkdir() {},
  };
  return { adapter, writeBinaryCount: () => writeBinary };
}

describe("low-power indexer", () => {
  test("first cycle after a restart prunes paths that vanished while stopped", async () => {
    const localStore = await makeStore();
    const { vault, files } = makeMtimeVault({
      "old.md": { content: "alpha", mtime: 100 },
      "kept.md": { content: "bravo", mtime: 100 },
    });
    const { embedder } = fakeEmbeddingProvider();
    const make = () =>
      createLowPowerIndexer({
        vault,
        chunker: fakeChunker,
        embedder,
        store: localStore,
        intervalMs: 1_000_000,
      });
    const first = make();
    await first.start();
    await first.stop();

    files.set("new.md", { content: "alpha", mtime: 100 });
    files.delete("old.md");
    // A fresh indexer has an empty lastSeenMtime: only the store knows
    // about old.md.
    const second = make();
    await second.start();
    await second.stop();

    expect(pathsOf(await collect(localStore))).toEqual(
      new Set(["new.md", "kept.md"]),
    );
  });

  test("first start processes every file (lastSeenMtime is empty)", async () => {
    const localStore = await makeStore();
    const { vault } = makeMtimeVault({
      "a.md": { content: "alpha", mtime: 100 },
      "b.md": { content: "bravo", mtime: 200 },
    });
    const { embedder, embeds } = fakeEmbeddingProvider();
    const indexer = createLowPowerIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store: localStore,
      intervalMs: 10_000,
    });
    await indexer.start();
    expect(embeds()).toEqual(expect.arrayContaining(["alpha", "bravo"]));
    expect(localStore.size()).toBe(2);
    await indexer.stop();
  });

  test("a long cycle checkpoints the store before it ends", async () => {
    const localStore = await makeStore();
    const { vault } = makeMtimeVault({
      "a.md": { content: "alpha", mtime: 100 },
      "b.md": { content: "bravo", mtime: 200 },
      "c.md": { content: "charlie", mtime: 300 },
    });
    const { embedder } = fakeEmbeddingProvider();
    const flushedAt: number[] = [];
    const realFlush = localStore.flush.bind(localStore);
    localStore.flush = async () => {
      flushedAt.push(localStore.size());
      await realFlush();
    };
    const indexer = createLowPowerIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store: localStore,
      intervalMs: 10_000,
      checkpointIntervalMs: 0,
    });
    await indexer.start();
    // Three checkpoints, then the end-of-cycle flush.
    expect(flushedAt).toEqual([1, 2, 3, 3]);
    await indexer.stop();
  });

  test("second cycle skips files whose mtime did not advance", async () => {
    const localStore = await makeStore();
    const { vault, files } = makeMtimeVault({
      "a.md": { content: "alpha", mtime: 100 },
    });
    const { embedder, embeds } = fakeEmbeddingProvider();
    const indexer = createLowPowerIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store: localStore,
      intervalMs: 10_000,
    });
    await indexer.start();
    expect(embeds()).toEqual(["alpha"]);

    // Same mtime → next cycle is a no-op for this file.
    await indexer.flush();
    expect(embeds()).toEqual(["alpha"]); // no new embeds

    // Bump mtime + change content → cycle picks it up.
    files.set("a.md", { content: "alpha v2", mtime: 200 });
    await indexer.flush();
    expect(embeds()).toEqual(["alpha", "alpha v2"]);

    await indexer.stop();
  });

  test("disappeared files are dropped from the index on the next cycle", async () => {
    const localStore = await makeStore();
    const { vault, files } = makeMtimeVault({
      "doomed.md": { content: "go away", mtime: 100 },
      "kept.md": { content: "stays", mtime: 100 },
    });
    const { embedder } = fakeEmbeddingProvider();
    const indexer = createLowPowerIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store: localStore,
      intervalMs: 10_000,
    });
    await indexer.start();
    expect(localStore.size()).toBe(2);

    files.delete("doomed.md");
    await indexer.flush();
    expect(localStore.size()).toBe(1);
    const recs: EmbeddingRecord[] = [];
    for await (const r of localStore.scan()) recs.push(r);
    expect(recs[0]?.filePath).toBe("kept.md");

    await indexer.stop();
  });

  test("batched flush: one writeBinary per cycle, not one per file", async () => {
    const { adapter, writeBinaryCount } = countingAdapter();
    const localStore = createEmbeddingStore({
      adapter,
      binPath: "/p/embeddings.bin",
      indexPath: "/p/embeddings.index.json",
      vectorDim: DIM,
    });
    await localStore.init();

    const { vault } = makeMtimeVault({
      "a.md": { content: "alpha", mtime: 100 },
      "b.md": { content: "bravo", mtime: 100 },
      "c.md": { content: "charlie", mtime: 100 },
    });
    const { embedder } = fakeEmbeddingProvider();
    const indexer = createLowPowerIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store: localStore,
      intervalMs: 10_000,
    });

    expect(writeBinaryCount()).toBe(0);
    await indexer.start(); // runs the first cycle
    // One batched flush per cycle: one bin write per DIRTY SEGMENT the
    // three paths hash into — never one per file.
    const expectedSegments = new Set(
      ["a.md", "b.md", "c.md"].map(segmentOfPath),
    ).size;
    expect(writeBinaryCount()).toBe(expectedSegments);

    await indexer.stop();
  });

  test("rebuildAll forces a full re-process even if mtimes haven't changed", async () => {
    const localStore = await makeStore();
    const { vault } = makeMtimeVault({
      "a.md": { content: "alpha", mtime: 100 },
    });
    const { embedder, embeds } = fakeEmbeddingProvider();
    const indexer = createLowPowerIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store: localStore,
      intervalMs: 10_000,
    });
    await indexer.start();
    expect(embeds()).toEqual(["alpha"]);

    await indexer.rebuildAll();
    // Content unchanged → contentHash matches → reused vector,
    // no new embed call. The processOnePath helper still runs but
    // chunk-delta keeps embed work to zero.
    expect(embeds()).toEqual(["alpha"]);

    await indexer.stop();
  });

  test("stop clears the interval and waits for in-flight cycle", async () => {
    const localStore = await makeStore();
    const { vault } = makeMtimeVault({
      "a.md": { content: "alpha", mtime: 100 },
    });
    const { embedder } = fakeEmbeddingProvider();
    const indexer = createLowPowerIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store: localStore,
      intervalMs: 10,
    });
    await indexer.start();
    await indexer.stop();
    // Wait long enough that another tick would have fired had stop()
    // not cleared the interval.
    const sizeAfterStop = localStore.size();
    await new Promise((r) => setTimeout(r, 40));
    expect(localStore.size()).toBe(sizeAfterStop);
  });
});

// RFC #238 — honour `Files & Links → Excluded files` in the indexer.
// The exclusion predicate (built from `MetadataCache.isUserIgnored` in
// production) must apply in BOTH the full rebuild path AND the live
// event listener, otherwise a newly edited file in an excluded folder
// re-enters the index on the next vault event.
describe("indexer — isUserIgnored exclusion (#238)", () => {
  test("rebuild path: excluded files are not indexed", async () => {
    const store = await makeStore();
    const { vault } = makeVault({
      "keep.md": "alpha",
      "secret/a.md": "bravo",
      "secret/b.md": "charlie",
    });
    const { embedder } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      isExcluded: (p) => p.startsWith("secret/"),
      debounceMs: 30,
    });
    await indexer.start();
    await indexer.stop();

    // Only the non-excluded file's chunk is indexed (3 files → 1 chunk).
    expect(store.size()).toBe(1);
    expect(pathsOf(await collect(store))).toEqual(new Set(["keep.md"]));
  });

  test("live path: an edit to a file in an excluded folder does NOT re-enter the index", async () => {
    const store = await makeStore();
    const { vault, files, emit } = makeVault({ "keep.md": "alpha" });
    const { embedder } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      isExcluded: (p) => p.startsWith("secret/"),
      debounceMs: 30,
    });
    await indexer.start();
    expect(store.size()).toBe(1);

    // A file appears in an excluded folder and is then edited — the exact
    // follow-on vault event STE flagged. The live listener must drop it.
    files.set("secret/leak.md", "bravo");
    emit("create", "secret/leak.md");
    emit("modify", "secret/leak.md");
    await indexer.flush();

    expect(store.size()).toBe(1);
    expect(pathsOf(await collect(store))).toEqual(new Set(["keep.md"]));
    // No debounce timer was ever armed for the excluded path.
    expect(indexer.pending()).toBe(0);

    await indexer.stop();
  });

  test("low-power path: excluded file skipped, and excluding an already-indexed file does not destructively purge it", async () => {
    const store = await makeStore();
    const { vault } = makeMtimeVault({
      "keep.md": { content: "alpha", mtime: 100 },
      "later.md": { content: "bravo", mtime: 100 },
    });
    const { embedder } = fakeEmbeddingProvider();
    const excluded = new Set<string>();
    const indexer = createLowPowerIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      isExcluded: (p) => excluded.has(p),
      intervalMs: 1_000_000, // never auto-ticks; we drive cycles via flush()
    });
    await indexer.start();
    expect(pathsOf(await collect(store))).toEqual(
      new Set(["keep.md", "later.md"]),
    );

    // Exclude an already-indexed file, then run another scan cycle. D3:
    // its stale chunks stay in place (hidden at query time, physical
    // cleanup only via manual Rebuild) — the vanished-file cleanup must
    // NOT treat an excluded file as deleted.
    excluded.add("later.md");
    await indexer.flush();
    expect(pathsOf(await collect(store))).toEqual(
      new Set(["keep.md", "later.md"]),
    );

    await indexer.stop();
  });
});

/**
 * Proxies every method to the wrapped store and counts delete/upsert
 * calls, so tests can assert that a no-op save never touches the
 * store (which would mark it dirty and trigger a full-store rewrite
 * at the next flush).
 */
function wrapStoreWithWriteSpy(store: Awaited<ReturnType<typeof makeStore>>): {
  store: typeof store;
  writes: () => { deletes: number; upserts: number };
} {
  let deletes = 0;
  let upserts = 0;
  const wrapped: typeof store = {
    init: () => store.init(),
    size: () => store.size(),
    scan: () => store.scan(),
    recordsFor: (path) => store.recordsFor(path),
    hasRecords: (path) => store.hasRecords(path),
    mtimeFor: (path) => store.mtimeFor(path),
    setMtime: (path, mtime) => store.setMtime(path, mtime),
    probe: () => store.probe(),
    markBuildIncomplete: () => store.markBuildIncomplete(),
    markBuildComplete: () => store.markBuildComplete(),
    isBuildComplete: () => store.isBuildComplete(),
    setUnreadablePaths: (paths) => store.setUnreadablePaths(paths),
    unreadablePaths: () => store.unreadablePaths(),
    purge: (isExcluded) => store.purge(isExcluded),
    upsert: (records) => {
      upserts++;
      return store.upsert(records);
    },
    delete: (path) => {
      deletes++;
      return store.delete(path);
    },
    close: () => store.close(),
    flush: () => store.flush(),
  };
  return { store: wrapped, writes: () => ({ deletes, upserts }) };
}

describe("live indexer — unchanged-file no-op skip", () => {
  test("modify event with identical content skips delete/upsert", async () => {
    const rawStore = await makeStore();
    const { vault, files, emit } = makeVault({
      "a.md": "alpha---CHUNK---beta",
    });
    const { embedder } = fakeEmbeddingProvider();
    const { store, writes } = wrapStoreWithWriteSpy(rawStore);
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 10,
    });
    await indexer.start();
    const afterBuild = writes();

    // Same content saved again: chunking is identical, so the path
    // must not be rewritten.
    files.set("a.md", "alpha---CHUNK---beta");
    emit("modify", "a.md");
    await new Promise((r) => setTimeout(r, 60));

    expect(writes()).toEqual(afterBuild);
    expect(rawStore.size()).toBe(2);

    await indexer.stop();
  });

  test("modify event with changed content still rewrites the path", async () => {
    const rawStore = await makeStore();
    const { vault, files, emit } = makeVault({
      "a.md": "alpha---CHUNK---beta",
    });
    const { embedder } = fakeEmbeddingProvider();
    const { store, writes } = wrapStoreWithWriteSpy(rawStore);
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 10,
    });
    await indexer.start();
    const afterBuild = writes();

    files.set("a.md", "alpha---CHUNK---gamma");
    emit("modify", "a.md");
    await new Promise((r) => setTimeout(r, 60));

    const afterModify = writes();
    expect(afterModify.deletes).toBe(afterBuild.deletes + 1);
    expect(afterModify.upserts).toBe(afterBuild.upserts + 1);
    expect(rawStore.size()).toBe(2);

    await indexer.stop();
  });
});

describe("live indexer — batched embed calls", () => {
  test("a modified file embeds only its changed chunks, in one call", async () => {
    const rawStore = await makeStore();
    const { vault, files, emit } = makeVault({
      "a.md": "one---CHUNK---two---CHUNK---three",
    });
    const { embedder, embedCalls } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store: rawStore,
      debounceMs: 10,
    });
    await indexer.start();
    // Full build: one batched call with all three chunks (overlap
    // wrapper prepends the previous chunk's text).
    expect(embedCalls()).toEqual([["one", "one\ntwo", "two\nthree"]]);

    // Change two chunks, keep the first.
    files.set("a.md", "one---CHUNK---TWO---CHUNK---THREE");
    emit("modify", "a.md");
    await new Promise((r) => setTimeout(r, 60));

    const calls = embedCalls();
    expect(calls).toHaveLength(2);
    // Reused "one" not re-embedded; the two changed chunks ride in
    // one batched call.
    expect(calls[1]).toEqual(["one\nTWO", "TWO\nTHREE"]);
    expect(rawStore.size()).toBe(3);

    await indexer.stop();
  });

  test("duplicate chunks within a file embed once and share the vector", async () => {
    const rawStore = await makeStore();
    // After the overlap wrapper, chunks 2 and 3 are both "same\nsame".
    const { vault } = makeVault({
      "a.md": "same---CHUNK---same---CHUNK---same",
    });
    const { embedder, embedCalls } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store: rawStore,
      debounceMs: 10,
    });
    await indexer.start();
    // contentHash covers the enriched (overlap-prefixed) text: chunk 1
    // embeds as "same", chunks 2 and 3 both embed as "same\nsame" and
    // share one hash → exactly two embeds in one batched call, with
    // chunks 2 and 3 sharing a vector. Chunk 1 must NOT share it — its
    // embedded text differs.
    expect(embedCalls()).toEqual([["same", "same\nsame"]]);
    const records = Array.from(rawStore.recordsFor("a.md"));
    expect(records).toHaveLength(3);
    const vecs = records.map((r) => r.vector);
    expect(vecs[2]).toBe(vecs[1] as Float32Array);
    expect(vecs[1]).not.toBe(vecs[0] as Float32Array);
    await indexer.stop();
  });
});

describe("indexer — persisted mtime skip", () => {
  const BIN = "/p/embeddings.bin";
  const IDX = "/p/embeddings.index.json";

  function sharedStorePair() {
    const adapter = memAdapter();
    const make = () =>
      createEmbeddingStore({
        adapter,
        binPath: BIN,
        indexPath: IDX,
        vectorDim: DIM,
      });
    return { adapter, make };
  }

  function mtimeVaultWithReadSpy(
    initial: Record<string, { content: string; mtime: number }>,
  ) {
    const { vault, files } = makeMtimeVault(initial);
    let reads = 0;
    const spied: VaultLike = {
      ...vault,
      read: async (path) => {
        reads++;
        return vault.read(path);
      },
    };
    return { vault: spied, files, reads: () => reads };
  }

  test("session start skips files whose persisted mtime matches", async () => {
    const { make } = sharedStorePair();
    const vaultData = {
      "a.md": { content: "alpha", mtime: 100 },
      "b.md": { content: "beta", mtime: 200 },
    };

    // Session 1: full build persists records + mtimes.
    const store1 = make();
    await store1.init();
    const v1 = mtimeVaultWithReadSpy(vaultData);
    const { embedder: e1 } = fakeEmbeddingProvider();
    const idx1 = createLiveIndexer({
      vault: v1.vault,
      chunker: fakeChunker,
      embedder: e1,
      store: store1,
      debounceMs: 10,
    });
    await idx1.start();
    await idx1.stop();

    // Session 2: fresh store instance over the same adapter, same vault.
    const store2 = make();
    await store2.init();
    const v2 = mtimeVaultWithReadSpy(vaultData);
    const { embedder: e2, embedCalls } = fakeEmbeddingProvider();
    const idx2 = createLiveIndexer({
      vault: v2.vault,
      chunker: fakeChunker,
      embedder: e2,
      store: store2,
      debounceMs: 10,
    });
    await idx2.start();
    expect(v2.reads()).toBe(0); // not even read, let alone re-embedded
    expect(embedCalls()).toEqual([]);
    expect(store2.size()).toBe(2);
    await idx2.stop();
  });

  test("explicit rebuildAll() re-processes despite matching mtimes", async () => {
    const { make } = sharedStorePair();
    const vaultData = { "a.md": { content: "alpha", mtime: 100 } };

    const store1 = make();
    await store1.init();
    const v1 = mtimeVaultWithReadSpy(vaultData);
    const { embedder: e1 } = fakeEmbeddingProvider();
    const idx1 = createLiveIndexer({
      vault: v1.vault,
      chunker: fakeChunker,
      embedder: e1,
      store: store1,
      debounceMs: 10,
    });
    await idx1.start();
    await idx1.stop();

    const store2 = make();
    await store2.init();
    const v2 = mtimeVaultWithReadSpy(vaultData);
    const { embedder: e2 } = fakeEmbeddingProvider();
    const idx2 = createLiveIndexer({
      vault: v2.vault,
      chunker: fakeChunker,
      embedder: e2,
      store: store2,
      debounceMs: 10,
    });
    await idx2.rebuildAll(); // manual button: default force
    expect(v2.reads()).toBe(1); // read again (embed still skipped via hash)
  });

  test("matching mtime without records is processed (crash-heal guard)", async () => {
    const { make } = sharedStorePair();
    const store = make();
    await store.init();
    // Sidecar claims current, but no records exist for the path.
    store.setMtime("a.md", 100);
    const v = mtimeVaultWithReadSpy({
      "a.md": { content: "alpha", mtime: 100 },
    });
    const { embedder, embedCalls } = fakeEmbeddingProvider();
    const idx = createLiveIndexer({
      vault: v.vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 10,
    });
    await idx.start();
    expect(v.reads()).toBe(1);
    expect(embedCalls()).toEqual([["alpha"]]);
    expect(store.size()).toBe(1);
    await idx.stop();
  });

  test("transient read failure does not record an mtime", async () => {
    const { make } = sharedStorePair();
    const store = make();
    await store.init();
    const { vault } = makeMtimeVault({
      "a.md": { content: "alpha", mtime: 100 },
    });
    const failing: VaultLike = {
      ...vault,
      read: async () => {
        throw new Error("EBUSY");
      },
      getFileMtime: () => 100,
    };
    const { embedder } = fakeEmbeddingProvider();
    const idx = createLiveIndexer({
      vault: failing,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 10,
    });
    await idx.start();
    // Read failed while the path is still listed: vectors preserved,
    // and crucially no mtime recorded, or the retry would be skipped.
    expect(store.mtimeFor("a.md")).toBeUndefined();
    await idx.stop();
  });

  test("low-power: first cycle after restart skips unchanged files via persisted mtimes", async () => {
    const { make } = sharedStorePair();
    const vaultData = { "a.md": { content: "alpha", mtime: 100 } };

    const store1 = make();
    await store1.init();
    const v1 = mtimeVaultWithReadSpy(vaultData);
    const { embedder: e1 } = fakeEmbeddingProvider();
    const lp1 = createLowPowerIndexer({
      vault: v1.vault,
      chunker: fakeChunker,
      embedder: e1,
      store: store1,
      intervalMs: 60_000,
    });
    await lp1.start();
    await lp1.stop();
    await store1.flush();

    // "Restart": fresh indexer + fresh store instance, same adapter.
    const store2 = make();
    await store2.init();
    const v2 = mtimeVaultWithReadSpy(vaultData);
    const { embedder: e2 } = fakeEmbeddingProvider();
    const lp2 = createLowPowerIndexer({
      vault: v2.vault,
      chunker: fakeChunker,
      embedder: e2,
      store: store2,
      intervalMs: 60_000,
    });
    await lp2.start();
    expect(v2.reads()).toBe(0); // skipped via sidecar, not even re-read
    await lp2.stop();

    // The manual rebuild still forces a full pass.
    await lp2.rebuildAll();
    expect(v2.reads()).toBe(1);
  });
});

describe("indexer — lazy store init", () => {
  const BIN = "/p/embeddings.bin";
  const IDX = "/p/embeddings.index.json";

  function lazyStorePair() {
    const adapter = memAdapter();
    const make = () =>
      createEmbeddingStore({
        adapter,
        binPath: BIN,
        indexPath: IDX,
        vectorDim: DIM,
      });
    return { make };
  }

  test("start() on an UN-initialized store does not re-embed unchanged files", async () => {
    const { make } = lazyStorePair();
    const vaultData = { "a.md": { content: "alpha", mtime: 100 } };

    // Session 1.
    const store1 = make();
    await store1.init();
    const { vault: v1 } = makeMtimeVault(vaultData);
    const { embedder: e1 } = fakeEmbeddingProvider();
    const idx1 = createLiveIndexer({
      vault: v1,
      chunker: fakeChunker,
      embedder: e1,
      store: store1,
      debounceMs: 10,
    });
    await idx1.start();
    await idx1.stop();

    // Session 2: NO explicit store.init() — the indexer must init it
    // before reading recordsFor, or it would silently re-embed the
    // whole vault against an empty in-memory view.
    const store2 = make();
    const { vault: v2 } = makeMtimeVault(vaultData);
    const { embedder: e2, embedCalls } = fakeEmbeddingProvider();
    const idx2 = createLiveIndexer({
      vault: v2,
      chunker: fakeChunker,
      embedder: e2,
      store: store2,
      debounceMs: 10,
    });
    await idx2.start();
    expect(embedCalls()).toEqual([]);
    expect(store2.size()).toBe(1);
    await idx2.stop();
  });

  test("start({initialRebuild:false}) + modify event reuses hashes from the lazily-loaded store", async () => {
    const { make } = lazyStorePair();

    const store1 = make();
    await store1.init();
    const { vault: v1 } = makeVault({ "a.md": "keep---CHUNK---old" });
    const { embedder: e1 } = fakeEmbeddingProvider();
    const idx1 = createLiveIndexer({
      vault: v1,
      chunker: fakeChunker,
      embedder: e1,
      store: store1,
      debounceMs: 10,
    });
    await idx1.start();
    await idx1.stop();

    // DLC auto-subscribe pattern: un-inited store, no initial rebuild.
    const store2 = make();
    const {
      vault: v2,
      files,
      emit,
    } = makeVault({
      "a.md": "keep---CHUNK---old",
    });
    const { embedder: e2, embedCalls } = fakeEmbeddingProvider();
    const idx2 = createLiveIndexer({
      vault: v2,
      chunker: fakeChunker,
      embedder: e2,
      store: store2,
      debounceMs: 10,
    });
    await idx2.start({ initialRebuild: false });

    files.set("a.md", "keep---CHUNK---NEW");
    emit("modify", "a.md");
    await new Promise((r) => setTimeout(r, 60));

    // Only the changed chunk embeds; "keep" reuses the persisted hash.
    expect(embedCalls()).toEqual([["keep\nNEW"]]);
    expect(store2.size()).toBe(2);
    await idx2.stop();
  });
});

describe("indexer — stop during start", () => {
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

  /** A promise and the function that settles it, for barrier control. */
  function barrier() {
    let release!: () => void;
    const reached = new Promise<void>((resolve) => (release = resolve));
    return { reached, release };
  }

  test("stop() waits for a start still on store init, which then does nothing", async () => {
    const store = await makeStore();
    const realInit = store.init.bind(store);
    const entered = barrier();
    const gate = barrier();
    store.init = async () => {
      entered.release();
      await gate.reached;
      await realInit();
    };
    const { vault, emit } = makeVault({ "a.md": "alpha" });
    const { embedder, embedCalls } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 10,
    });

    const started = indexer.start();
    await entered.reached;
    let stopDone = false;
    const stopped = indexer.stop().then(() => {
      stopDone = true;
    });
    await turn();
    expect(stopDone).toBe(false);

    gate.release();
    await started;
    await stopped;

    emit("create", "a.md");
    expect(indexer.pending()).toBe(0);
    expect(embedCalls()).toEqual([]);
    expect(store.size()).toBe(0);
  });

  test("stop() during the first rebuild keeps later files out of the store", async () => {
    const store = await makeStore();
    const { vault } = makeVault({ "a.md": "alpha", "b.md": "bravo" });
    const base = fakeEmbeddingProvider();
    const entered = barrier();
    const gate = barrier();
    const embedder: EmbeddingProvider = {
      ...base.embedder,
      embed: async (texts, role) => {
        entered.release();
        await gate.reached;
        return base.embedder.embed(texts, role);
      },
    };
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 10,
    });

    const started = indexer.start();
    await entered.reached;
    const stopped = indexer.stop();
    gate.release();
    await started;
    await stopped;

    expect(base.embeds()).toEqual(["alpha"]);
  });

  test("low-power stop() during the first cycle installs no interval", async () => {
    const store = await makeStore();
    const { vault } = makeMtimeVault({
      "a.md": { content: "alpha", mtime: 1 },
    });
    const base = fakeEmbeddingProvider();
    const entered = barrier();
    const gate = barrier();
    const embedder: EmbeddingProvider = {
      ...base.embedder,
      embed: async (texts, role) => {
        entered.release();
        await gate.reached;
        return base.embedder.embed(texts, role);
      },
    };
    const indexer = createLowPowerIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      intervalMs: 10_000,
    });
    const realSetInterval = globalThis.setInterval;
    const installed: unknown[] = [];
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const handle = realSetInterval(...args);
      installed.push(handle);
      return handle;
    }) as typeof setInterval;
    try {
      const started = indexer.start();
      await entered.reached;
      const stopped = indexer.stop();
      gate.release();
      await started;
      await stopped;
      expect(installed).toEqual([]);
    } finally {
      globalThis.setInterval = realSetInterval;
      for (const h of installed) {
        globalThis.clearInterval(h as ReturnType<typeof setInterval>);
      }
    }
  });
});

describe("indexer — stop during a manual rebuild", () => {
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

  function barrier() {
    let release!: () => void;
    const reached = new Promise<void>((resolve) => (release = resolve));
    return { reached, release };
  }

  test("stop() waits for a rebuild that is pruning, and no store write follows it", async () => {
    const store = await makeStore();
    const { vault, files } = makeVault({ "a.md": "alpha", "gone.md": "bravo" });
    const { embedder } = fakeEmbeddingProvider();
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder,
      store,
      debounceMs: 10,
    });
    await indexer.start();
    expect(pathsOf(await collect(store))).toEqual(new Set(["a.md", "gone.md"]));

    // A file deleted since: the next rebuild prunes it, and the prune parks.
    files.delete("gone.md");
    const realPurge = store.purge.bind(store);
    const entered = barrier();
    const gate = barrier();
    store.purge = async (isExcluded) => {
      entered.release();
      await gate.reached;
      return realPurge(isExcluded);
    };
    // Every write path of the store, counted once stop() has returned.
    let stopped = false;
    let lateWrites = 0;
    for (const name of ["upsert", "delete", "flush", "setMtime"] as const) {
      const real = (store[name] as (...a: never[]) => unknown).bind(store);
      (store as unknown as Record<string, unknown>)[name] = (
        ...args: never[]
      ) => {
        if (stopped) lateWrites += 1;
        return real(...args);
      };
    }

    const rebuilt = indexer.rebuildAll();
    await entered.reached;
    let stopDone = false;
    const stopping = indexer.stop().then(() => {
      stopDone = true;
      stopped = true;
    });
    for (let i = 0; i < 3; i++) await turn();
    expect(stopDone).toBe(false);

    gate.release();
    await rebuilt;
    await stopping;
    for (let i = 0; i < 3; i++) await turn();
    expect(lateWrites).toBe(0);
    // The prune itself finished before stop() returned.
    expect(pathsOf(await collect(store))).toEqual(new Set(["a.md"]));
  });
});

describe("indexer — concurrent files (ADR-0036)", () => {
  /**
   * A provider whose document calls stay open until released, and which
   * reports `limit` calls at a time once the first one has ended: a pool
   * that only exists after the model is loaded.
   */
  function pooledProvider(limit: number) {
    const { embedder } = fakeEmbeddingProvider();
    let open = 0;
    let peak = 0;
    let loaded = false;
    const waiting: (() => void)[] = [];
    const started: string[] = [];
    const provider: EmbeddingProvider = {
      ...embedder,
      documentConcurrency: () => (loaded ? limit : 1),
      embed: async (texts, role) => {
        open++;
        peak = Math.max(peak, open);
        started.push(texts[0] ?? "");
        await new Promise<void>((resolve) => waiting.push(resolve));
        open--;
        loaded = true;
        if (texts.includes("boom")) throw new Error("crash");
        return embedder.embed(texts, role);
      },
    };
    return {
      provider,
      started,
      peak: () => peak,
      open: () => open,
      releaseOne: async () => {
        waiting.shift()?.();
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      releaseAll: async () => {
        for (let i = 0; i < 200 && (waiting.length > 0 || open > 0); i++) {
          while (waiting.length > 0) waiting.shift()?.();
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      },
    };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const vaultOf = (n: number, extra: Record<string, string> = {}) =>
    makeVault({
      ...Object.fromEntries(
        Array.from({ length: n }, (_, i) => [`f${i}.md`, `text ${i}`]),
      ),
      ...extra,
    });

  test("one file first, then as many at once as the provider reports", async () => {
    const store = await makeStore();
    const { vault } = vaultOf(7);
    const p = pooledProvider(3);
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder: p.provider,
      store,
      flushDebounceMs: 60_000,
    });
    const rebuild = indexer.rebuildAll();
    await settle();
    expect(p.open()).toBe(1);
    await p.releaseOne();
    expect(p.open()).toBe(3);
    await p.releaseAll();
    await rebuild;
    expect(p.peak()).toBe(3);
    expect(pathsOf(await collect(store)).size).toBe(7);
    await indexer.stop();
  });

  test("a provider without the hint is fed one file at a time", async () => {
    const store = await makeStore();
    const { vault } = vaultOf(4);
    const p = pooledProvider(3);
    const { documentConcurrency: _unused, ...serial } = p.provider;
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder: serial,
      store,
      flushDebounceMs: 60_000,
    });
    const rebuild = indexer.rebuildAll();
    await settle();
    await p.releaseAll();
    await rebuild;
    expect(p.peak()).toBe(1);
    await indexer.stop();
  });

  test("a checkpoint waits for the files in flight and starts none meanwhile", async () => {
    const store = await makeStore();
    const { vault } = vaultOf(8);
    const p = pooledProvider(3);
    const inFlightAtFlush: number[] = [];
    const sizeAtFlush: number[] = [];
    const realFlush = store.flush.bind(store);
    store.flush = async () => {
      inFlightAtFlush.push(p.open());
      sizeAtFlush.push(store.size());
      await realFlush();
    };
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder: p.provider,
      store,
      flushDebounceMs: 60_000,
      checkpointIntervalMs: 0,
    });
    const rebuild = indexer.rebuildAll();
    await settle();
    await p.releaseAll();
    await rebuild;
    await indexer.stop();
    expect(inFlightAtFlush.length).toBeGreaterThan(1);
    expect(inFlightAtFlush.every((n) => n === 0)).toBe(true);
    // Every flush saw whole files only: one record per file here.
    expect(sizeAtFlush.at(-1)).toBe(8);
    expect(pathsOf(await collect(store)).size).toBe(8);
  });

  test("an interrupted concurrent rebuild resumes from what was checkpointed", async () => {
    const adapter = memAdapter();
    const mk = async () => {
      const s = createEmbeddingStore({
        adapter,
        binPath: "/p/embeddings.bin",
        indexPath: "/p/embeddings.index.json",
        vectorDim: DIM,
      });
      await s.init();
      return s;
    };
    const files: Record<string, { content: string; mtime: number }> = {};
    for (let i = 0; i < 6; i++) {
      files[`f${i}.md`] = { content: `text ${i}`, mtime: 100 };
    }
    files["z.md"] = { content: "boom", mtime: 100 };
    const { vault } = makeMtimeVault(files);

    const first = await mk();
    const p = pooledProvider(3);
    const crashed = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder: p.provider,
      store: first,
      flushDebounceMs: 60_000,
      checkpointIntervalMs: 0,
    });
    const failing = crashed.rebuildAll().catch((err: unknown) => err);
    await settle();
    await p.releaseAll();
    expect(await failing).toBeInstanceOf(Error);

    // Simulated restart: a new store over the same files, nothing flushed
    // since the last checkpoint.
    const second = await mk();
    const persisted = pathsOf(await collect(second));
    expect(persisted.size).toBeGreaterThan(0);
    expect(persisted.has("z.md")).toBe(false);
    for (const path of persisted) {
      expect(second.mtimeFor(path)).toBe(100);
    }

    const { embedder, embeds } = fakeEmbeddingProvider();
    const resumed = createLiveIndexer({
      vault: {
        ...vault,
        read: async (path) => (path === "z.md" ? "fixed" : vault.read(path)),
      },
      chunker: fakeChunker,
      embedder,
      store: second,
      flushDebounceMs: 60_000,
    });
    await resumed.start();
    await resumed.stop();
    // Only the files that never reached a checkpoint are embedded again.
    expect(embeds().length).toBe(7 - persisted.size);
    expect(pathsOf(await collect(second)).size).toBe(7);
  });

  test("the first failure stops new files and is thrown once those in flight end", async () => {
    const store = await makeStore();
    const { vault } = vaultOf(1, {
      "g1.md": "boom",
      "g2.md": "late a",
      "g3.md": "late b",
      "g4.md": "late c",
      "g5.md": "late d",
    });
    const p = pooledProvider(2);
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder: p.provider,
      store,
      flushDebounceMs: 60_000,
    });
    const failing = indexer.rebuildAll().catch((err: unknown) => err);
    await settle();
    await p.releaseAll();
    const err = await failing;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("crash");
    expect(p.started.length).toBeLessThan(6);
    expect(p.open()).toBe(0);
    await indexer.stop();
  });

  test("stop() during a concurrent rebuild waits for the files in flight", async () => {
    const store = await makeStore();
    const { vault } = vaultOf(9);
    const p = pooledProvider(3);
    const indexer = createLiveIndexer({
      vault,
      chunker: fakeChunker,
      embedder: p.provider,
      store,
      flushDebounceMs: 60_000,
    });
    const rebuild = indexer.rebuildAll().catch(() => undefined);
    await settle();
    await p.releaseOne();
    expect(p.open()).toBe(3);
    const startedAtStop = p.started.length;
    let stopped = false;
    const stopping = indexer.stop().then(() => {
      stopped = true;
    });
    await settle();
    expect(stopped).toBe(false);
    await p.releaseAll();
    await stopping;
    await rebuild;
    expect(p.started.length).toBe(startedAtStop);
    expect(p.open()).toBe(0);
  });

  test("the low-power cycle stays at one file at a time, and prunes as before", async () => {
    const store = await makeStore();
    const files: Record<string, { content: string; mtime: number }> = {};
    for (let i = 0; i < 6; i++) {
      files[`f${i}.md`] = { content: `text ${i}`, mtime: 100 };
    }
    const { vault, files: live } = makeMtimeVault(files);
    const p = pooledProvider(3);
    const make = () =>
      createLowPowerIndexer({
        vault,
        chunker: fakeChunker,
        embedder: p.provider,
        store,
        intervalMs: 1_000_000,
      });
    const first = make();
    const starting = first.start();
    await settle();
    await p.releaseAll();
    await starting;
    await first.stop();
    expect(p.peak()).toBe(1);
    expect(pathsOf(await collect(store)).size).toBe(6);

    live.delete("f0.md");
    const second = make();
    const again = second.start();
    await settle();
    await p.releaseAll();
    await again;
    await second.stop();
    // Nothing changed: no file embedded again, the vanished one pruned.
    expect(p.started.length).toBe(6);
    expect(pathsOf(await collect(store)).has("f0.md")).toBe(false);
  });
});
