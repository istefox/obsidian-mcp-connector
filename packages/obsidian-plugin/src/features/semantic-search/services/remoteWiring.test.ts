/**
 * Integration tests for the remote provider through the real wiring:
 * `wireSemanticSearch` → `startRebuildFor` / `configureRemote` /
 * `applySettings` → live indexer → store registry, with only the HTTP
 * transport replaced by an in-process fake server.
 */
import { describe, expect, test } from "bun:test";
import { wireSemanticSearch } from "./productionWiring";
import { applySettings } from "..";
import type { VaultAdapter } from "./store";
import type {
  HttpGet,
  HttpPost,
  RemoteProviderDeps,
} from "./remoteEmbeddingProvider";
import { remoteProviderKey, type SemanticSearchSettings } from "../types";
import {
  fireMockVaultEvent,
  mockPlugin,
  resetMockVault,
  setMockFile,
  setMockFileStat,
} from "$/test-setup";

const DIMS = 4;
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const until = async (done: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await turn();
};

function memAdapter(): VaultAdapter {
  const files = new Map<string, string>();
  const bins = new Map<string, ArrayBuffer>();
  return {
    exists: async (p) => files.has(p) || bins.has(p),
    read: async (p) => {
      const v = files.get(p);
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v;
    },
    write: async (p, d) => {
      files.set(p, d);
    },
    readBinary: async (p) => {
      const v = bins.get(p);
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v.slice(0);
    },
    writeBinary: async (p, d) => {
      bins.set(p, d.slice(0));
    },
    remove: async (p) => {
      files.delete(p);
      bins.delete(p);
    },
    mkdir: async () => {},
  };
}

/**
 * An embeddings server in a variable. `up` switches it on and off; every
 * request it receives is recorded with the server it was addressed to
 * and the bearer token it carried.
 */
function fakeServer() {
  const requests: Array<{ url: string; auth?: string; inputs: string[] }> = [];
  const server = { up: true };
  const post: HttpPost = async ({ url, headers, body }) => {
    if (!server.up) throw new Error(`connect ECONNREFUSED ${url}`);
    const { input } = JSON.parse(body) as { input: string[] };
    requests.push({ url, auth: headers.Authorization, inputs: input });
    const data = input.map((text, index) => ({
      index,
      embedding: [text.length + 1, 1, 0, 0].slice(0, DIMS),
    }));
    return { status: 200, text: JSON.stringify({ data }) };
  };
  const get: HttpGet = async ({ url }) => {
    if (!server.up) throw new Error(`connect ECONNREFUSED ${url}`);
    return { status: 200, text: JSON.stringify({ data: [{ id: "m" }] }) };
  };
  const deps: RemoteProviderDeps = { post, get };
  return { deps, requests, server };
}

function remoteSettings(
  remote: Partial<NonNullable<SemanticSearchSettings["remote"]>>,
): SemanticSearchSettings {
  return {
    provider: "remote",
    indexingMode: "live",
    unloadModelWhenIdle: false,
    remote: {
      baseUrl: "http://server-a:1234",
      model: "org/model",
      apiKey: "key-a",
      dimensions: DIMS,
      ...remote,
    },
  } as SemanticSearchSettings;
}

function host(semanticSearch: SemanticSearchSettings) {
  resetMockVault();
  let data: Record<string, unknown> = { semanticSearch };
  const plugin = mockPlugin({
    loadData: async () => data,
    saveData: async (next: unknown) => {
      data = next as Record<string, unknown>;
    },
  });
  const app = plugin.app as unknown as {
    vault: Record<string, unknown>;
    workspace: { onLayoutReady: (cb: () => void) => void };
  };
  app.vault.adapter = memAdapter();
  app.vault.configDir = ".obsidian";
  (plugin.manifest as { dir?: string }).dir = "/p";
  return plugin;
}

/** Long enough to clear the chunker's minimum chunk length. */
const noteText = (name: string, body = "is a note in this test vault") =>
  `# ${name}\n\n${`${name} ${body}. `.repeat(12)}\n`;

const addNotes = (...names: string[]) => {
  names.forEach((name, i) => {
    setMockFile(`${name}.md`, noteText(name));
    setMockFileStat(`${name}.md`, { mtime: 100 + i });
  });
};

describe("remote provider wiring", () => {
  test("a new server address and API key reach the indexer that already exists, without a rebuild", async () => {
    const fake = fakeServer();
    const initial = remoteSettings({});
    const plugin = host(initial);
    addNotes("A");
    const key = remoteProviderKey("org/model", DIMS);
    const state = (await wireSemanticSearch(plugin, {
      remoteHttp: fake.deps,
    }))!;
    try {
      state.startRebuildFor?.(key);
      await until(() => !state.isRebuildingFor?.(key));
      expect(state.registry!.isReady(key)).toBe(true);
      const indexer = state.dlcIndexers!.get(key)!;
      expect(fake.requests.length).toBeGreaterThan(0);
      expect(
        fake.requests.every((r) => r.url.startsWith("http://server-a:1234/")),
      ).toBe(true);
      expect(fake.requests.every((r) => r.auth === "Bearer key-a")).toBe(true);

      // What the settings UI does on save: re-point, then apply.
      const next = remoteSettings({
        baseUrl: "http://server-b:5678",
        apiKey: "key-b",
      });
      expect(state.configureRemote?.(next)).toBe(key);
      await applySettings(plugin, state, next);
      // Same model and width: same store, still ready, same indexer.
      expect(state.pendingProvider).toBeNull();
      expect(state.dlcIndexers!.get(key)).toBe(indexer);

      fake.requests.length = 0;
      setMockFile("A.md", noteText("A", "was edited after the server moved"));
      setMockFileStat("A.md", { mtime: 500 });
      fireMockVaultEvent(
        "modify",
        plugin.app.vault.getAbstractFileByPath("A.md"),
      );
      await indexer.flush();
      expect(fake.requests.length).toBeGreaterThan(0);
      for (const r of fake.requests) {
        expect(r.url).toBe("http://server-b:5678/v1/embeddings");
        expect(r.auth).toBe("Bearer key-b");
      }
    } finally {
      await state.teardown();
    }
  });

  test("a build against a server that is not running fails visibly and leaves the empty store unready; Retry builds it", async () => {
    const fake = fakeServer();
    fake.server.up = false;
    const plugin = host(remoteSettings({}));
    addNotes("A", "B");
    const key = remoteProviderKey("org/model", DIMS);
    const state = (await wireSemanticSearch(plugin, {
      remoteHttp: fake.deps,
    }))!;
    try {
      // Choosing the provider is what starts the build (#655).
      await applySettings(plugin, state, remoteSettings({}));
      expect(state.pendingProvider).toBe(key);
      const providerBefore = state.provider;
      await until(() => !state.isRebuildingFor?.(key));

      expect(state.registry!.isReady(key)).toBe(false);
      expect(state.pendingProvider).toBe(key);
      expect(state.dlcRebuildErrors?.get(key)).toContain(
        "Could not reach the embedding server at http://server-a:1234",
      );
      // Search was not swapped onto the empty store.
      expect(state.provider).toBe(providerBefore);

      // The user starts the server and presses Retry, at once: the
      // failed probe was not cached.
      fake.server.up = true;
      state.startRebuildFor?.(key);
      await until(() => !state.isRebuildingFor?.(key));
      expect(state.dlcRebuildErrors?.has(key)).toBe(false);
      expect(state.registry!.isReady(key)).toBe(true);
      expect(state.pendingProvider).toBeNull();
      expect(state.provider).not.toBe(providerBefore);
      const store = state.registry!.storeFor(key, DIMS);
      expect(store.hasRecords("A.md")).toBe(true);
      expect(store.hasRecords("B.md")).toBe(true);
    } finally {
      await state.teardown();
    }
  });

  test("two model ids that read alike get separate stores: switching to the second builds it instead of reusing the first", async () => {
    const fake = fakeServer();
    const plugin = host(remoteSettings({ model: "org/model" }));
    addNotes("A");
    const first = remoteProviderKey("org/model", DIMS);
    const second = remoteProviderKey("org-model", DIMS);
    expect(second).not.toBe(first);
    const state = (await wireSemanticSearch(plugin, {
      remoteHttp: fake.deps,
    }))!;
    try {
      state.startRebuildFor?.(first);
      await until(() => !state.isRebuildingFor?.(first));
      expect(state.registry!.isReady(first)).toBe(true);

      const next = remoteSettings({ model: "org-model" });
      expect(state.configureRemote?.(next)).toBe(second);
      await applySettings(plugin, state, next);
      // The first model's vectors are not served for the second.
      expect(state.pendingProvider).toBe(second);
      await until(() => !state.isRebuildingFor?.(second));
      expect(state.registry!.isReady(second)).toBe(true);
      expect(state.registry!.isReady(first)).toBe(true);
      expect(state.dlcIndexers!.get(second)).not.toBe(
        state.dlcIndexers!.get(first),
      );
    } finally {
      await state.teardown();
    }
  });
});
