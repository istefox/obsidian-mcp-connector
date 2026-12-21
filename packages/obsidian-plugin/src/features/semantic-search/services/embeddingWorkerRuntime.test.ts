import { expect, test } from "bun:test";
import type { WorkerMessage } from "./embeddingWorkerProtocol";
import {
  startEmbeddingWorker,
  type WorkerScope,
} from "./embeddingWorkerRuntime";
import { fakeLib } from "./embeddingWorkerTestKit";

test("only allocation errors carry the retry hint across the worker boundary", async () => {
  let receive!: (reply: WorkerMessage) => void;
  const scope: WorkerScope = {
    onmessage: null,
    postMessage: (reply) => {
      if (reply.type === "run-error" || reply.type === "result") receive(reply);
    },
  };
  startEmbeddingWorker(
    fakeLib((input) => {
      throw new Error(String(input));
    }),
    scope,
  );
  scope.onmessage!({
    data: {
      type: "load",
      model: "m",
      options: { device: "cpu" },
      env: { wasmPaths: "", useBrowserCache: false },
    },
  });
  const failures = [
    "WebAssembly.Memory.grow(): Unable to grow instance memory",
    "Aborted(Cannot enlarge memory arrays to size 2048)",
    "Array buffer allocation failed",
    "ort: out of memory",
  ];
  for (const [id, message] of [
    ...failures,
    "memory access out of bounds",
    "invalid shape",
  ].entries()) {
    const reply = new Promise<WorkerMessage>((resolve) => {
      receive = resolve;
    });
    scope.onmessage!({
      data: { type: "run", id, input: message, sentence: false },
    });
    expect(await reply).toEqual({
      type: "run-error",
      id,
      message,
      ...(failures.includes(message) ? { allocationFailed: true } : {}),
    });
  }
});
