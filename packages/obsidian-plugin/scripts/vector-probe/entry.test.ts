import { describe, expect, test } from "bun:test";
import { finishRun, formatStatus, type State } from "./entry";
import type { ProbeReport } from "./runVectorProbe";

const report: ProbeReport = {
  machineBackend: "wasm",
  sentences: 0,
  threshold: 0.99,
  cases: [],
};

function running(): State {
  return { phase: "running", log: [] };
}

describe("finishRun", () => {
  test("writes both report files when out is set", () => {
    const written: string[] = [];
    const state = running();
    finishRun(state, report, "/tmp/probe", (path) => written.push(path));
    expect(written).toEqual(["/tmp/probe.txt", "/tmp/probe.json"]);
    expect(state.phase).toBe("done");
    expect(state.writeError).toBeUndefined();
  });

  test("a failed write does not throw and is reported by status", () => {
    const state = running();
    expect(() =>
      finishRun(state, report, "/nope/probe", () => {
        throw new Error("ENOENT: no such file or directory");
      }),
    ).not.toThrow();
    expect(state.phase).toBe("done");
    expect(state.writeError).toContain("ENOENT");
    const text = formatStatus(state);
    expect(text).toContain(state.text!);
    expect(text).toContain("WARNING: the report files were not written");
    expect(text).toContain("ENOENT");
  });

  test("without out nothing is written and status is the plain report", () => {
    const state = running();
    finishRun(state, report, undefined, () => {
      throw new Error("must not be called");
    });
    expect(formatStatus(state)).toBe(state.text!);
  });
});
