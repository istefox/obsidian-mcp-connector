import type { EmbeddingProvider } from "../types";
import type { PipelineFactory, PipelineLoadOpts } from "./embedder";
import { createTransformersProvider } from "./transformersProvider";

export const MULTILINGUAL_E5_MODEL_ID = "Xenova/multilingual-e5-base";

/**
 * `backend` is what the model downloader loads the model with: `"wasm"`
 * while E5 ships quantized weights (`wasmPinForDtype`, ADR-0034).
 */
export function createMultilingualE5Provider(
  pipelineFactory: PipelineFactory,
  backend?: PipelineLoadOpts["backend"],
): EmbeddingProvider {
  return createTransformersProvider({
    modelId: MULTILINGUAL_E5_MODEL_ID,
    providerKey: "multilingual-e5-base",
    dimensions: 768,
    // Model intrinsic 512-token cap; no benefit from WebGPU's larger context.
    maxInputTokensByBackend: { wasm: 512, webgpu: 512 },
    ...(backend !== undefined ? { backend } : {}),
    modelSizeBytes: 60_000_000,
    taskPrompt: (text, role) =>
      (role === "query" ? "query: " : "passage: ") + text,
    pipelineFactory,
  });
}
