/**
 * Integration tests for the remote provider through the real wiring:
 * `wireSemanticSearch` → `startRebuildFor` / `configureRemote` /
 * `applySettings` → live indexer → store registry, with only the HTTP
 * transport replaced by an in-process fake server.
 */
import { describe, expect, test } from "bun:test";
import { wireSemanticSearch } from "./productionWiring";
import { applySettings, type SemanticSearchState } from "..";
import { searchVaultSmartHandler } from "$/features/mcp-tools/tools/searchVaultSmart";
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
const SERVER_A = "http://server-a:1234";
const SERVER_B = "http://server-b:5678";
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
  const requests: Array<{
    url: string;
    auth?: string;
    model: string;
    inputs: string[];
  }> = [];
  /**
   * `up`: whether it answers at all. `gate`: when set, every embeddings
   * request waits on it before answering, to hold a build mid-flight.
   */
  const server: { up: boolean; gate: Promise<void> | null } = {
    up: true,
    gate: null,
  };
  const post: HttpPost = async ({ url, headers, body }) => {
    if (!server.up) throw new Error(`connect ECONNREFUSED ${url}`);
    const { input, model } = JSON.parse(body) as {
      input: string[];
      model: string;
    };
    requests.push({ url, auth: headers.Authorization, model, inputs: input });
    if (server.gate) await server.gate;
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
  test("a new API key and request settings reach the indexer that already exists, without a rebuild", async () => {
    const fake = fakeServer();
    const plugin = host(remoteSettings({}));
    addNotes("A");
    const key = remoteProviderKey("org/model", DIMS, SERVER_A);
    const state = (await wireSemanticSearch(plugin, {
      remoteHttp: fake.deps,
    }))!;
    try {
      state.startRebuildFor?.(key);
      await until(() => !state.isRebuildingFor?.(key));
      expect(state.registry!.isReady(key)).toBe(true);
      const indexer = state.dlcIndexers!.get(key)!;
      expect(fake.requests.length).toBeGreaterThan(0);
      expect(fake.requests.every((r) => r.auth === "Bearer key-a")).toBe(true);

      // What the settings UI does on save: re-point, then apply. Same
      // server, model and width, so the same index.
      const next = remoteSettings({ apiKey: "key-b", timeoutMs: 30_000 });
      expect(state.configureRemote?.(next)).toBe(key);
      await applySettings(plugin, state, next);
      expect(state.pendingProvider).toBeNull();
      expect(state.dlcIndexers!.get(key)).toBe(indexer);

      fake.requests.length = 0;
      setMockFile("A.md", noteText("A", "was edited after the key changed"));
      setMockFileStat("A.md", { mtime: 500 });
      fireMockVaultEvent(
        "modify",
        plugin.app.vault.getAbstractFileByPath("A.md"),
      );
      await indexer.flush();
      expect(fake.requests.length).toBeGreaterThan(0);
      for (const r of fake.requests) {
        expect(r.url).toBe(`${SERVER_A}/v1/embeddings`);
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
    const key = remoteProviderKey("org/model", DIMS, SERVER_A);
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
    const first = remoteProviderKey("org/model", DIMS, SERVER_A);
    const second = remoteProviderKey("org-model", DIMS, SERVER_A);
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
      expect(state.dlcIndexers!.has(first)).toBe(false);
    } finally {
      await state.teardown();
    }
  });
});

/** Edit a note and wait until every live indexer has processed it. */
async function editNote(
  plugin: ReturnType<typeof host>,
  state: SemanticSearchState,
  name: string,
  body: string,
  mtime: number,
) {
  setMockFile(`${name}.md`, noteText(name, body));
  setMockFileStat(`${name}.md`, { mtime });
  fireMockVaultEvent(
    "modify",
    plugin.app.vault.getAbstractFileByPath(`${name}.md`),
  );
  await Promise.all([...state.dlcIndexers!.values()].map((i) => i.flush()));
}

describe("remote provider wiring — switching server or model", () => {
  test("switching model and server stops the previous indexer: an edit reaches only the new endpoint", async () => {
    const fake = fakeServer();
    const plugin = host(remoteSettings({}));
    addNotes("A");
    const oldKey = remoteProviderKey("org/model", DIMS, SERVER_A);
    const newKey = remoteProviderKey("other-model", DIMS, SERVER_B);
    const state = (await wireSemanticSearch(plugin, {
      remoteHttp: fake.deps,
    }))!;
    try {
      state.startRebuildFor?.(oldKey);
      await until(() => !state.isRebuildingFor?.(oldKey));
      expect(state.registry!.isReady(oldKey)).toBe(true);

      const next = remoteSettings({
        baseUrl: SERVER_B,
        model: "other-model",
        apiKey: "key-b",
      });
      expect(state.configureRemote?.(next)).toBe(newKey);
      await applySettings(plugin, state, next);
      await until(() => !state.isRebuildingFor?.(newKey));
      expect(state.registry!.isReady(newKey)).toBe(true);
      expect([...state.dlcIndexers!.keys()]).toEqual([newKey]);

      fake.requests.length = 0;
      await editNote(plugin, state, "A", "was edited after the switch", 500);
      expect(fake.requests.length).toBeGreaterThan(0);
      for (const r of fake.requests) {
        expect(r.url).toBe(`${SERVER_B}/v1/embeddings`);
        expect(r.model).toBe("other-model");
        expect(r.auth).toBe("Bearer key-b");
      }
      // The old index is kept, still ready, for a switch back.
      expect(state.registry!.isReady(oldKey)).toBe(true);
    } finally {
      await state.teardown();
    }
  });

  test("switching away from remote stops its indexer: an edit is sent to no server", async () => {
    const fake = fakeServer();
    const plugin = host(remoteSettings({}));
    addNotes("A");
    const key = remoteProviderKey("org/model", DIMS, SERVER_A);
    const state = (await wireSemanticSearch(plugin, {
      remoteHttp: fake.deps,
    }))!;
    try {
      state.startRebuildFor?.(key);
      await until(() => !state.isRebuildingFor?.(key));
      const indexer = state.dlcIndexers!.get(key)!;

      await applySettings(plugin, state, {
        ...remoteSettings({}),
        provider: "native",
      });
      expect(state.dlcIndexers!.has(key)).toBe(false);

      fake.requests.length = 0;
      setMockFile("A.md", noteText("A", "was edited after leaving remote"));
      setMockFileStat("A.md", { mtime: 500 });
      fireMockVaultEvent(
        "modify",
        plugin.app.vault.getAbstractFileByPath("A.md"),
      );
      await indexer.flush();
      expect(indexer.pending()).toBe(0);
      expect(fake.requests).toEqual([]);
    } finally {
      await state.teardown();
    }
  });

  test("a switch during the previous build cuts it short and leaves that index unready", async () => {
    const fake = fakeServer();
    const plugin = host(remoteSettings({}));
    addNotes("A", "B", "C");
    const oldKey = remoteProviderKey("org/model", DIMS, SERVER_A);
    const newKey = remoteProviderKey("org/model", DIMS, SERVER_B);
    const state = (await wireSemanticSearch(plugin, {
      remoteHttp: fake.deps,
    }))!;
    try {
      let release!: () => void;
      fake.server.gate = new Promise<void>((r) => (release = r));
      state.startRebuildFor?.(oldKey);
      await until(() => fake.requests.length > 0);
      expect(state.isRebuildingFor?.(oldKey)).toBe(true);

      // Switch while the first request of the old build is held open.
      const next = remoteSettings({ baseUrl: SERVER_B });
      expect(state.configureRemote?.(next)).toBe(newKey);
      const applied = applySettings(plugin, state, next);
      fake.server.gate = null;
      release();
      await applied;
      await until(
        () =>
          !state.isRebuildingFor?.(oldKey) && !state.isRebuildingFor?.(newKey),
      );

      expect(state.registry!.isReady(oldKey)).toBe(false);
      expect(state.registry!.isReady(newKey)).toBe(true);
      expect([...state.dlcIndexers!.keys()]).toEqual([newKey]);
      // Nothing past the request that was in flight went to the old server.
      expect(
        fake.requests.filter((r) => r.url.startsWith(SERVER_A)),
      ).toHaveLength(1);
    } finally {
      await state.teardown();
    }
  });

  test("switching back to a server used earlier resumes its index, and edits made meanwhile are caught up", async () => {
    const fake = fakeServer();
    const plugin = host(remoteSettings({}));
    addNotes("A");
    const keyA = remoteProviderKey("org/model", DIMS, SERVER_A);
    const keyB = remoteProviderKey("org/model", DIMS, SERVER_B);
    const state = (await wireSemanticSearch(plugin, {
      remoteHttp: fake.deps,
    }))!;
    try {
      state.startRebuildFor?.(keyA);
      await until(() => !state.isRebuildingFor?.(keyA));
      const onB = remoteSettings({ baseUrl: SERVER_B });
      state.configureRemote?.(onB);
      await applySettings(plugin, state, onB);
      await until(() => !state.isRebuildingFor?.(keyB));

      // Edited while server A's index is not the selected one.
      await editNote(plugin, state, "A", "changed while on server B", 600);

      fake.requests.length = 0;
      const onA = remoteSettings({});
      expect(state.configureRemote?.(onA)).toBe(keyA);
      await applySettings(plugin, state, onA);
      // Ready already: no build, served at once, indexer live again.
      expect(state.pendingProvider).toBeNull();
      expect([...state.dlcIndexers!.keys()]).toEqual([keyA]);
      const resumed = state.dlcIndexers!.get(keyA)!;
      await until(() => fake.requests.length > 0);
      await resumed.flush();
      expect(fake.requests.length).toBeGreaterThan(0);
      expect(fake.requests.every((r) => r.url.startsWith(SERVER_A))).toBe(true);
      expect(
        fake.requests.some((r) =>
          r.inputs.some((t) => t.includes("changed while on server B")),
        ),
      ).toBe(true);
    } finally {
      await state.teardown();
    }
  });

  test("the same alias on another server is another index: switching servers builds instead of reusing", async () => {
    const fake = fakeServer();
    const plugin = host(remoteSettings({ model: "embed" }));
    addNotes("A");
    const onA = remoteProviderKey("embed", DIMS, SERVER_A);
    const onB = remoteProviderKey("embed", DIMS, SERVER_B);
    expect(onB).not.toBe(onA);
    const state = (await wireSemanticSearch(plugin, {
      remoteHttp: fake.deps,
    }))!;
    try {
      state.startRebuildFor?.(onA);
      await until(() => !state.isRebuildingFor?.(onA));
      expect(state.registry!.isReady(onA)).toBe(true);

      fake.requests.length = 0;
      const next = remoteSettings({ model: "embed", baseUrl: SERVER_B });
      expect(state.configureRemote?.(next)).toBe(onB);
      await applySettings(plugin, state, next);
      // Server A's "embed" vectors are not served for server B's "embed".
      expect(state.pendingProvider).toBe(onB);
      await until(() => !state.isRebuildingFor?.(onB));
      expect(state.registry!.isReady(onB)).toBe(true);
      expect(fake.requests.length).toBeGreaterThan(0);
      expect(fake.requests.every((r) => r.url.startsWith(SERVER_B))).toBe(true);
    } finally {
      await state.teardown();
    }
  });
});

describe("remote provider wiring — search_vault_smart", () => {
  async function search(
    plugin: ReturnType<typeof host>,
    state: SemanticSearchState,
  ) {
    (
      plugin as unknown as { semanticSearchState: SemanticSearchState }
    ).semanticSearchState = state;
    const result = await searchVaultSmartHandler({
      arguments: { query: "where is it" },
      app: plugin.app,
      plugin,
    } as never);
    return {
      result,
      parsed: JSON.parse(result.content[0]?.text ?? "{}") as {
        errorCode?: string;
        error?: string;
        results?: unknown[];
      },
    };
  }

  test("a failed build stays index_build_failed after the server comes back, and the unfinished index is not queried", async () => {
    const fake = fakeServer();
    fake.server.up = false;
    const plugin = host(remoteSettings({}));
    addNotes("A", "B");
    const key = remoteProviderKey("org/model", DIMS, SERVER_A);
    const state = (await wireSemanticSearch(plugin, {
      remoteHttp: fake.deps,
    }))!;
    try {
      await applySettings(plugin, state, remoteSettings({}));
      await until(() => !state.isRebuildingFor?.(key));
      expect(state.dlcRebuildErrors?.has(key)).toBe(true);

      // The server returns; nobody has pressed Retry yet.
      fake.server.up = true;
      fake.requests.length = 0;
      const { result, parsed } = await search(plugin, state);
      expect(result.isError).toBe(true);
      expect(parsed.errorCode).toBe("index_build_failed");
      expect(parsed.error).toContain(
        "Could not reach the embedding server at http://server-a:1234",
      );
      expect(fake.requests).toEqual([]);
    } finally {
      await state.teardown();
    }
  });

  test("during the build: index_building; once built: results", async () => {
    const fake = fakeServer();
    const plugin = host(remoteSettings({}));
    addNotes("A", "B");
    const key = remoteProviderKey("org/model", DIMS, SERVER_A);
    const state = (await wireSemanticSearch(plugin, {
      remoteHttp: fake.deps,
    }))!;
    try {
      let release!: () => void;
      fake.server.gate = new Promise<void>((r) => (release = r));
      await applySettings(plugin, state, remoteSettings({}));
      await until(() => fake.requests.length > 0);

      const during = await search(plugin, state);
      expect(during.parsed.errorCode).toBe("index_building");

      fake.server.gate = null;
      release();
      await until(() => !state.isRebuildingFor?.(key));
      const after = await search(plugin, state);
      expect(after.result.isError).toBeFalsy();
      expect(after.parsed.results!.length).toBeGreaterThan(0);
    } finally {
      await state.teardown();
    }
  });

  test("a switch to another server reports index_building and sends the query to neither server", async () => {
    const fake = fakeServer();
    const plugin = host(remoteSettings({}));
    addNotes("A");
    const keyA = remoteProviderKey("org/model", DIMS, SERVER_A);
    const keyB = remoteProviderKey("org/model", DIMS, SERVER_B);
    const state = (await wireSemanticSearch(plugin, {
      remoteHttp: fake.deps,
    }))!;
    try {
      state.startRebuildFor?.(keyA);
      await until(() => !state.isRebuildingFor?.(keyA));

      let release!: () => void;
      fake.server.gate = new Promise<void>((r) => (release = r));
      const next = remoteSettings({ baseUrl: SERVER_B });
      state.configureRemote?.(next);
      await applySettings(plugin, state, next);
      await until(() => fake.requests.some((r) => r.url.startsWith(SERVER_B)));

      const before = fake.requests.length;
      const { parsed } = await search(plugin, state);
      expect(parsed.errorCode).toBe("index_building");
      // The build's own held request aside, nothing new went out.
      expect(fake.requests.length).toBe(before);

      fake.server.gate = null;
      release();
      await until(() => !state.isRebuildingFor?.(keyB));
    } finally {
      await state.teardown();
    }
  });
});
