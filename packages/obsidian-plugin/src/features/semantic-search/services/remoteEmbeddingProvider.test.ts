import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import {
  applyRolePrompt,
  createRemoteEmbeddingProvider,
  endpointExposure,
  isLoopbackUrl,
  nodeHttpRequest,
  listRemoteModels,
  normalizeInPlace,
  packBatches,
  parseEmbeddingsResponse,
  probeRemoteDimensions,
  resolveEndpoint,
  type HttpGet,
  type HttpPost,
} from "./remoteEmbeddingProvider";
import {
  fnv1a64Hex,
  mergeRemoteSettings,
  remoteProviderKey,
  resolveRemoteConfig,
  type RemoteEmbeddingConfig,
} from "../types";

const cfg = (
  over: Partial<RemoteEmbeddingConfig> = {},
): RemoteEmbeddingConfig =>
  ({
    ...mergeRemoteSettings({ model: "test-model", dimensions: 3 }),
    ...over,
  }) as RemoteEmbeddingConfig;

/** Records every request and replies from a queue of canned bodies. */
function recordingPost(replies: Array<{ status?: number; body: unknown }>): {
  post: HttpPost;
  calls: Array<Record<string, unknown>>;
} {
  const calls: Array<Record<string, unknown>> = [];
  let i = 0;
  const post: HttpPost = async ({ url, body }) => {
    calls.push({ url, ...(JSON.parse(body) as Record<string, unknown>) });
    const reply = replies[Math.min(i++, replies.length - 1)];
    return {
      status: reply.status ?? 200,
      text:
        typeof reply.body === "string"
          ? reply.body
          : JSON.stringify(reply.body),
    };
  };
  return { post, calls };
}

const vectorsBody = (vectors: number[][]) => ({
  data: vectors.map((embedding, index) => ({ embedding, index })),
});

describe("resolveEndpoint", () => {
  test("accepts a bare server root", () => {
    expect(resolveEndpoint("http://localhost:1234", "embeddings")).toBe(
      "http://localhost:1234/v1/embeddings",
    );
  });

  test("accepts a versioned root and a trailing slash", () => {
    expect(resolveEndpoint("http://localhost:1234/v1/", "embeddings")).toBe(
      "http://localhost:1234/v1/embeddings",
    );
  });

  test("accepts the full endpoint unchanged", () => {
    expect(
      resolveEndpoint("http://localhost:1234/v1/embeddings", "embeddings"),
    ).toBe("http://localhost:1234/v1/embeddings");
  });

  test("swaps a full endpoint for the sibling path", () => {
    expect(
      resolveEndpoint("http://localhost:1234/v1/embeddings", "models"),
    ).toBe("http://localhost:1234/v1/models");
  });
});

describe("parseEmbeddingsResponse", () => {
  test("normalizes vectors to unit length", () => {
    const [vec] = parseEmbeddingsResponse(
      JSON.stringify(vectorsBody([[3, 4, 0]])),
      1,
    );
    expect(vec[0]).toBeCloseTo(0.6, 5);
    expect(vec[1]).toBeCloseTo(0.8, 5);
  });

  test("places vectors by `index`, not arrival order", () => {
    const body = {
      data: [
        { embedding: [0, 1], index: 1 },
        { embedding: [1, 0], index: 0 },
      ],
    };
    const vecs = parseEmbeddingsResponse(JSON.stringify(body), 2);
    expect(Array.from(vecs[0])).toEqual([1, 0]);
    expect(Array.from(vecs[1])).toEqual([0, 1]);
  });

  test("rejects a short response rather than misaligning the batch", () => {
    expect(() =>
      parseEmbeddingsResponse(JSON.stringify(vectorsBody([[1, 0]])), 2),
    ).toThrow(/1 vectors for 2 inputs/);
  });

  test("rejects a repeated index", () => {
    const body = {
      data: [
        { embedding: [1, 0], index: 0 },
        { embedding: [0, 1], index: 0 },
      ],
    };
    expect(() => parseEmbeddingsResponse(JSON.stringify(body), 2)).toThrow(
      /repeated index/,
    );
  });

  test("leaves a zero vector alone instead of dividing by zero", () => {
    const [vec] = parseEmbeddingsResponse(
      JSON.stringify(vectorsBody([[0, 0, 0]])),
      1,
    );
    expect(Array.from(vec)).toEqual([0, 0, 0]);
  });

  test("refuses a number that is finite as a double but not as a float32", () => {
    // 1e39 parses fine and is Number.isFinite, then becomes Infinity in
    // the Float32Array the store keeps.
    expect(() =>
      parseEmbeddingsResponse(JSON.stringify(vectorsBody([[1e39, 0, 0]])), 1),
    ).toThrow(/not a finite float32/);
  });

  test("refuses NaN and Infinity carried in the base64 form", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const bytes = new Uint8Array(new Float32Array([0.5, bad, 0.5]).buffer);
      const b64 = btoa(String.fromCharCode(...bytes));
      expect(() =>
        parseEmbeddingsResponse(
          JSON.stringify({ data: [{ index: 0, embedding: b64 }] }),
          1,
        ),
      ).toThrow(/not a finite float32/);
    }
  });

  test("accepts a finite base64 vector", () => {
    const bytes = new Uint8Array(new Float32Array([3, 4, 0]).buffer);
    const b64 = btoa(String.fromCharCode(...bytes));
    const [v] = parseEmbeddingsResponse(
      JSON.stringify({ data: [{ index: 0, embedding: b64 }] }),
      1,
    );
    expect(Array.from(v).map((x) => Math.round(x * 10) / 10)).toEqual([
      0.6, 0.8, 0,
    ]);
  });

  test("surfaces a non-JSON body", () => {
    expect(() => parseEmbeddingsResponse("<html>502</html>", 1)).toThrow(
      /not JSON/,
    );
  });
});

describe("normalizeInPlace", () => {
  test("is a no-op on an already-unit vector", () => {
    const v = new Float32Array([1, 0, 0]);
    expect(Array.from(normalizeInPlace(v))).toEqual([1, 0, 0]);
  });
});

describe("applyRolePrompt", () => {
  test("prefixes queries only", () => {
    expect(applyRolePrompt("hello", "query", "Find notes")).toBe(
      "Instruct: Find notes\nQuery: hello",
    );
    expect(applyRolePrompt("hello", "document", "Find notes")).toBe("hello");
  });

  test("an empty instruction means symmetric embedding", () => {
    expect(applyRolePrompt("hello", "query", "   ")).toBe("hello");
  });
});

describe("remoteProviderKey", () => {
  const LM = "http://localhost:1234";

  test("is a readable slug plus a hash of server and exact id, and the width; filesystem-safe", () => {
    expect(remoteProviderKey("text-embedding-f2llm-v2-1.7b", 2048, LM)).toBe(
      `remote-text-embedding-f2llm-v2-1.7b-${fnv1a64Hex(
        "http://localhost:1234/v1/embeddings\ntext-embedding-f2llm-v2-1.7b",
      )}-2048`,
    );
    expect(remoteProviderKey("vendor/Model Name:q8", 1024, LM)).toMatch(
      /^remote-vendor-model-name-q8-[0-9a-f]{16}-1024$/,
    );
  });

  test("differs when the width differs, so stores never mix", () => {
    expect(remoteProviderKey("m", 768, LM)).not.toBe(
      remoteProviderKey("m", 1024, LM),
    );
  });

  test("ids the slug cannot tell apart still get separate stores", () => {
    const sameSlug = [
      ["org/model", "org-model"],
      ["Model", "model"],
      ["a b", "a:b"],
      [`${"x".repeat(40)}-small`, `${"x".repeat(40)}-large`],
      ["модель", "模型"], // both slug to "model"
    ];
    for (const [a, b] of sameSlug) {
      expect(remoteProviderKey(a, 768, LM)).not.toBe(
        remoteProviderKey(b, 768, LM),
      );
    }
  });

  test("the same alias on another server is another index", () => {
    for (const other of [
      "http://192.168.1.20:1234",
      "http://localhost:8080",
      "https://localhost:1234",
      "http://127.0.0.1:1234",
      "http://localhost:1234/tei",
    ]) {
      expect(remoteProviderKey("embed", 768, other)).not.toBe(
        remoteProviderKey("embed", 768, LM),
      );
    }
  });

  test("spellings of one endpoint are one index", () => {
    const key = remoteProviderKey("embed", 768, LM);
    for (const same of [
      "http://localhost:1234/",
      " http://LOCALHOST:1234 ",
      "http://localhost:1234/v1",
      "http://localhost:1234/v1/",
      "http://localhost:1234/v1/embeddings",
      "http://localhost:1234/v1/models",
    ]) {
      expect(remoteProviderKey("embed", 768, same)).toBe(key);
    }
    expect(remoteProviderKey("embed", 768, "http://h:80")).toBe(
      remoteProviderKey("embed", 768, "http://h"),
    );
  });

  test("fnv1a64Hex matches the published FNV-1a 64 vectors", () => {
    expect(fnv1a64Hex("")).toBe("cbf29ce484222325");
    expect(fnv1a64Hex("a")).toBe("af63dc4c8601ec8c");
    expect(fnv1a64Hex("foobar")).toBe("85944171f73967e8");
  });
});

describe("resolveRemoteConfig", () => {
  test("refuses an undetected width", () => {
    expect(
      resolveRemoteConfig({ baseUrl: "http://x", model: "m", dimensions: 0 }),
    ).toBeNull();
  });

  test("refuses a missing model", () => {
    expect(
      resolveRemoteConfig({ baseUrl: "http://x", model: "", dimensions: 8 }),
    ).toBeNull();
  });

  test("clamps out-of-range numeric fields", () => {
    const resolved = resolveRemoteConfig({
      baseUrl: "http://x",
      model: "m",
      dimensions: 8,
      batchSize: 9999,
      maxInputTokens: 1,
    });
    expect(resolved?.batchSize).toBe(128);
    expect(resolved?.maxInputTokens).toBe(64);
  });
});

describe("RemoteEmbeddingProvider.embed", () => {
  test("splits into batches and preserves input order across them", async () => {
    const { post, calls } = recordingPost([
      {
        body: vectorsBody([
          [1, 0, 0],
          [0, 1, 0],
        ]),
      },
      { body: vectorsBody([[0, 0, 1]]) },
    ]);
    const provider = createRemoteEmbeddingProvider(
      "remote-test-model-3",
      cfg({ batchSize: 2 }),
      { post },
    );

    const out = await provider.embed(["a", "b", "c"], "document");

    expect(calls).toHaveLength(2);
    expect(calls[0].input).toEqual(["a", "b"]);
    expect(calls[1].input).toEqual(["c"]);
    expect(out.map((v) => Array.from(v))).toEqual([
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ]);
  });

  test("applies the query instruction to the wire payload", async () => {
    const { post, calls } = recordingPost([{ body: vectorsBody([[1, 0, 0]]) }]);
    const provider = createRemoteEmbeddingProvider(
      "k",
      cfg({ queryInstruction: "Find notes" }),
      { post },
    );

    await provider.embed(["shabbos"], "query");
    expect(calls[0].input).toEqual(["Instruct: Find notes\nQuery: shabbos"]);
  });

  test("rejects a width that does not match the index it was built for", async () => {
    const { post } = recordingPost([{ body: vectorsBody([[1, 0]]) }]);
    const provider = createRemoteEmbeddingProvider(
      "k",
      cfg({ dimensions: 3 }),
      {
        post,
      },
    );

    await expect(provider.embed(["a"], "document")).rejects.toThrow(
      /returned 2-d vectors, but this index was built at 3-d/,
    );
  });

  test("retries a 503 and succeeds", async () => {
    const { post, calls } = recordingPost([
      { status: 503, body: { error: "loading model" } },
      { body: vectorsBody([[1, 0, 0]]) },
    ]);
    const provider = createRemoteEmbeddingProvider("k", cfg(), { post });

    const out = await provider.embed(["a"], "document");
    expect(calls).toHaveLength(2);
    expect(Array.from(out[0])).toEqual([1, 0, 0]);
  });

  test("does not retry a 404, and surfaces the server's reason", async () => {
    const { post, calls } = recordingPost([
      { status: 404, body: { error: { message: "model not found" } } },
    ]);
    const provider = createRemoteEmbeddingProvider("k", cfg(), { post });

    await expect(provider.embed(["a"], "document")).rejects.toThrow(
      /model not found/,
    );
    expect(calls).toHaveLength(1);
  });

  test("embeds nothing without calling the server", async () => {
    const { post, calls } = recordingPost([{ body: vectorsBody([]) }]);
    const provider = createRemoteEmbeddingProvider("k", cfg(), { post });
    expect(await provider.embed([], "document")).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe("RemoteEmbeddingProvider.isAvailable", () => {
  const okGet: HttpGet = async () => ({
    status: 200,
    text: JSON.stringify({ data: [] }),
  });

  test("is true when the server answers", async () => {
    const provider = createRemoteEmbeddingProvider("k", cfg(), { get: okGet });
    expect(await provider.isAvailable()).toBe(true);
  });

  test("is false when the server is unreachable", async () => {
    const provider = createRemoteEmbeddingProvider("k", cfg(), {
      get: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(await provider.isAvailable()).toBe(false);
  });

  test("does not cache a failure, so a Retry right after starting the server succeeds", async () => {
    let up = false;
    const provider = createRemoteEmbeddingProvider("k", cfg(), {
      get: async () => {
        if (!up) throw new Error("ECONNREFUSED");
        return { status: 200, text: "{}" };
      },
    });
    expect(await provider.isAvailable()).toBe(false);
    up = true;
    expect(await provider.isAvailable()).toBe(true);
  });

  test("a cached success does not carry over to a new server", async () => {
    const probed: string[] = [];
    let current = cfg({ baseUrl: "http://a" });
    const provider = createRemoteEmbeddingProvider("k", () => current, {
      get: async ({ url }) => {
        probed.push(url);
        if (url.startsWith("http://b")) throw new Error("ECONNREFUSED");
        return { status: 200, text: "{}" };
      },
    });
    expect(await provider.isAvailable()).toBe(true);
    current = cfg({ baseUrl: "http://b" });
    expect(await provider.isAvailable()).toBe(false);
    expect(probed).toEqual(["http://a/v1/models", "http://b/v1/models"]);
  });

  test("caches the verdict instead of probing per file", async () => {
    let probes = 0;
    const provider = createRemoteEmbeddingProvider("k", cfg(), {
      get: async () => {
        probes++;
        return { status: 200, text: "{}" };
      },
    });
    await provider.isAvailable();
    await provider.isAvailable();
    expect(probes).toBe(1);
  });

  test("reports no downloadable model — nothing lands in the vault", () => {
    const provider = createRemoteEmbeddingProvider("k", cfg());
    expect(provider.getModelSizeBytes()).toBe(0);
  });
});

describe("probeRemoteDimensions", () => {
  test("returns the width the server actually produced", async () => {
    const { post, calls } = recordingPost([
      { body: vectorsBody([[1, 2, 3, 4]]) },
    ]);
    const dims = await probeRemoteDimensions(
      { baseUrl: "http://localhost:1234", model: "m", apiKey: "" },
      { post },
    );
    expect(dims).toBe(4);
    expect(calls[0].url).toBe("http://localhost:1234/v1/embeddings");
  });

  test("reports an unreachable or misconfigured server", async () => {
    const { post } = recordingPost([
      { status: 400, body: { error: "no embedding model loaded" } },
    ]);
    await expect(
      probeRemoteDimensions(
        { baseUrl: "http://localhost:1234", model: "m", apiKey: "" },
        { post },
      ),
    ).rejects.toThrow(/no embedding model loaded/);
  });
});

describe("listRemoteModels", () => {
  test("returns sorted model ids", async () => {
    const get: HttpGet = async () => ({
      status: 200,
      text: JSON.stringify({ data: [{ id: "zeta" }, { id: "alpha" }] }),
    });
    expect(
      await listRemoteModels({ baseUrl: "http://x", apiKey: "" }, { get }),
    ).toEqual(["alpha", "zeta"]);
  });

  test("tolerates a server without /v1/models", async () => {
    const get: HttpGet = async () => ({ status: 200, text: "not json" });
    expect(
      await listRemoteModels({ baseUrl: "http://x", apiKey: "" }, { get }),
    ).toEqual([]);
  });
});

describe("oversized-input guards", () => {
  test("packBatches bounds a request by count and by total size", () => {
    // Count is the binding limit when items are small.
    expect(packBatches(["a", "b", "c"], 2, 1000)).toEqual([["a", "b"], ["c"]]);
    // Size is the binding limit when they are not.
    expect(packBatches(["aaaa", "bbbb", "cc"], 8, 8)).toEqual([
      ["aaaa", "bbbb"],
      ["cc"],
    ]);
  });

  test("packBatches sends an over-budget item alone rather than dropping it", () => {
    expect(packBatches(["x", "y".repeat(50), "z"], 8, 10)).toEqual([
      ["x"],
      ["y".repeat(50)],
      ["z"],
    ]);
  });

  test("a whole-file code fence is truncated instead of taking the server down", async () => {
    // The real shape: מפתחות/עניני דיומא.md is one 387-line dataviewjs
    // fence, ~19.8k chars, which the chunker keeps atomic.
    const dashboard = "```dataviewjs\n" + "dv.list(x);\n".repeat(1800) + "```";
    expect(dashboard.length).toBeGreaterThan(19000);

    const { post, calls } = recordingPost([{ body: vectorsBody([[1, 0, 0]]) }]);
    const provider = createRemoteEmbeddingProvider(
      "k",
      cfg({ maxInputChars: 6000 }),
      { post },
    );

    await provider.embed([dashboard], "document");

    const sent = (calls[0].input as string[])[0];
    expect(sent.length).toBe(6000);
    expect(sent).toBe(dashboard.slice(0, 6000));
  });

  test("ordinary chunks are never touched by the ceiling", async () => {
    const prose = "מעשה הגברא ומצב החפץ. ".repeat(60); // ~1.3k chars
    const { post, calls } = recordingPost([{ body: vectorsBody([[1, 0, 0]]) }]);
    const provider = createRemoteEmbeddingProvider("k", cfg(), { post });

    await provider.embed([prose], "document");
    expect((calls[0].input as string[])[0]).toBe(prose);
  });

  test("truncation happens before prompting, so the instruction survives", async () => {
    const long = "z".repeat(9000);
    const { post, calls } = recordingPost([{ body: vectorsBody([[1, 0, 0]]) }]);
    const provider = createRemoteEmbeddingProvider(
      "k",
      cfg({ maxInputChars: 100, queryInstruction: "Find notes" }),
      { post },
    );

    await provider.embed([long], "query");
    const sent = (calls[0].input as string[])[0];
    expect(sent.startsWith("Instruct: Find notes\nQuery: ")).toBe(true);
    expect(sent.endsWith("z".repeat(100))).toBe(true);
  });

  test("a batch of legal-but-large chunks is split across requests", async () => {
    const chunk = "w".repeat(3000);
    const { post, calls } = recordingPost([
      {
        body: vectorsBody([
          [1, 0, 0],
          [1, 0, 0],
        ]),
      },
      {
        body: vectorsBody([
          [1, 0, 0],
          [1, 0, 0],
        ]),
      },
    ]);
    const provider = createRemoteEmbeddingProvider(
      "k",
      cfg({ batchSize: 8, maxRequestChars: 6000 }),
      { post },
    );

    await provider.embed([chunk, chunk, chunk, chunk], "document");
    expect(calls).toHaveLength(2);
    expect((calls[0].input as string[]).length).toBe(2);
  });
});

describe("config source", () => {
  test("every request reads the current server, key and instruction", async () => {
    const seen: Array<{ url: string; auth?: string; input: string[] }> = [];
    let current = cfg({
      baseUrl: "http://a",
      apiKey: "one",
      queryInstruction: "",
    });
    const provider = createRemoteEmbeddingProvider("k", () => current, {
      post: async ({ url, headers, body }) => {
        const { input } = JSON.parse(body) as { input: string[] };
        seen.push({ url, auth: headers.Authorization, input });
        return {
          status: 200,
          text: JSON.stringify(vectorsBody(input.map(() => [1, 0, 0]))),
        };
      },
    });
    await provider.embed(["q"], "query");
    current = cfg({
      baseUrl: "http://b",
      apiKey: "two",
      queryInstruction: "Find it",
    });
    await provider.embed(["q"], "query");
    expect(seen).toEqual([
      { url: "http://a/v1/embeddings", auth: "Bearer one", input: ["q"] },
      {
        url: "http://b/v1/embeddings",
        auth: "Bearer two",
        input: ["Instruct: Find it\nQuery: q"],
      },
    ]);
  });

  test("the width is fixed at construction: it is part of the store key", () => {
    let current = cfg({ dimensions: 3 });
    const provider = createRemoteEmbeddingProvider("k", () => current);
    current = cfg({ dimensions: 8 });
    expect(provider.dimensions).toBe(3);
  });
});

describe("isLoopbackUrl", () => {
  test("names this machine", () => {
    for (const url of [
      "http://localhost:1234",
      "http://LOCALHOST:1234/v1",
      "http://api.localhost",
      "http://127.0.0.1:8080",
      "http://127.4.5.6",
      "http://[::1]:1234",
    ]) {
      expect(isLoopbackUrl(url)).toBe(true);
    }
  });

  test("anything else reads as remote, including names that only resolve to loopback", () => {
    for (const url of [
      "http://192.168.1.10:1234",
      "https://api.example.com",
      "http://localhost.example.com",
      "http://128.0.0.1",
      "localhost:1234", // no scheme: not a URL the provider can use
    ]) {
      expect(isLoopbackUrl(url)).toBe(false);
    }
  });
});

describe("endpointExposure", () => {
  test("separates this machine, TLS, clear text and unusable addresses", () => {
    expect(endpointExposure("http://localhost:1234")).toBe("local");
    expect(endpointExposure("http://127.0.0.1:1234/v1")).toBe("local");
    expect(endpointExposure("https://localhost:1234")).toBe("local");
    expect(endpointExposure("https://embed.example.com")).toBe("encrypted");
    expect(endpointExposure("http://192.168.1.20:1234")).toBe("unencrypted");
    expect(endpointExposure("HTTP://Embed.Example.com/v1")).toBe("unencrypted");
    expect(endpointExposure("localhost:1234")).toBe("invalid");
    expect(endpointExposure("not a url")).toBe("invalid");
  });
});

/**
 * The real transport against a real local server. The server records,
 * per connection, when the request arrived and when its socket closed,
 * so the tests can see what the server saw rather than what the client
 * believed.
 */
describe("nodeHttpRequest against a local server", () => {
  type Seen = { arrivedAt: number; closedAt?: number; aborted: boolean };
  let server: http.Server | null = null;
  const sockets = new Set<Socket>();
  /** Drops every open connection, then stops listening. */
  const shutDown = async () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  };

  async function start(
    handler: (
      req: http.IncomingMessage,
      res: http.ServerResponse,
      n: number,
    ) => void,
  ): Promise<{ url: string; seen: Seen[] }> {
    const seen: Seen[] = [];
    server = http.createServer((req, res) => {
      const entry: Seen = { arrivedAt: performance.now(), aborted: false };
      seen.push(entry);
      res.on("close", () => {
        entry.closedAt = performance.now();
        entry.aborted = !res.writableFinished;
      });
      handler(req, res, seen.length);
    });
    server.on("connection", (socket: Socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, "127.0.0.1", () => resolve()),
    );
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, seen };
  }

  afterEach(async () => {
    if (server) await shutDown();
  });

  test("returns status and body", async () => {
    const { url } = await start((_req, res) => {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });
    const res = await nodeHttpRequest({
      url,
      method: "POST",
      headers: {},
      body: "{}",
      timeoutMs: 2000,
    });
    expect(res).toEqual({ status: 201, text: '{"ok":true}' });
  });

  test("a timeout closes the connection, and settles only after it is closed", async () => {
    const { url, seen } = await start(() => {
      // Never answers: a server busy on a long batch.
    });
    const started = performance.now();
    await expect(
      nodeHttpRequest({
        url,
        method: "POST",
        headers: {},
        body: "{}",
        timeoutMs: 150,
      }),
    ).rejects.toThrow(/timed out after 150ms/);
    const settled = performance.now();
    expect(settled - started).toBeGreaterThanOrEqual(140);
    // Give the server's side of the close a moment to be observed.
    for (let i = 0; i < 20 && seen[0]?.closedAt === undefined; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(seen).toHaveLength(1);
    expect(seen[0].aborted).toBe(true);
    expect(seen[0].closedAt).toBeDefined();
  });

  test("a provider retry never overlaps the request that timed out", async () => {
    const { url, seen } = await start((req, res, n) => {
      if (n === 1) return; // first attempt hangs until the client gives up
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const { input } = JSON.parse(body) as { input: string[] };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(vectorsBody(input.map(() => [1, 0, 0]))));
      });
    });
    const provider = createRemoteEmbeddingProvider(
      "k",
      cfg({ baseUrl: url, timeoutMs: 150 }),
    );
    const [v] = await provider.embed(["text"], "document");
    expect(v.length).toBe(3);
    expect(seen).toHaveLength(2);
    expect(seen[0].aborted).toBe(true);
    // The server had already seen the first connection close when the
    // retry arrived: never two of this client's requests at once.
    expect(seen[0].closedAt!).toBeLessThanOrEqual(seen[1].arrivedAt);
  });

  test("refuses a scheme it cannot speak, without a request", async () => {
    await expect(
      nodeHttpRequest({
        url: "ftp://x/v1/embeddings",
        method: "GET",
        headers: {},
        timeoutMs: 100,
      }),
    ).rejects.toThrow(/unsupported URL scheme ftp:/);
  });

  test("a refused connection is an error, not a hang", async () => {
    const { url } = await start(() => {});
    await shutDown();
    await expect(
      nodeHttpRequest({ url, method: "GET", headers: {}, timeoutMs: 2000 }),
    ).rejects.toThrow(/ECONNREFUSED/);
  });
});
