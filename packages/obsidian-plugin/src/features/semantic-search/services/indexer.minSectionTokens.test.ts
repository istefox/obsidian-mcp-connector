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
) =>
  createLiveIndexer({
    vault: vaultOf(files),
    chunker: storeChunker(store),
    embedder: createNativeEmbeddingProvider(emb),
    store,
    debounceMs: 10,
  });

describe("indexer: minSectionTokens (r2.1)", () => {
  test("a note edited below the threshold loses its records instead of keeping stale ones", async () => {
    const files: Record<string, string> = {
      "short.md": `# Short\n\n${words(30)}`,
    };
    const store = await makeStore(() => 20);
    const indexer = indexerOn(store, files);
    await indexer.start();
    expect(store.hasRecords("short.md")).toBe(true);
    files["short.md"] = `# Short\n\n${words(5)}`;
    await indexer.rebuildAll();
    expect(store.hasRecords("short.md")).toBe(false);
    await indexer.stop();
  });

  test("a later session start leaves an existing index on its own threshold", async () => {
    let want = 20;
    const store = await makeStore(() => want);
    const first = indexerOn(store);
    await first.start();
    await first.stop();
    want = 5;
    const second = indexerOn(store);
    await second.start();
    expect(filesWithRecords(store)).toEqual(["long.md"]);
    await second.stop();
  });
});
