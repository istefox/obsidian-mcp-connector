import { describe, expect, test } from "bun:test";
import { makeChunkerForProvider } from "./chunker";
import {
  createEmbeddingStore,
  type EmbeddingStore,
  type VaultAdapter,
} from "./store";
import { createLiveIndexer, type VaultLike } from "./indexer";
import type { Embedder } from "./embedder";
import { createNativeEmbeddingProvider } from "./nativeEmbeddingProvider";
import type { EmbeddingProvider } from "../types";

function memAdapter(): VaultAdapter {
  const f = new Map<string, string>();
  const b = new Map<string, ArrayBuffer>();
  return {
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
    writeBinary: async (p, d) => void b.set(p, d.slice(0)),
    remove: async (p) => {
      f.delete(p);
      b.delete(p);
    },
    mkdir: async () => {},
  };
}

const embedder: Embedder = {
  embed: async () => new Float32Array([1, 0, 0, 0]),
  embedBatch: async (t) => t.map(() => new Float32Array([1, 0, 0, 0])),
  unload: async () => undefined,
  isLoaded: () => true,
};

const words = (n: number): string =>
  Array.from({ length: n }, (_, i) => `w${i}`).join(" ");

/** One short note (10 words), one long one (60). */
const NOTES: Record<string, string> = {
  "short.md": `# Short\n\n${words(10)}`,
  "long.md": `# Long\n\n${words(60)}`,
};

/** A vault whose events can be fired by hand, like Obsidian's. */
const eventVault = (files: Record<string, string>) => {
  const handlers = new Map<string, Array<(p: string) => void>>();
  const vault: VaultLike = {
    ...vaultOf(files),
    on: (event, handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler as (p: string) => void);
      handlers.set(event, list);
      return () => {};
    },
  };
  const emit = (event: string, path: string) =>
    (handlers.get(event) ?? []).forEach((h) => h(path));
  return { vault, emit };
};

const vaultOf = (files: Record<string, string>): VaultLike => ({
  getMarkdownFiles: () => Object.keys(files).map((path) => ({ path })),
  read: async (p) => {
    const v = files[p];
    if (v === undefined) throw new Error(`ENOENT ${p}`);
    return v;
  },
  on: () => () => {},
});

const provider = {
  getMaxInputTokens: async () => 512,
} as unknown as EmbeddingProvider;

async function makeStore(want: () => number): Promise<EmbeddingStore> {
  const store = createEmbeddingStore({
    adapter: memAdapter(),
    binPath: "/p/e.bin",
    indexPath: "/p/e.index.json",
    vectorDim: 4,
    minSectionTokens: want,
  });
  await store.init();
  return store;
}

const filesWithRecords = (store: EmbeddingStore): string[] =>
  ["short.md", "long.md"].filter((p) => store.hasRecords(p));

const storeChunker = (store: EmbeddingStore) =>
  makeChunkerForProvider(provider, () => store.minSectionTokens?.() ?? 20);

const indexerOn = (
  store: EmbeddingStore,
  files: Record<string, string> = NOTES,
  emb: Embedder = embedder,
  vault: VaultLike = vaultOf(files),
) =>
  createLiveIndexer({
    vault,
    chunker: storeChunker(store),
    embedder: createNativeEmbeddingProvider(emb),
    store,
    debounceMs: 10,
  });

const gated = () => {
  let release!: () => void;
  let reached!: () => void;
  const open = new Promise<void>((r) => (release = r));
  const hit = new Promise<void>((r) => (reached = r));
  let first = true;
  const emb: Embedder = {
    ...embedder,
    embedBatch: async (t) => {
      if (first) {
        first = false;
        reached();
        await open;
      }
      return t.map(() => new Float32Array([1, 0, 0, 0]));
    },
  };
  return { emb, hit, release };
};

const TWO_SECTIONS: Record<string, string> = {
  "n.md": `# A\n\n${words(25)}\n\n## B\n\n${words(11)}`,
};

describe("concurrency: threshold read and tag written stay one value (r2.1)", () => {
  test("setting saved at 5 while the first embed waits: no record built at 20 gets tag 5", async () => {
    let want = 20;
    const store = await makeStore(() => want);
    const g = gated();
    const indexer = indexerOn(store, TWO_SECTIONS, g.emb);
    const started = indexer.start();
    await g.hit;
    want = 5; // the user saves 5 mid-embed
    g.release();
    await started;
    await indexer.flush();

    expect(store.minSectionTokens?.()).toBe(20);
    // Built at 20: the 11-word section B is not there, and the tag says 20.
    expect([...store.recordsFor("n.md")].map((r) => r.chunkId)).toEqual([
      "n.md#0",
    ]);
    await store.flush();
    await indexer.stop();
  });

  test("a rebuild after the save moves everything to 5 together with its tag", async () => {
    let want = 20;
    const store = await makeStore(() => want);
    const indexer = indexerOn(store, TWO_SECTIONS);
    await indexer.start();
    want = 5;
    await store.resetMinSectionTokens?.(want);
    await indexer.rebuildAll();
    expect(store.minSectionTokens?.()).toBe(5);
    expect(store.recordsFor("n.md")[Symbol.iterator]().next().done).toBe(false);
    expect([...store.recordsFor("n.md")]).toHaveLength(2);
    await indexer.stop();
  });
});

describe("concurrency: reset excludes results built before it (r2.1)", () => {
  test("a reset during an in-flight embed: the old result never lands", async () => {
    const store = await makeStore(() => 20);
    const g = gated();
    const indexer = indexerOn(store, TWO_SECTIONS, g.emb);
    const started = indexer.start();
    await g.hit;
    await store.resetMinSectionTokens?.(5);
    g.release();
    await started;
    await indexer.flush();
    expect(store.size()).toBe(0);
    expect(store.minSectionTokens?.()).toBe(5);
    await indexer.stop();
  });

  test("a real delete event for the file in flight at the reset leaves the new index alone", async () => {
    const files: Record<string, string> = { ...TWO_SECTIONS };
    const store = await makeStore(() => 20);
    const g = gated();
    const ev = eventVault(files);
    const indexer = indexerOn(store, files, g.emb, ev.vault);
    const started = indexer.start();
    await g.hit;
    await store.resetMinSectionTokens?.(5);
    // A new-epoch writer lands a record while the old one is parked.
    const fresh = indexerOn(store, { "m.md": `# M\n\n${words(11)}` });
    await fresh.rebuildAll();
    expect(store.hasRecords("m.md")).toBe(true);

    // The note is deleted in Obsidian while its old build is still parked.
    delete files["n.md"];
    const deletes: string[] = [];
    const realDelete = store.delete.bind(store);
    store.delete = async (path: string) => {
      deletes.push(path);
      return realDelete(path);
    };
    ev.emit("delete", "n.md");
    await new Promise((r) => setTimeout(r, 40)); // past the debounce
    g.release();
    await started;
    await indexer.flush();

    expect(deletes).toContain("n.md"); // the event really reached the store
    expect(store.hasRecords("n.md")).toBe(false);
    expect(store.hasRecords("m.md")).toBe(true);
    expect(store.minSectionTokens?.()).toBe(5);
    await fresh.stop();
    await indexer.stop();
  });

  test("the write is one atomic replaceFile: a reset cannot slip in between delete and upsert", async () => {
    const store = await makeStore(() => 20);
    const g = gated();
    // A reset fires from inside `delete`, i.e. between the epoch check and
    // the write of a non-atomic delete + upsert. replaceFile never awaits,
    // so with it the hook is never reached and the store stays consistent.
    const realDelete = store.delete.bind(store);
    store.delete = async (path: string) => {
      await store.resetMinSectionTokens?.(5);
      return realDelete(path);
    };
    const replaceCalls: number[] = [];
    const realReplace = store.replaceFile!.bind(store);
    store.replaceFile = (path, records, epoch, mtime) => {
      replaceCalls.push(epoch);
      return realReplace(path, records, epoch, mtime);
    };
    const indexer = indexerOn(store, TWO_SECTIONS, g.emb);
    const started = indexer.start();
    await g.hit;
    g.release();
    await started;
    await indexer.flush();

    expect(replaceCalls.length).toBeGreaterThan(0);
    const n = [...store.recordsFor("n.md")].length;
    // Built at 20 => 1 record (B dropped); built at 5 => 2. A 20-built
    // record under tag 5 (1 record, tag 5) is the corruption being guarded.
    expect(n === 0 || n === (store.minSectionTokens?.() === 5 ? 2 : 1)).toBe(
      true,
    );
    await indexer.stop();
  });

  test("a flush already running when the reset starts cannot write old segments over the empty ones", async () => {
    const adapter = memAdapter();
    const slow: VaultAdapter = {
      ...adapter,
      writeBinary: async (p, d) => {
        await new Promise((r) => setTimeout(r, 15));
        return adapter.writeBinary(p, d);
      },
    };
    const mk = (a: VaultAdapter) =>
      createEmbeddingStore({
        adapter: a,
        binPath: "/p/e.bin",
        indexPath: "/p/e.index.json",
        vectorDim: 4,
        minSectionTokens: 20,
      });
    const s = mk(slow);
    await s.init();
    await s.upsert([
      {
        chunkId: "a#0",
        filePath: "a.md",
        heading: null,
        contentHash: "h",
        offset: 0,
        vector: new Float32Array([1, 0, 0, 0]),
      },
    ]);
    const flushing = s.flush();
    await s.resetMinSectionTokens?.(5);
    await flushing;
    const again = mk(adapter);
    await again.init();
    expect(again.size()).toBe(0);
    expect((await again.probe())?.minSectionTokens).toBe(5);
  });
});
