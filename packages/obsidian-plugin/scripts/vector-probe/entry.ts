/**
 * What `obsidian eval` loads (#680): `require("<path>/vector-probe.cjs")`
 * inside a vault whose plugin was built with `--vector-probe`.
 *
 * A run downloads and loads several models, which outlasts one eval
 * call. `start` returns at once and `status` is polled; the report is
 * also written to disk, so a closed terminal loses nothing.
 */
import fs from "node:fs";
import {
  VECTOR_PROBE_KEY,
  type VectorProbeHook,
} from "../../src/features/semantic-search/services/vectorProbeHook";
import { formatReport } from "./formatReport";
import { runVectorProbe, type ProbeReport } from "./runVectorProbe";
import { PROBE_NOTES, PROBE_QUERIES } from "./corpus";
import { PROBE_SENTENCES } from "./sentences";

export type State = {
  phase: "running" | "done" | "failed";
  log: string[];
  report?: ProbeReport;
  text?: string;
  error?: string;
  /** The report was produced but could not be written to `out`. */
  writeError?: string;
};

const STATE_KEY = "__mcpConnectorVectorProbeRun";
const globals = globalThis as Record<string, unknown>;

type WriteFile = (path: string, data: string) => void;

/**
 * Settles a successful run. Never throws: it runs inside a `.then`
 * whose rejection nobody observes, so a failed write (bad `out` path,
 * full disk) would otherwise vanish while status() reports success.
 * The report stays readable through status() either way.
 */
export function finishRun(
  state: State,
  report: ProbeReport,
  out: string | undefined,
  writeFile: WriteFile = (path, data) => fs.writeFileSync(path, data),
): void {
  state.report = report;
  try {
    state.text = formatReport(report);
  } catch (error) {
    state.error = `could not format the report: ${errorMessage(error)}`;
    state.phase = "failed";
    return;
  }
  state.phase = "done";
  if (!out) return;
  try {
    writeFile(`${out}.txt`, state.text);
    writeFile(`${out}.json`, JSON.stringify(report, null, 2));
  } catch (error) {
    state.writeError = errorMessage(error);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type StartOptions = {
  /** Absolute path prefix: `<out>.txt` and `<out>.json` are written. */
  out?: string;
  /** Model labels to run. Absent runs every model. */
  only?: string[];
};

export function start(options: StartOptions = {}): string {
  const hook = globals[VECTOR_PROBE_KEY] as VectorProbeHook | undefined;
  if (!hook) {
    return (
      "No vector probe hook in this vault: the plugin was not built with " +
      "--vector-probe, was not reloaded after the build, or semantic search is off."
    );
  }
  const current = globals[STATE_KEY] as State | undefined;
  if (current?.phase === "running")
    return "A probe run is already in progress.";

  const state: State = { phase: "running", log: [] };
  globals[STATE_KEY] = state;
  runVectorProbe(hook, {
    sentences: PROBE_SENTENCES,
    notes: PROBE_NOTES,
    queries: PROBE_QUERIES,
    only: options.only,
    log: (line) => state.log.push(line),
  }).then(
    (report) => finishRun(state, report, options.out),
    (error: unknown) => {
      state.error = errorMessage(error);
      state.phase = "failed";
    },
  );
  return "Vector probe started. Poll status().";
}

export function status(): string {
  return formatStatus(globals[STATE_KEY] as State | undefined);
}

export function formatStatus(state: State | undefined): string {
  if (!state) return "No probe run in this session.";
  if (state.phase === "failed") return `FAILED: ${state.error}`;
  if (state.phase === "done") {
    const text = state.text ?? "";
    return state.writeError
      ? `${text}\n\nWARNING: the report files were not written: ${state.writeError}`
      : text;
  }
  return ["RUNNING", ...state.log].join("\n");
}
