import { describe, expect, test } from "bun:test";
import type McpToolsPlugin from "$/main";
import { applySettings, setup } from "./index";
import { resolveMinSectionTokens, type SemanticSearchSettings } from "./types";

function makePluginStub(initial: Record<string, unknown> = {}) {
  let storage: Record<string, unknown> = { ...initial };
  const stub = {
    async loadData() {
      return JSON.parse(JSON.stringify(storage));
    },
    async saveData(data: Record<string, unknown>) {
      storage = JSON.parse(JSON.stringify(data));
    },
  };
  return {
    plugin: stub as unknown as McpToolsPlugin,
    getStorage: () => storage,
  };
}

const BASE: SemanticSearchSettings = {
  provider: "native",
  indexingMode: "live",
  unloadModelWhenIdle: true,
};

async function stateOf(plugin: McpToolsPlugin) {
  const r = await setup(plugin);
  if (!r.success) throw new Error(r.error);
  return r.state;
}

describe("applySettings — minSectionTokens (r2.1)", () => {
  test("a saved value is normalised before it reaches data.json", async () => {
    const { plugin, getStorage } = makePluginStub();
    const state = await stateOf(plugin);
    await applySettings(plugin, state, {
      ...BASE,
      minSectionTokens: 999,
    } as SemanticSearchSettings);
    const saved = getStorage().semanticSearch as { minSectionTokens: number };
    expect(saved.minSectionTokens).toBe(200);
    expect(resolveMinSectionTokens(state.settings)).toBe(200);
  });

  test("a non-integer falls back to 20", async () => {
    const { plugin, getStorage } = makePluginStub();
    const state = await stateOf(plugin);
    await applySettings(plugin, state, {
      ...BASE,
      minSectionTokens: 2.5,
    } as SemanticSearchSettings);
    expect(
      (getStorage().semanticSearch as { minSectionTokens: number })
        .minSectionTokens,
    ).toBe(20);
  });

  test("no key supplied means no key written", async () => {
    const { plugin, getStorage } = makePluginStub();
    const state = await stateOf(plugin);
    await applySettings(plugin, state, { ...BASE });
    expect("minSectionTokens" in (getStorage().semanticSearch as object)).toBe(
      false,
    );
  });
});
