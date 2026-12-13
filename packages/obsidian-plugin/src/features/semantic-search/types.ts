import { type } from "arktype";

/**
 * Active inference runtime. Resolved once per process by
 * `resolveBackend()` in `services/embedder.ts`.
 *
 * - `wasm`: onnxruntime-web CPU EP (non-JSEP WASM). Fallback path for
 *   hardware without `navigator.gpu` or after a failed adapter probe.
 * - `webgpu`: onnxruntime-web WebGPU EP via JSEP WASM. Faster, larger
 *   effective context windows for models that intrinsically support them.
 */
export type BackendKind = "wasm" | "webgpu";

/**
 * Embedding layer abstraction. One `EmbeddingProvider` per model;
 * the store registry and indexer are keyed on `providerKey`.
 *
 * `embed` accepts a batch and a role so providers that use asymmetric
 * task prompts (EmbeddingGemma, multilingual-e5) can apply them
 * internally without leaking the prompt format to callers.
 */
export interface EmbeddingProvider {
  readonly providerKey: string;
  readonly dimensions: number;
  /**
   * Conservative (WASM) cap. Synchronous getter for pre-resolution
   * callers (settings UI, status displays). Use `getMaxInputTokens()`
   * for the backend-resolved value.
   */
  readonly maxInputTokens: number;
  /**
   * Resolves the backend-dependent input-token cap. WebGPU providers
   * may expose a larger context here than `maxInputTokens` advertises.
   * Cached after the first call.
   */
  getMaxInputTokens(): Promise<number>;
  embed(texts: string[], role: "document" | "query"): Promise<Float32Array[]>;
  isAvailable(): Promise<boolean>;
  getModelSizeBytes(): number;
  /**
   * How many document `embed` calls the provider can run at the same
   * time, as of now: more than one only once its model is loaded in a
   * pool of workers (ADR-0036). The indexer reads it while a rebuild
   * runs and never loads a model to learn it. Absent means one.
   */
  documentConcurrency?(): number;
  /**
   * Releases the model the provider loaded (its ONNX sessions). Called
   * at teardown. Providers that own no model, such as the Smart
   * Connections bridge or the native provider over the shared embedder,
   * leave it out.
   */
  unload?(): Promise<void>;
}

/**
 * Runtime schema for the semantic-search settings block.
 *
 * `provider` values:
 *   - "native"              → always Transformers.js MiniLM (NativeProvider)
 *   - "smart-connections"   → always Smart Connections; errors if not installed
 *   - "auto"                → Smart Connections if loaded and ready, else native
 *   - "embedding-gemma"     → EmbeddingGemma 300M (~200 MB on WebGPU, ~310 MB on WASM, multilingual, 768d)
 *   - "multilingual-e5-base"→ Multilingual E5 base (~280 MB, multilingual, 768d)
 *
 * `indexingMode`: live re-embedding on file change vs.
 * 5-minute batched scan. Only meaningful when the active provider
 * is `NativeProvider` — Smart Connections owns its own indexing.
 *
 * `unloadModelWhenIdle` is the additional power saver. When true,
 * the embedder unloads the MiniLM pipeline 60s after the last call;
 * next call re-loads (cold ~1s).
 *
 * `fullSpeedWhileRebuilding` (opt-in) switches off Chromium background
 * throttling while an index rebuild runs, so a hidden or covered window
 * is not moved to the efficiency cores. Restored when the rebuild ends.
 *
 * `minSectionTokens` (optional) is the shortest section, in whitespace
 * tokens, the chunker keeps. Absent reads as 20, which is also the value
 * every index written before the setting existed was built with. Read it
 * only through `resolveMinSectionTokens`.
 */
export const semanticSearchSettingsSchema = type({
  provider:
    '"native"|"smart-connections"|"auto"|"embedding-gemma"|"multilingual-e5-base"',
  indexingMode: '"live"|"low-power"',
  unloadModelWhenIdle: "boolean",
  "fullSpeedWhileRebuilding?": "boolean",
  // `unknown`, not `number`: this slice is validated as a whole and a
  // failure resets every key (the provider included). A stray value here
  // must be normalised at read time instead (`resolveMinSectionTokens`).
  "minSectionTokens?": "unknown",
});

export type SemanticSearchSettings = typeof semanticSearchSettingsSchema.infer;

export const DEFAULT_SEMANTIC_SETTINGS: SemanticSearchSettings = {
  provider: "auto",
  indexingMode: "live",
  // Warm by default: typical usage is sporadic agent queries, where a
  // cold pipeline rebuild on every search costs more than the RAM.
  unloadModelWhenIdle: false,
  // Off: a rebuild keeps Chromium's default background throttling.
  fullSpeedWhileRebuilding: false,
};

export const DEFAULT_MIN_SECTION_TOKENS = 20;
export const MIN_SECTION_TOKENS_FLOOR = 1;
export const MIN_SECTION_TOKENS_CEILING = 200;

/**
 * Normalise a persisted or user-supplied `minSectionTokens`. Anything that
 * is not a finite integer (absent, text, NaN, a decimal) is the default;
 * an integer outside the range is clamped to it.
 */
export function normalizeMinSectionTokens(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return DEFAULT_MIN_SECTION_TOKENS;
  }
  return Math.min(
    MIN_SECTION_TOKENS_CEILING,
    Math.max(MIN_SECTION_TOKENS_FLOOR, value),
  );
}

/** The effective threshold of a settings object. */
export function resolveMinSectionTokens(
  settings: { minSectionTokens?: unknown } | null | undefined,
): number {
  return normalizeMinSectionTokens(settings?.minSectionTokens);
}

/**
 * Settings augmentation. Lives here (not in the root plugin types.ts)
 * per the .clinerules feature architecture rule: each feature owns its
 * own settings shape.
 */
declare module "obsidian" {
  interface McpToolsPluginSettings {
    semanticSearch?: SemanticSearchSettings;
  }
}
