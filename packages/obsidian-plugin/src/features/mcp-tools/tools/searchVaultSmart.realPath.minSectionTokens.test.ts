import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { searchVaultSmartHandler } from "./searchVaultSmart";
import * as embedderModule from "$/features/semantic-search/services/embedder";
import { applySettings } from "$/features/semantic-search";
import { wireSemanticSearch } from "$/features/semantic-search/services/productionWiring";
import { createNativeEmbeddingProvider } from "$/features/semantic-search/services/nativeEmbeddingProvider";
import type { VaultAdapter } from "$/features/semantic-search/services/store";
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

const nativeStub = () =>
  createNativeEmbeddingProvider({
    embed: async () => new Float32Array(384),
    embedBatch: async () => [],
    unload: async () => undefined,
    isLoaded: () => true,
  });

describe("search_vault_smart real path: an 11-word note (r2.1)", () => {
  async function query(settings: Record<string, unknown>) {
    standIn(Object.getPrototypeOf(nativeStub()), 384);
    // The query is embedded by the Embedder itself, not through the provider.
    const spy = spyOn(embedderModule, "createEmbedder").mockImplementation(
      () =>
        ({
          embed: async () => new Float32Array(384).fill(1),
          embedBatch: async (t: string[]) =>
            t.map(() => new Float32Array(384).fill(1)),
          unload: async () => undefined,
          isLoaded: () => true,
        }) as never,
    );
    restores.push(() => spy.mockRestore());
    const plugin = host(settings);
    const state = (await wireSemanticSearch(plugin))!;
    (
      plugin as unknown as { semanticSearchState: unknown }
    ).semanticSearchState = state;
    try {
      const run = () =>
        searchVaultSmartHandler({
          arguments: { query: "word3" },
          app: plugin.app,
          plugin,
        } as never);
      await run(); // kicks the lazy native build
      await until(() => state.nativeIndexBuildInProgress === false);
      return await run();
    } finally {
      await state.teardown();
    }
  }

  test("default 20: the note is not found", async () => {
    const out = await query({ provider: "native", indexingMode: "live" });
    expect(out.content[0]?.text ?? "").not.toContain("Notes/eleven.md");
  });

  test("threshold 5: the note is found through the MCP handler", async () => {
    const out = await query({
      provider: "native",
      indexingMode: "live",
      minSectionTokens: 5,
    });
    expect(out.isError).not.toBe(true);
    expect(out.content[0]?.text ?? "").toContain("Notes/eleven.md");
  });

  test("applySettings 20 -> 5, then a rebuild, on the same store: the note is found", async () => {
    standIn(Object.getPrototypeOf(nativeStub()), 384);
    const spy = spyOn(embedderModule, "createEmbedder").mockImplementation(
      () =>
        ({
          embed: async () => new Float32Array(384).fill(1),
          embedBatch: async (t: string[]) =>
            t.map(() => new Float32Array(384).fill(1)),
          unload: async () => undefined,
          isLoaded: () => true,
        }) as never,
    );
    restores.push(() => spy.mockRestore());
    const plugin = host({ provider: "native", indexingMode: "live" });
    const state = (await wireSemanticSearch(plugin))!;
    (
      plugin as unknown as { semanticSearchState: unknown }
    ).semanticSearchState = state;
    const run = () =>
      searchVaultSmartHandler({
        arguments: { query: "word3" },
        app: plugin.app,
        plugin,
      } as never);
    try {
      await run();
      await until(() => state.nativeIndexBuildInProgress === false);
      expect((await run()).content[0]?.text ?? "").not.toContain(
        "Notes/eleven.md",
      );
      const store = state.store!;
      expect(store.minSectionTokens?.()).toBe(20);

      await applySettings(plugin, state, {
        ...state.settings,
        minSectionTokens: 5,
      });
      // The setting alone leaves the index as it was.
      expect(store.hasRecords("Notes/eleven.md")).toBe(false);
      await state.indexer!.rebuildAll();

      expect(state.store).toBe(store);
      expect(store.minSectionTokens?.()).toBe(5);
      const out = await run();
      expect(out.isError).not.toBe(true);
      expect(out.content[0]?.text ?? "").toContain("Notes/eleven.md");
    } finally {
      await state.teardown();
    }
  });
});
