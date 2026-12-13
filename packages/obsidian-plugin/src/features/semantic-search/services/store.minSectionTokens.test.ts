import { describe, expect, test } from "bun:test";
import {
  createEmbeddingStore,
  type EmbeddingRecord,
  type VaultAdapter,
} from "./store";
import { createEmbeddingStoreRegistry } from "./storeRegistry";

function memAdapter() {
  const files = new Map<string, string>();
  const bins = new Map<string, ArrayBuffer>();
  const adapter: VaultAdapter = {
    async exists(p) {
      return files.has(p) || bins.has(p);
    },
    async read(p) {
      const v = files.get(p);
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v;
    },
    async write(p, d) {
      files.set(p, d);
    },
    async readBinary(p) {
      const v = bins.get(p);
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v.slice(0);
    },
    async writeBinary(p, d) {
      bins.set(p, d.slice(0));
    },
    async remove(p) {
      files.delete(p);
      bins.delete(p);
    },
    async mkdir() {},
  };
  return { adapter, files, bins };
}

const rec = (id: string, filePath: string): EmbeddingRecord => ({
  chunkId: id,
  filePath,
  heading: null,
  contentHash: "h",
  offset: 0,
  vector: new Float32Array([1, 0, 0, 0]),
});

const mk = (
  adapter: VaultAdapter,
  minSectionTokens?: number | (() => number),
) =>
  createEmbeddingStore({
    adapter,
    binPath: "/s/embeddings.bin",
    indexPath: "/s/embeddings.index.json",
    vectorDim: 4,
    minSectionTokens,
  });

const writtenJson = (m: ReturnType<typeof memAdapter>) =>
  [...m.files.entries()]
    .filter(([p]) => p.endsWith(".json"))
    .sort(([a], [b]) => a.localeCompare(b));
const allText = (m: ReturnType<typeof memAdapter>): string =>
  writtenJson(m)
    .map(([, t]) => t)
    .join("\n");

describe("store — minSectionTokens tag (r2.1)", () => {
  test("default 20 writes no new key: on-disk bytes identical to an untagged store", async () => {
    const plain = memAdapter();
    const tagged = memAdapter();
    for (const [m, s] of [
      [plain, mk(plain.adapter)],
      [tagged, mk(tagged.adapter, 20)],
    ] as const) {
      await s.init();
      await s.upsert([rec("a#0", "a.md")]);
      await s.flush();
      void m;
    }
    expect(writtenJson(tagged)).toEqual(writtenJson(plain));
    expect(allText(plain)).not.toContain("minSection");
  });

  test("a non-default threshold is recorded and survives a reload", async () => {
    const m = memAdapter();
    const a = mk(m.adapter, 5);
    await a.init();
    await a.upsert([rec("a#0", "a.md")]);
    await a.flush();
    expect(allText(m)).toContain('"minSection":5');

    // Reload with a DIFFERENT desired value: the records say 5, so 5 wins.
    const b = mk(m.adapter, 40);
    await b.init();
    expect(b.minSectionTokens?.()).toBe(5);
    expect((await mk(m.adapter, 40).probe())?.minSectionTokens).toBe(5);
  });

  test("an index written before the field existed reads as 20", async () => {
    const m = memAdapter();
    const a = mk(m.adapter);
    await a.init();
    await a.upsert([rec("a#0", "a.md")]);
    await a.flush();
    const b = mk(m.adapter, 50);
    await b.init();
    // Has records, no tag: it was built with 20, whatever is desired now.
    expect(b.minSectionTokens?.()).toBe(20);
    expect((await mk(m.adapter, 50).probe())?.minSectionTokens).toBeUndefined();
  });

  test("an empty store keeps the threshold it started with: the setting never moves it by itself", async () => {
    let want = 20;
    const m = memAdapter();
    const s = mk(m.adapter, () => want);
    await s.init();
    expect(s.minSectionTokens?.()).toBe(20);
    const epoch = s.chunkEpoch?.();
    want = 7;
    // Chunker read and tag write must stay one value for the whole operation.
    expect(s.minSectionTokens?.()).toBe(20);
    await s.upsert([rec("a#0", "a.md")]);
    await s.flush();
    expect(s.minSectionTokens?.()).toBe(20);
    expect(s.chunkEpoch?.()).toBe(epoch);
    expect(allText(m)).not.toContain("minSection");
  });

  test("resetMinSectionTokens empties the store, retags, and persists at once", async () => {
    const m = memAdapter();
    const s = mk(m.adapter);
    await s.init();
    await s.upsert([rec("a#0", "a.md"), rec("b#0", "b.md")]);
    await s.flush();

    await s.resetMinSectionTokens?.(8);
    expect(s.size()).toBe(0);
    expect(s.minSectionTokens?.()).toBe(8);

    const reread = mk(m.adapter);
    await reread.init();
    expect(reread.size()).toBe(0);

    // Records added after the reset carry the new tag.
    await s.upsert([rec("c#0", "c.md")]);
    await s.flush();
    const again = mk(m.adapter);
    await again.init();
    expect(again.size()).toBe(1);
    expect(again.minSectionTokens?.()).toBe(8);
  });

  test("resetting back to 20 drops the key from disk again", async () => {
    const m = memAdapter();
    const s = mk(m.adapter, 5);
    await s.init();
    await s.upsert([rec("a#0", "a.md")]);
    await s.flush();
    await s.resetMinSectionTokens?.(20);
    await s.upsert([rec("a#0", "a.md")]);
    await s.flush();
    expect(allText(m)).not.toContain("minSection");
  });
});

describe("storeRegistry — minSectionTokens getter (r2.1)", () => {
  test("a store takes the value live at its creation", async () => {
    let want = 12;
    const m = memAdapter();
    const registry = createEmbeddingStoreRegistry(
      m.adapter,
      "/embeddings",
      () => want,
    );
    const store = registry.storeFor("native-minilm-l6-v2", 4);
    await store.init();
    expect(store.minSectionTokens?.()).toBe(12);
    want = 30;
    expect(store.minSectionTokens?.()).toBe(12);
  });

  test("no getter means 20", async () => {
    const m = memAdapter();
    const registry = createEmbeddingStoreRegistry(m.adapter, "/embeddings");
    const store = registry.storeFor("native-minilm-l6-v2", 4);
    await store.init();
    expect(store.minSectionTokens?.()).toBe(20);
  });
});
