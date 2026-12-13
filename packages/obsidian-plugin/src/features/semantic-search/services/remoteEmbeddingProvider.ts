/**
 * Remote embedding provider — any OpenAI-compatible `/v1/embeddings`
 * server: LM Studio, llama.cpp's server, Ollama's OpenAI shim,
 * text-embeddings-inference.
 *
 * Design decisions: ADR-0037 (store key, client-side normalization,
 * query-only prompting, request size limits).
 *
 * Why this exists alongside the bundled ONNX providers: the bundled
 * ones are capped by what runs acceptably inside the Electron renderer
 * (MiniLM 384d, EmbeddingGemma 300M 768d). A GPU-backed server on the
 * same machine can serve a model an order of magnitude larger for the
 * same click, and the user may already be running one for other
 * plugins. Nothing here downloads or executes a model — this provider
 * is an HTTP client and nothing else, so `getModelSizeBytes()` is 0 and
 * the download-progress UI never applies to it.
 *
 * Three things this file is careful about:
 *
 * 1. **Normalization.** `NativeProviderImpl` scores with a bare dot
 *    product because every vector in the store is L2-normalized at
 *    embed time. Servers differ on whether they normalize (llama.cpp
 *    does by default, others do not, and it is not reported in the
 *    response), so every vector is normalized here. It is idempotent on
 *    an already-unit vector, so the cost is one pass and the risk of
 *    skipping it is silently wrong ranking.
 *
 * 2. **Asymmetric prompting.** Instruction-tuned retrieval embedders
 *    (F2LLM, e5, bge, Qwen3-Embedding) expect a prefix on the query and
 *    none on the passage. The server will not add it — it embeds
 *    exactly the string it is given — so the prefix is applied here,
 *    on the `"query"` role only. An empty instruction disables it.
 *
 * 3. **Batch alignment.** The indexer maps `embed(texts)[i]` back to
 *    `texts[i]` positionally. The OpenAI schema returns an `index` per
 *    item and does not promise ordering, so results are placed by
 *    `index`, and a response that does not cover the batch exactly is
 *    an error rather than a silently shifted index.
 *
 * The HTTP call is injected (`HttpPost`) for the same reason the ONNX
 * pipeline and the vault adapter are: so the batching, retry, ordering
 * and normalization logic is testable without a live server.
 *
 * Network behaviour, stated once because it is the point of this file:
 * every note chunk the indexer embeds and every search query is sent,
 * as plain text, to the configured endpoint, with the API key (if any)
 * as a bearer token. Nothing else is sent, and nothing is sent anywhere
 * else. Whether that leaves the machine depends only on the URL the
 * user typed.
 */

import http from "http";
import https from "https";
import { logger } from "$/shared/logger";
import {
  resolveEndpoint,
  type EmbeddingProvider,
  type RemoteEmbeddingConfig,
} from "../types";

export type HttpResponse = { status: number; text: string };

export type HttpPost = (req: {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}) => Promise<HttpResponse>;

export type HttpGet = (req: {
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
}) => Promise<HttpResponse>;

/** Retries for transient failures (network error, 429, 5xx). */
const MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 500;

/** How long a reachability verdict is trusted before re-probing. */
const AVAILABILITY_TTL_MS = 15_000;
/** Reachability probe timeout — short: this gates a skip, not a result. */
const AVAILABILITY_TIMEOUT_MS = 4_000;

// Lives with the store key, which is derived from the endpoint it
// resolves to; re-exported for the settings UI and existing callers.
export { resolveEndpoint };

/**
 * Whether a configured endpoint resolves to this machine by its name
 * alone: `localhost` (and `*.localhost`), 127.0.0.0/8 and `::1`. Used
 * only to word the settings notice. A name that happens to resolve to
 * loopback through DNS or a hosts file reads as remote, which errs
 * toward the warning.
 */
export function isLoopbackUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(resolveEndpoint(url, "embeddings")).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "[::1]" || host === "::1") return true;
  return /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * Where a configured endpoint sends the notes, for the settings notice:
 * - `"local"`: this machine (see {@link isLoopbackUrl});
 * - `"encrypted"`: another machine over `https://`;
 * - `"unencrypted"`: another machine over plain `http://`, so the note
 *   text and the bearer token cross the network in clear text;
 * - `"invalid"`: not a URL the provider can call.
 */
export function endpointExposure(
  url: string,
): "local" | "encrypted" | "unencrypted" | "invalid" {
  let protocol: string;
  try {
    protocol = new URL(resolveEndpoint(url, "embeddings")).protocol;
  } catch {
    return "invalid";
  }
  // "localhost:1234" parses, with "localhost:" as its scheme; the
  // transport refuses every scheme but these two, and so does this.
  if (protocol !== "http:" && protocol !== "https:") return "invalid";
  if (isLoopbackUrl(url)) return "local";
  return protocol === "https:" ? "encrypted" : "unencrypted";
}

function authHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

/** Bodies beyond this are refused rather than buffered: an embeddings
 * response for one bounded request is a few MB at most. */
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/**
 * One HTTP exchange over Node's `http`/`https`, which the desktop-only
 * plugin already uses for the broker. Not `fetch`, which the renderer
 * subjects to CORS that a local server will not answer for
 * `app://obsidian.md`, and not Obsidian's `requestUrl`, which cannot be
 * cancelled: a timeout raced against it only stops *waiting*, and the
 * server goes on computing the abandoned request while the retry is
 * already queued behind it — on one GPU, the second request then times
 * out too.
 *
 * Here a timeout destroys the socket, so the server sees the client go
 * (llama.cpp's server, which LM Studio also builds on, cancels the task
 * on disconnect), and the promise settles only on the request's
 * `close`, after the socket is gone. A caller that awaits it and then
 * retries can therefore never have two requests of its own in flight.
 *
 * Trade-off, documented in the README: Node's stack does not use the
 * OS proxy settings or certificate store the way Electron's network
 * stack does, which matters only for a remote HTTPS endpoint behind a
 * proxy or signed by a private CA.
 */
export function nodeHttpRequest(req: {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
}): Promise<HttpResponse> {
  return new Promise<HttpResponse>((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(req.url);
    } catch {
      reject(new Error(`not a valid URL: ${req.url}`));
      return;
    }
    const lib =
      target.protocol === "https:"
        ? https
        : target.protocol === "http:"
          ? http
          : null;
    if (!lib) {
      reject(
        new Error(`unsupported URL scheme ${target.protocol} in ${req.url}`),
      );
      return;
    }
    const payload =
      req.body === undefined ? undefined : new TextEncoder().encode(req.body);
    const headers: Record<string, string> = { ...req.headers };
    if (payload) headers["Content-Length"] = String(payload.byteLength);

    let outcome: { res: HttpResponse } | { err: Error } | null = null;
    const fail = (err: Error) => {
      if (!outcome) outcome = { err };
    };

    const request = lib.request(
      target,
      { method: req.method, headers },
      (response) => {
        const chunks: Uint8Array[] = [];
        let size = 0;
        response.on("data", (chunk: Uint8Array) => {
          size += chunk.byteLength;
          if (size > MAX_RESPONSE_BYTES) {
            request.destroy(
              new Error(
                `response from ${req.url} exceeded ${MAX_RESPONSE_BYTES} bytes`,
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          if (outcome) return;
          const body = new Uint8Array(size);
          let at = 0;
          for (const c of chunks) {
            body.set(c, at);
            at += c.byteLength;
          }
          outcome = {
            res: {
              status: response.statusCode ?? 0,
              text: new TextDecoder().decode(body),
            },
          };
        });
        response.on("error", (err) => fail(err));
      },
    );

    const timer = window.setTimeout(() => {
      request.destroy(
        new Error(`request to ${req.url} timed out after ${req.timeoutMs}ms`),
      );
    }, req.timeoutMs);

    request.on("error", (err) => fail(err));
    // `close` is the one event that always comes last, after `end` on
    // success and after `error` on a failure or a destroy.
    request.on("close", () => {
      window.clearTimeout(timer);
      const done = outcome ?? {
        err: new Error(`connection to ${req.url} closed without a response`),
      };
      if ("res" in done) resolve(done.res);
      else reject(done.err);
    });

    if (payload) request.write(payload);
    request.end();
  });
}

export const defaultHttpPost: HttpPost = ({ url, headers, body, timeoutMs }) =>
  nodeHttpRequest({ url, method: "POST", headers, body, timeoutMs });

export const defaultHttpGet: HttpGet = ({ url, headers, timeoutMs }) =>
  nodeHttpRequest({ url, method: "GET", headers, timeoutMs });

/** 429 and 5xx are worth another try; 4xx is a config error, not a blip. */
function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status < 600);
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => window.setTimeout(resolve, ms));

/**
 * Turn a failed response into a message a user can act on. The raw body
 * from a local inference server is usually one JSON line with the real
 * reason ("model not loaded", "context length exceeded") and is far more
 * useful than the status code alone.
 */
function describeFailure(url: string, res: HttpResponse): string {
  const body = res.text?.slice(0, 400) ?? "";
  let detail = body;
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (parsed?.error) {
      detail =
        typeof parsed.error === "string"
          ? parsed.error
          : ((parsed.error as { message?: string }).message ?? body);
    }
  } catch {
    // Not JSON — the raw text is the best detail available.
  }
  if (res.status === 404) {
    return `${url} returned 404. Check the base URL and that the model id exists on the server. ${detail}`.trim();
  }
  return `${url} returned ${res.status}. ${detail}`.trim();
}

/**
 * Parse an OpenAI-shaped embeddings response into a dense array aligned
 * with the request batch. Exported for tests — this is where a
 * misbehaving server turns into a wrong index rather than an error.
 */
export function parseEmbeddingsResponse(
  raw: string,
  expectedCount: number,
): Float32Array[] {
  let parsed: { data?: Array<{ embedding?: unknown; index?: unknown }> };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    throw new Error(`embeddings response was not JSON: ${raw.slice(0, 200)}`);
  }
  const data = parsed?.data;
  if (!Array.isArray(data)) {
    throw new Error("embeddings response had no `data` array");
  }
  if (data.length !== expectedCount) {
    throw new Error(
      `embeddings response returned ${data.length} vectors for ${expectedCount} inputs`,
    );
  }

  const out = new Array<Float32Array | undefined>(expectedCount);
  data.forEach((item, position) => {
    // `index` is the spec's ordering field; fall back to array position
    // for servers that omit it.
    const idx =
      typeof item?.index === "number" && Number.isInteger(item.index)
        ? item.index
        : position;
    if (idx < 0 || idx >= expectedCount) {
      throw new Error(`embeddings response had out-of-range index ${idx}`);
    }
    if (out[idx]) {
      throw new Error(`embeddings response repeated index ${idx}`);
    }
    out[idx] = toUnitVector(item?.embedding);
  });

  const filled = out.filter((v): v is Float32Array => v !== undefined);
  if (filled.length !== expectedCount) {
    throw new Error("embeddings response did not cover every input index");
  }
  return filled;
}

/**
 * Coerce one `embedding` field to an L2-normalized Float32Array.
 * Accepts the float array from the spec and the base64 form some
 * servers emit when they ignore `encoding_format: "float"`.
 */
function toUnitVector(embedding: unknown): Float32Array {
  let vec: Float32Array;
  if (Array.isArray(embedding)) {
    vec = new Float32Array(embedding.length);
    for (let i = 0; i < embedding.length; i++) {
      const n = embedding[i];
      if (typeof n !== "number") {
        throw new Error("embeddings response contained a non-numeric value");
      }
      vec[i] = n;
    }
  } else if (typeof embedding === "string") {
    // base64 little-endian float32
    const bin = atob(embedding);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    if (bytes.length % 4 !== 0) {
      throw new Error("base64 embedding was not a whole number of float32s");
    }
    vec = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
    vec = new Float32Array(vec); // copy off the transient buffer
  } else {
    throw new Error("embeddings response item had no usable `embedding`");
  }

  if (vec.length === 0)
    throw new Error("embeddings response had an empty vector");
  // Checked after the conversion, not on the parsed numbers: a JSON
  // number above float32's range (3.4e38) is finite as a double and
  // becomes Infinity in the store, and the base64 form can carry NaN or
  // Infinity bit patterns directly. Either one would poison every dot
  // product it takes part in, so the whole response is refused.
  for (let i = 0; i < vec.length; i++) {
    if (!Number.isFinite(vec[i])) {
      throw new Error(
        `embeddings response contained a value that is not a finite float32 (${vec[i]} at position ${i})`,
      );
    }
  }
  return normalizeInPlace(vec);
}

/**
 * L2-normalize so the store's dot-product scoring is cosine. A
 * zero-norm vector (an all-whitespace chunk on some servers) is left
 * alone rather than divided by zero: it scores 0 against everything,
 * which is the correct outcome.
 */
export function normalizeInPlace(vec: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i];
  const norm = Math.sqrt(sum);
  if (norm === 0 || !Number.isFinite(norm)) return vec;
  // Already unit within float error — skip the write pass.
  if (Math.abs(norm - 1) < 1e-6) return vec;
  for (let i = 0; i < vec.length; i++) vec[i] = vec[i] / norm;
  return vec;
}

/**
 * Apply the asymmetric retrieval prompt. Queries get
 * `Instruct: <instruction>\nQuery: <text>`; documents are always sent
 * bare, which is what every instruction-tuned retrieval embedder's
 * model card specifies. An empty instruction means symmetric use.
 */
export function applyRolePrompt(
  text: string,
  role: "document" | "query",
  instruction: string,
): string {
  if (role !== "query") return text;
  const instr = instruction.trim();
  if (!instr) return text;
  return `Instruct: ${instr}\nQuery: ${text}`;
}

/**
 * Pack texts into requests bounded by BOTH a count and a total size.
 *
 * `batchSize` alone is not a bound on the work a request asks for: eight
 * chunks of wildly different lengths are eight very different requests,
 * and it is the total sequence length across the batch that decides
 * whether the server's KV cache fits in VRAM. An item longer than the
 * budget still goes out alone rather than being dropped — clamping to
 * `maxInputChars` happens before this, so a lone oversized item is
 * already as small as it is going to get.
 *
 * Exported for tests.
 */
export function packBatches(
  texts: string[],
  maxCount: number,
  maxChars: number,
): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const t of texts) {
    if (
      current.length > 0 &&
      (current.length >= maxCount || size + t.length > maxChars)
    ) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(t);
    size += t.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export type RemoteProviderDeps = {
  post?: HttpPost;
  get?: HttpGet;
};

/**
 * The provider's configuration, read on every call. A function rather
 * than a value because the provider outlives a settings change: the
 * indexer and the chooser hold the provider object, and a new server
 * address or API key (which keep the store key, since they do not
 * change the vectors) must reach the next request without rebuilding
 * either of them.
 */
export type RemoteConfigSource = () => RemoteEmbeddingConfig;

class RemoteEmbeddingProviderImpl implements EmbeddingProvider {
  readonly providerKey: string;
  /**
   * Fixed for the provider's life: the width is part of the store key,
   * so a config with another width belongs to another provider.
   */
  readonly dimensions: number;

  private readonly post: HttpPost;
  private readonly get: HttpGet;
  /**
   * The cached reachability verdict and the config it was taken
   * against: a verdict about the previous server says nothing about
   * the new one.
   */
  private availability: {
    ok: boolean;
    at: number;
    cfg: RemoteEmbeddingConfig;
  } | null = null;

  constructor(
    providerKey: string,
    private readonly config: RemoteConfigSource,
    deps: RemoteProviderDeps = {},
  ) {
    this.providerKey = providerKey;
    this.dimensions = config().dimensions;
    this.post = deps.post ?? defaultHttpPost;
    this.get = deps.get ?? defaultHttpGet;
  }

  get maxInputTokens(): number {
    return this.config().maxInputTokens;
  }

  /**
   * No backend probe: the context window belongs to the server, which
   * does not advertise it over this API. The configured value is the
   * chunker's budget and the user owns it.
   */
  getMaxInputTokens(): Promise<number> {
    return Promise.resolve(this.config().maxInputTokens);
  }

  /** Nothing is downloaded into the vault — the model lives server-side. */
  getModelSizeBytes(): number {
    return 0;
  }

  /**
   * Cheap reachability check. The indexer calls this before a rebuild
   * and skips the pass when it fails, which is the behavior we want: a
   * server that is simply not running yet should postpone indexing, not
   * wipe or half-fill the store.
   *
   * Cached briefly so a per-file live-index burst does not turn into a
   * probe per file.
   */
  async isAvailable(): Promise<boolean> {
    const cfg = this.config();
    const now = Date.now();
    if (
      this.availability &&
      this.availability.cfg === cfg &&
      now - this.availability.at < AVAILABILITY_TTL_MS
    ) {
      return this.availability.ok;
    }
    let ok = false;
    try {
      const res = await this.get({
        url: resolveEndpoint(cfg.baseUrl, "models"),
        headers: authHeaders(cfg.apiKey),
        timeoutMs: AVAILABILITY_TIMEOUT_MS,
      });
      // Any HTTP answer means something is listening and reachable. A
      // 401/404 here is a config problem the embed call will report with
      // a far better message than a bare "unavailable".
      ok = res.status > 0;
    } catch (err) {
      logger.warn("remote embeddings: server unreachable", {
        providerKey: this.providerKey,
        baseUrl: cfg.baseUrl,
        error: err instanceof Error ? err.message : String(err),
      });
      ok = false;
    }
    // Only a success is cached. A failure is re-probed every time, so a
    // Retry pressed right after starting the server is not answered
    // from a verdict taken while it was still down; the only caller is
    // the start of a build, so this costs one short request per build.
    this.availability = ok ? { ok, at: Date.now(), cfg } : null;
    return ok;
  }

  async embed(
    texts: string[],
    role: "document" | "query",
  ): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    // One config for the whole call, so a settings change mid-call
    // cannot split one note's chunks across two servers or prompts.
    const cfg = this.config();

    // Clamp BEFORE prompting so the instruction prefix is never what
    // gets cut. The chunker's atomic-code-fence rule (see chunker.ts)
    // can hand us a chunk many times the chunk budget — a note that is
    // one long ```dataviewjs``` block arrives whole — and a sequence
    // that long exhausts the server's VRAM and takes the model down
    // with it. The bundled ONNX providers truncate at the tokenizer and
    // never see this; a remote server has no such contract, so the
    // ceiling has to be enforced here.
    let clamped = 0;
    const prompted = texts.map((t) => {
      const body =
        t.length > cfg.maxInputChars
          ? (clamped++, t.slice(0, cfg.maxInputChars))
          : t;
      return applyRolePrompt(body, role, cfg.queryInstruction);
    });
    if (clamped > 0) {
      logger.warn("remote embeddings: truncated oversized input", {
        providerKey: this.providerKey,
        count: clamped,
        maxInputChars: cfg.maxInputChars,
        longest: Math.max(...texts.map((t) => t.length)),
      });
    }

    const out: Float32Array[] = [];
    // Sequential batches on purpose: the server is one GPU. Parallel
    // requests do not make it finish sooner and do make it OOM.
    for (const batch of packBatches(
      prompted,
      cfg.batchSize,
      cfg.maxRequestChars,
    )) {
      const vectors = await this.embedBatch(batch, cfg);
      for (const v of vectors) {
        if (v.length !== this.dimensions) {
          throw new Error(
            `remote embeddings: model "${cfg.model}" returned ${v.length}-d vectors, but this index was built at ${this.dimensions}-d. Re-run "Test connection" in settings to re-detect the width.`,
          );
        }
        out.push(v);
      }
    }
    return out;
  }

  private async embedBatch(
    batch: string[],
    cfg: RemoteEmbeddingConfig,
  ): Promise<Float32Array[]> {
    const url = resolveEndpoint(cfg.baseUrl, "embeddings");
    const body = JSON.stringify({
      model: cfg.model,
      input: batch,
      encoding_format: "float",
    });

    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const res = await this.post({
          url,
          headers: authHeaders(cfg.apiKey),
          body,
          timeoutMs: cfg.timeoutMs,
        });
        if (res.status >= 200 && res.status < 300) {
          // A successful call is also fresh evidence of reachability.
          this.availability = { ok: true, at: Date.now(), cfg };
          return parseEmbeddingsResponse(res.text, batch.length);
        }
        const message = describeFailure(url, res);
        if (!isRetryableStatus(res.status)) throw new Error(message);
        lastError = new Error(message);
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        // A non-retryable failure was already thrown above with its
        // message; re-throw it rather than burning the retry budget on
        // a config error that will fail identically three times.
        if (
          /returned 4\d\d/.test(e.message) &&
          !/returned 429/.test(e.message)
        ) {
          throw e;
        }
        lastError = e;
      }
      if (attempt < MAX_ATTEMPTS) {
        await sleep(RETRY_BASE_DELAY_MS * attempt);
        logger.warn("remote embeddings: retrying batch", {
          providerKey: this.providerKey,
          attempt,
          error: lastError?.message,
        });
      }
    }
    throw lastError ?? new Error("remote embeddings: request failed");
  }
}

/**
 * `cfg` may be a fixed config or a source read on every call; the
 * wiring passes a source so a re-pointed server reaches indexers that
 * already exist. The width is taken once, at construction.
 */
export function createRemoteEmbeddingProvider(
  providerKey: string,
  cfg: RemoteEmbeddingConfig | RemoteConfigSource,
  deps: RemoteProviderDeps = {},
): EmbeddingProvider {
  const source: RemoteConfigSource =
    typeof cfg === "function" ? cfg : () => cfg;
  return new RemoteEmbeddingProviderImpl(providerKey, source, deps);
}

/**
 * One-shot embed of a probe string, used to discover the model's vector
 * width before any store exists. Called by the settings "Test
 * connection" button and, at plugin load, when the remote provider is
 * selected but no width has been cached yet.
 *
 * Returns the width rather than storing it: the caller owns settings.
 */
export async function probeRemoteDimensions(
  cfg: Pick<RemoteEmbeddingConfig, "baseUrl" | "model" | "apiKey">,
  opts: { timeoutMs?: number; post?: HttpPost } = {},
): Promise<number> {
  const post = opts.post ?? defaultHttpPost;
  const url = resolveEndpoint(cfg.baseUrl, "embeddings");
  const res = await post({
    url,
    headers: authHeaders(cfg.apiKey ?? ""),
    body: JSON.stringify({
      model: cfg.model,
      input: ["dimension probe"],
      encoding_format: "float",
    }),
    timeoutMs: opts.timeoutMs ?? 30_000,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(describeFailure(url, res));
  }
  const [vector] = parseEmbeddingsResponse(res.text, 1);
  return vector.length;
}

/**
 * Model ids the server currently exposes. Best-effort convenience for
 * the settings UI — a server that does not implement `/v1/models`
 * simply yields an empty list and the user types the id.
 */
export async function listRemoteModels(
  cfg: Pick<RemoteEmbeddingConfig, "baseUrl" | "apiKey">,
  opts: { timeoutMs?: number; get?: HttpGet } = {},
): Promise<string[]> {
  const get = opts.get ?? defaultHttpGet;
  const url = resolveEndpoint(cfg.baseUrl, "models");
  const res = await get({
    url,
    headers: authHeaders(cfg.apiKey ?? ""),
    timeoutMs: opts.timeoutMs ?? 10_000,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(describeFailure(url, res));
  }
  try {
    const parsed = JSON.parse(res.text) as { data?: Array<{ id?: unknown }> };
    if (!Array.isArray(parsed?.data)) return [];
    return parsed.data
      .map((m) => (typeof m?.id === "string" ? m.id : null))
      .filter((id): id is string => id !== null)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}
