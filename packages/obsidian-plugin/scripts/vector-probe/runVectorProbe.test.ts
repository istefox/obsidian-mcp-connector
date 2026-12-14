import { describe, expect, test } from "bun:test";
import type {
  PipelineFn,
  PipelineLoadOpts,
} from "../../src/features/semantic-search/services/embedder";
import type {
  VectorProbeHook,
  VectorProbeModel,
} from "../../src/features/semantic-search/services/vectorProbeHook";
import {
  fakeLib,
  fakeWorker,
} from "../../src/features/semantic-search/services/embeddingWorkerTestKit";
import { createWorkerPipelineFactory } from "../../src/features/semantic-search/services/workerPipelineFactory";
import { formatReport } from "./formatReport";
import { runVectorProbe } from "./runVectorProbe";

const SENTENCES = ["alpha", "beta", "gamma"];

/** One distinct direction per sentence, in three dimensions. */
const HEALTHY: Record<string, number[]> = {
  alpha: [1, 0, 0],
  beta: [0, 1, 0],
  gamma: [0, 0, 1],
};

type Behaviour = {
  /** Vector for a text on a backend. Default: `HEALTHY` on both. */
  vector?: (text: string, backend: "webgpu" | "wasm") => number[];
  /**
   * Vector the `sentence_embedding` readout gives. Default: the plain
   * call's vector, so only a test that needs the two apart sets it.
   */
  sentence?: (text: string, backend: "webgpu" | "wasm") => number[];
  /** Whether the WASM load comes back as a worker pipeline. */
  wasmInWorker?: boolean;
  /**
   * A worker pipeline that gave up on its workers: it keeps
   * `acceptsPriority` and answers every call on the main thread.
   */
  wasmTakeover?: boolean;
  failWebgpu?: string;
  /**
   * A factory that reroutes the load it was asked to run on WebGPU to a
   * WASM worker: what a precision rule inside the factory would do (#680).
   */
  webgpuRerouted?: boolean;
};

type Load = { model: string; opts: PipelineLoadOpts | undefined };

function fakeHook(
  models: VectorProbeModel[],
  behaviour: Behaviour = {},
  machineBackend: "webgpu" | "wasm" = "webgpu",
): {
  hook: VectorProbeHook;
  loads: Load[];
  disposed: () => number;
  /** Each call's readout and batch size, in order. */
  calls: { path: "pooled" | "sentence"; size: number }[];
} {
  const loads: Load[] = [];
  const calls: { path: "pooled" | "sentence"; size: number }[] = [];
  let disposed = 0;
  const hook: VectorProbeHook = {
    machineBackend: async () => machineBackend,
    models,
    pipelineFactory: async (model, onProgress, opts) => {
      loads.push({ model, opts });
      const backend = opts?.backend === "wasm" ? "wasm" : "webgpu";
      if (backend === "webgpu" && behaviour.failWebgpu) {
        throw new Error(behaviour.failWebgpu);
      }
      onProgress?.({ status: "done", file: `onnx/model_${backend}.onnx` });
      onProgress?.({ status: "done", file: "tokenizer.json" });
      const plain = behaviour.vector ?? ((t: string) => HEALTHY[t]!);
      const rowsFor = (texts: string[], path: "pooled" | "sentence") => {
        calls.push({ path, size: texts.length });
        const pick =
          path === "sentence" ? (behaviour.sentence ?? plain) : plain;
        const rows = texts.map((text) => pick(text, backend));
        return {
          data: new Float32Array(rows.flat()),
          dims: [rows.length, rows[0]!.length],
        };
      };
      const asTexts = (input: string | string[]) =>
        Array.isArray(input) ? input : [input];
      let ranHere = 0;
      const pipe: PipelineFn = async (input) => {
        if (behaviour.wasmTakeover) ranHere++;
        return rowsFor(asTexts(input), "pooled");
      };
      const inWorker =
        backend === "wasm"
          ? behaviour.wasmInWorker !== false
          : behaviour.webgpuRerouted === true;
      if (inWorker) {
        // The worker pipeline: the sentence readout runs over there.
        pipe.acceptsPriority = true;
        pipe.mainThreadCalls = () => ranHere;
        pipe.sentenceEmbedding = async (input) => {
          if (behaviour.wasmTakeover) ranHere++;
          return rowsFor(asTexts(input), "sentence");
        };
      } else {
        // A Transformers.js pipeline: tokenizer and model on this side.
        Object.assign(pipe, {
          tokenizer: (texts: string[]) => texts,
          model: async (texts: string[]) => {
            const out = rowsFor(texts, "sentence");
            return { sentence_embedding: out };
          },
        });
      }
      pipe.dispose = async () => {
        disposed++;
      };
      return pipe;
    },
  };
  return { hook, loads, disposed: () => disposed, calls };
}

const base = { maxInputTokens: 256, queryPrefix: "q: ", passagePrefix: "" };
const E5: VectorProbeModel = {
  ...base,
  label: "E5",
  modelId: "e5-id",
  dtype: { wasm: "q8", webgpu: "q8" },
};

describe("runVectorProbe", () => {
  test("identical vectors on both backends: ok, with the collapse index", async () => {
    const { hook, loads, disposed } = fakeHook([E5]);

    const report = await runVectorProbe(hook, { sentences: SENTENCES });

    expect(report.cases).toHaveLength(1);
    const result = report.cases[0]!;
    expect(result.verdict).toBe("ok");
    expect(result.perSentence).toEqual([1, 1, 1]);
    expect(result.minCosine).toBe(1);
    expect(result.webgpu).toMatchObject({
      thread: "main",
      dimensions: 3,
      collapse: 0,
      files: ["onnx/model_webgpu.onnx"],
    });
    expect(result.wasm).toMatchObject({ thread: "worker", collapse: 0 });
    // WebGPU with no backend override, WASM with one, same dtype on both.
    expect(loads).toEqual([
      { model: "e5-id", opts: { dtype: "q8" } },
      { model: "e5-id", opts: { dtype: "q8", backend: "wasm" } },
    ]);
    expect(disposed()).toBe(2);
  });

  test("collapsed WebGPU vectors at equal dtype: mismatch", async () => {
    const { hook } = fakeHook([E5], {
      vector: (text, backend) =>
        backend === "webgpu" ? [1, 1, 1] : HEALTHY[text]!,
    });

    const result = (await runVectorProbe(hook, { sentences: SENTENCES }))
      .cases[0]!;

    expect(result.verdict).toBe("mismatch");
    expect(result.webgpu!.collapse).toBeCloseTo(1, 6);
    expect(result.wasm!.collapse).toBe(0);
    expect(result.minCosine).toBeCloseTo(1 / Math.sqrt(3), 6);
  });

  test("NaN from WebGPU is a mismatch, not a pass", async () => {
    const { hook } = fakeHook([E5], {
      vector: (text, backend) =>
        backend === "webgpu" ? [Number.NaN, 0, 0] : HEALTHY[text]!,
    });

    const result = (await runVectorProbe(hook, { sentences: SENTENCES }))
      .cases[0]!;

    expect(result.verdict).toBe("mismatch");
    expect(result.notes).toContain("WebGPU returned NaN or Infinity");
  });

  test("a low cosine with different weights per backend is inconclusive", async () => {
    const miniLm: VectorProbeModel = { ...base, label: "MiniLM", modelId: "m" };
    const { hook, loads } = fakeHook([miniLm], {
      vector: (text, backend) =>
        backend === "webgpu" ? [1, 1, 1] : HEALTHY[text]!,
    });

    const report = await runVectorProbe(hook, { sentences: SENTENCES });

    expect(report.cases.map((c) => [c.variant, c.verdict])).toEqual([
      ["as shipped", "inconclusive"],
      ["q8 on both", "mismatch"],
      ["fp32 on both", "mismatch"],
    ]);
    // As shipped passes no dtype at all, as production does.
    expect(loads[0]!.opts).toEqual({});
    expect(loads[1]!.opts).toEqual({ backend: "wasm" });
  });

  test("a WebGPU run that came back from a worker makes the case invalid, never ok", async () => {
    // Both sides are WASM here, so the vectors agree: without the thread
    // check this would read as "q8 is fine on WebGPU" (#680).
    const { hook } = fakeHook([E5], { webgpuRerouted: true });

    const result = (await runVectorProbe(hook, { sentences: SENTENCES }))
      .cases[0]!;

    expect(result.webgpu!.thread).toBe("worker");
    expect(result.verdict).toBe("invalid");
    expect(result.perSentence).toBeUndefined();
    expect(result.notes).toEqual(["the WebGPU run came back from a worker"]);
  });

  test("the plugin's factory runs a quantized WebGPU load on WebGPU, even for a model production pins to WASM", async () => {
    // The real worker factory under a fake library. Production pins E5 to
    // WASM in its model downloader; the probe goes around the downloader,
    // and its WebGPU side has to stay a WebGPU load or the case measures
    // nothing.
    const mainLoads: (PipelineLoadOpts | undefined)[] = [];
    const lib = fakeLib((input) => {
      const texts = Array.isArray(input) ? input : [input];
      return {
        data: new Float32Array(texts.flatMap((t) => HEALTHY[t] ?? [1, 1, 1])),
        dims: [texts.length, 3],
      };
    });
    const hook: VectorProbeHook = {
      machineBackend: async () => "webgpu",
      models: [{ ...E5, backend: "wasm" }],
      pipelineFactory: createWorkerPipelineFactory({
        probe: async () => "webgpu",
        spawn: () => fakeWorker(lib),
        inner: async (_model, _onProgress, opts) => {
          mainLoads.push(opts);
          // WebGPU, broken as measured: every sentence the same vector.
          return async (input) => {
            const n = Array.isArray(input) ? input.length : 1;
            return {
              data: new Float32Array(Array(n).fill([1, 1, 1]).flat()),
              dims: [n, 3],
            };
          };
        },
      }),
    };

    const result = (await runVectorProbe(hook, { sentences: SENTENCES }))
      .cases[0]!;

    expect(mainLoads).toEqual([{ dtype: "q8" }]);
    expect(lib.loads).toEqual([{ model: "e5-id", device: "cpu", dtype: "q8" }]);
    expect(result.webgpu!.thread).toBe("main");
    expect(result.wasm!.thread).toBe("worker");
    expect(result.control).toBe(true);
    expect(result.verdict).toBe("mismatch");
  });

  test("a WASM run that landed on the main thread makes the case invalid", async () => {
    const { hook } = fakeHook([E5], { wasmInWorker: false });

    const result = (await runVectorProbe(hook, { sentences: SENTENCES }))
      .cases[0]!;

    expect(result.verdict).toBe("invalid");
    expect(result.perSentence).toBeUndefined();
    expect(result.notes).toEqual([
      "the WASM run was on the main thread, in the context WebGPU ran in",
    ]);
  });

  test("a worker pipeline that ran its calls on the main thread is not a worker run", async () => {
    // `acceptsPriority` survives the takeover: only the call count tells.
    const { hook } = fakeHook([E5], { wasmTakeover: true });

    const result = (await runVectorProbe(hook, { sentences: SENTENCES }))
      .cases[0]!;

    expect(result.wasm!.thread).toBe("main");
    expect(result.verdict).toBe("invalid");
    expect(result.notes).toEqual([
      "the WASM run was on the main thread, in the context WebGPU ran in",
    ]);
  });

  test("a sentence-embedding model is compared on that output, in its own batch size", async () => {
    const GEMMA_LIKE: VectorProbeModel = {
      ...E5,
      label: "Gemma-like",
      sentenceEmbedding: true,
      batchSize: 2,
    };
    // Mean-pooled token states collapse on WebGPU; the stored readout
    // does not. Probing the pooled path would report a false mismatch.
    const { hook, calls } = fakeHook([GEMMA_LIKE], {
      vector: (text, backend) =>
        backend === "webgpu" ? [1, 1, 1] : HEALTHY[text]!,
      sentence: (text) => HEALTHY[text]!,
    });

    const result = (await runVectorProbe(hook, { sentences: SENTENCES }))
      .cases[0]!;

    expect(result.verdict).toBe("ok");
    // Both backends, main thread and worker, read `sentence_embedding`.
    expect(calls.map((c) => c.path)).toEqual([
      "sentence",
      "sentence",
      "sentence",
      "sentence",
    ]);
    expect(calls.map((c) => c.size)).toEqual([2, 1, 2, 1]);
  });

  test("a model production mean-pools stays on the plain call, batch 8", async () => {
    const { hook, calls } = fakeHook([E5], {
      sentence: () => {
        throw new Error("E5 must not read sentence_embedding");
      },
    });

    const result = (
      await runVectorProbe(hook, {
        sentences: Array.from({ length: 9 }, (_, i) => SENTENCES[i % 3]!),
      })
    ).cases[0]!;

    expect(result.verdict).toBe("ok");
    expect(calls).toEqual([
      { path: "pooled", size: 8 },
      { path: "pooled", size: 1 },
      { path: "pooled", size: 8 },
      { path: "pooled", size: 1 },
    ]);
  });

  test("a WebGPU load that throws makes the case invalid and skips WASM", async () => {
    const { hook, loads } = fakeHook([E5], { failWebgpu: "no adapter" });

    const result = (await runVectorProbe(hook, { sentences: SENTENCES }))
      .cases[0]!;

    expect(result.verdict).toBe("invalid");
    expect(result.notes).toEqual(["WebGPU run failed: no adapter"]);
    expect(loads).toHaveLength(1);
  });

  test("embeds each sentence with the model's passage prefix", async () => {
    const seen: string[] = [];
    const { hook } = fakeHook([{ ...E5, passagePrefix: "passage: " }], {
      vector: (text) => {
        seen.push(text);
        return [1, 0, 0];
      },
    });

    await runVectorProbe(hook, { sentences: ["alpha"] });

    expect(seen).toEqual(["passage: alpha", "passage: alpha"]);
  });

  test("ranks the notes on each backend, queries with the query prefix", async () => {
    const seen: string[] = [];
    const { hook } = fakeHook([{ ...E5, passagePrefix: "p: " }], {
      vector: (text, backend) => {
        seen.push(text);
        const plain = text.replace(/^[pq]: /, "");
        // WebGPU collapses, WASM keeps the three directions apart.
        return backend === "webgpu" ? [1, 1, 1] : HEALTHY[plain]!;
      },
    });

    const result = (
      await runVectorProbe(hook, {
        sentences: ["alpha"],
        notes: [
          { id: "n-alpha", text: "alpha" },
          { id: "n-beta", text: "beta" },
        ],
        queries: [
          { text: "beta", expected: "n-beta" },
          { text: "gamma", expected: null },
        ],
      })
    ).cases[0]!;

    expect(result.wasm!.ranking).toMatchObject({
      hits: 1,
      answerable: 1,
      meanExpectedScore: 1,
      nonsenseTopScore: 0,
    });
    expect(result.webgpu!.ranking).toMatchObject({ nonsenseTopScore: 1 });
    expect(seen.slice(0, 5)).toEqual([
      "p: alpha",
      "p: alpha",
      "p: beta",
      "q: beta",
      "q: gamma",
    ]);
    const text = formatReport({
      machineBackend: "webgpu",
      sentences: 1,
      threshold: 0.99,
      cases: [result],
    });
    expect(text).toContain(
      "ranking WASM  : 1/1 expected notes first, mean expected score 1.0000, nonsense top score 0.0000",
    );
  });

  test("refuses to run where the machine did not resolve WebGPU", async () => {
    const { hook, loads } = fakeHook([E5], {}, "wasm");

    await expect(
      runVectorProbe(hook, { sentences: SENTENCES }),
    ).rejects.toThrow('this machine resolved "wasm", not webgpu');
    expect(loads).toHaveLength(0);
  });

  test("`only` selects models by label and rejects an unknown one", async () => {
    const other: VectorProbeModel = { ...E5, label: "Other", modelId: "o" };
    const { hook, loads } = fakeHook([E5, other]);

    await runVectorProbe(hook, { sentences: SENTENCES, only: ["Other"] });
    expect(loads.map((l) => l.model)).toEqual(["o", "o"]);

    await expect(
      runVectorProbe(hook, { sentences: SENTENCES, only: ["Nope"] }),
    ).rejects.toThrow("Known labels: E5, Other");
  });
});

describe("formatReport", () => {
  const GEMMA: VectorProbeModel = {
    ...E5,
    label: "Gemma",
    dtype: { wasm: "q8", webgpu: "q4" },
    backend: "wasm",
  };

  test("warns when no equal-dtype control case is a mismatch", async () => {
    const { hook } = fakeHook([GEMMA]);

    const report = await runVectorProbe(hook, { sentences: SENTENCES });
    const text = formatReport(report);

    expect(report.cases.map((c) => c.variant)).toEqual([
      "as shipped",
      "q8 on both",
      "q4 on both",
    ]);
    expect(text).toContain("Gemma [as shipped] (control:");
    expect(text).toContain("WARNING: no control case came back as a mismatch.");
  });

  test("an inconclusive as-shipped control does not silence the warning", async () => {
    // Different weights disagree as shipped; at equal dtype they agree.
    const { hook, loads } = fakeHook([GEMMA], {
      vector: (text, backend) =>
        backend === "webgpu" && loads.length === 1 ? [1, 1, 1] : HEALTHY[text]!,
    });

    const report = await runVectorProbe(hook, { sentences: SENTENCES });

    expect(report.cases.map((c) => c.verdict)).toEqual([
      "inconclusive",
      "ok",
      "ok",
    ]);
    expect(formatReport(report)).toContain(
      "WARNING: no control case came back as a mismatch.",
    );
  });

  test("no warning once a control case at equal dtype is a mismatch", async () => {
    const { hook } = fakeHook([GEMMA], {
      vector: (text, backend) =>
        backend === "webgpu" ? [1, 1, 1] : HEALTHY[text]!,
    });

    const text = formatReport(
      await runVectorProbe(hook, { sentences: SENTENCES }),
    );

    expect(text).toContain("verdict: MISMATCH");
    expect(text).not.toContain("WARNING");
  });

  test("says so when no control case ran to the end", async () => {
    const { hook } = fakeHook([GEMMA], { failWebgpu: "no adapter" });

    const text = formatReport(
      await runVectorProbe(hook, { sentences: SENTENCES }),
    );

    expect(text).toContain("WARNING: no control case ran to the end");
  });

  test("prints the numbers of a mismatch and no control warning", async () => {
    const { hook } = fakeHook([E5], {
      vector: (text, backend) =>
        backend === "webgpu" ? [1, 1, 1] : HEALTHY[text]!,
    });

    const text = formatReport(
      await runVectorProbe(hook, { sentences: SENTENCES }),
    );

    expect(text).toContain("verdict: MISMATCH");
    expect(text).toContain("cosine WebGPU vs WASM: min 0.5774, mean 0.5774");
    expect(text).toContain("collapse delta (WebGPU - WASM): 1.0000");
    expect(text).not.toContain("WARNING");
  });
});
