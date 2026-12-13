import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { wireSemanticSearch } from "./productionWiring";
import { createEmbeddingGemmaProvider } from "./embeddingGemmaProvider";
import { createNativeEmbeddingProvider } from "./nativeEmbeddingProvider";
import { createMultilingualE5Provider } from "./multilingualE5Provider";
import type { EmbeddingStore, VaultAdapter } from "./store";
import {
  mockPlugin,
  resetMockVault,
  setMockFile,
  setMockFileStat,
} from "$/test-setup";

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

const turn = () => new Promise<void>((r) => setImmediate(r));
const until = async (done: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await turn();
};

/** An 11-word note: under the default 20, over 5. */
const ELEVEN = Array.from({ length: 11 }, (_, i) => `word${i}`).join(" ");

function host(semanticSearch: Record<string, unknown>) {
  resetMockVault();
  let data: Record<string, unknown> = { semanticSearch };
  const plugin = mockPlugin({
    loadData: async () => data,
    saveData: async (next: unknown) => {
      data = next as Record<string, unknown>;
    },
  });
  const app = plugin.app as unknown as { vault: Record<string, unknown> };
  app.vault.adapter = memAdapter();
  app.vault.configDir = ".obsidian";
  (plugin.manifest as { dir?: string }).dir = "/p";
  setMockFile("Notes/eleven.md", `# T\n\n${ELEVEN}`);
  setMockFileStat("Notes/eleven.md", { mtime: 1 });
  return plugin;
}

type Restore = () => void;
const restores: Restore[] = [];
afterEach(() => {
  for (const r of restores.splice(0)) r();
});

/** No model is loaded: embeds return a constant vector of the right size. */
function standIn(proto: object, dim: number) {
  const p = proto as {
    embed: (t: string[]) => Promise<Float32Array[]>;
    getMaxInputTokens: () => Promise<number>;
  };
  const embed = spyOn(p, "embed").mockImplementation(async (texts) =>
    texts.map(() => new Float32Array(dim).fill(1)),
  );
  const tokens = spyOn(p, "getMaxInputTokens").mockResolvedValue(512);
  restores.push(() => {
    embed.mockRestore();
    tokens.mockRestore();
  });
}

const failFactory = async () => {
  throw new Error("no model in tests");
};

const nativeStub = () =>
  createNativeEmbeddingProvider({
    embed: async () => new Float32Array(384),
    embedBatch: async () => [],
    unload: async () => undefined,
    isLoaded: () => true,
  });

type Entry = {
  name: string;
  settings: Record<string, unknown>;
  dim: number;
  proto: () => object;
  build: (
    state: NonNullable<Awaited<ReturnType<typeof wireSemanticSearch>>>,
  ) => Promise<EmbeddingStore>;
};

const dlc =
  (key: "embedding-gemma-300m" | "multilingual-e5-base") =>
  async (
    state: NonNullable<Awaited<ReturnType<typeof wireSemanticSearch>>>,
  ) => {
    state.startRebuildFor?.(key);
    await until(() => state.isRebuildingFor?.(key) === false);
    return state.registry!.storeFor(key, 768);
  };

const native = async (
  state: NonNullable<Awaited<ReturnType<typeof wireSemanticSearch>>>,
) => {
  await state.indexer!.start();
  return state.store!;
};

const ENTRIES: Entry[] = [
  {
    name: "Native, live",
    settings: { provider: "native", indexingMode: "live" },
    dim: 384,
    proto: () => Object.getPrototypeOf(nativeStub()),
    build: native,
  },
  {
    name: "Native, low-power",
    settings: { provider: "native", indexingMode: "low-power" },
    dim: 384,
    proto: () => Object.getPrototypeOf(nativeStub()),
    build: native,
  },
  {
    name: "Gemma",
    settings: { provider: "embedding-gemma", indexingMode: "live" },
    dim: 768,
    proto: () =>
      Object.getPrototypeOf(createEmbeddingGemmaProvider(failFactory)),
    build: dlc("embedding-gemma-300m"),
  },
  {
    name: "e5",
    settings: { provider: "multilingual-e5-base", indexingMode: "live" },
    dim: 768,
    proto: () =>
      Object.getPrototypeOf(createMultilingualE5Provider(failFactory)),
    build: dlc("multilingual-e5-base"),
  },
];

describe("the four wiring entries honour minSectionTokens (r2.1), no indexer spy", () => {
  for (const e of ENTRIES) {
    test(`${e.name}: default 20 drops an 11-word note, 5 keeps it`, async () => {
      standIn(e.proto(), e.dim);

      const withDefault = await wireSemanticSearch(host(e.settings));
      try {
        const store = await e.build(withDefault!);
        await store.init();
        expect(store.hasRecords("Notes/eleven.md")).toBe(false);
      } finally {
        await withDefault?.teardown();
      }

      const withFive = await wireSemanticSearch(
        host({ ...e.settings, minSectionTokens: 5 }),
      );
      try {
        const store = await e.build(withFive!);
        await store.init();
        expect(store.hasRecords("Notes/eleven.md")).toBe(true);
        expect(store.minSectionTokens?.()).toBe(5);
      } finally {
        await withFive?.teardown();
      }
    });
  }
});
