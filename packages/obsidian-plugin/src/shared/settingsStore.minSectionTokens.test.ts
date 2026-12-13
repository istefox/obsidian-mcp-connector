import { describe, expect, test } from "bun:test";
import { SettingsStore } from "./settingsStore";
import { semanticSearchSettingsSchema } from "$/features/semantic-search/types";

function makePlugin(initial: Record<string, unknown> = {}) {
  let data: Record<string, unknown> = structuredClone(initial);
  return {
    plugin: {
      loadData: async () => structuredClone(data),
      saveData: async (next: unknown) => {
        data = structuredClone(next as Record<string, unknown>);
      },
    },
    snapshot: () => structuredClone(data),
  };
}

const BASE = {
  provider: "native",
  indexingMode: "live",
  unloadModelWhenIdle: true,
} as const;

describe("SettingsStore — semanticSearch.minSectionTokens (r2.1)", () => {
  test("a legacy slice without the key loads intact", async () => {
    const { plugin } = makePlugin({ semanticSearch: { ...BASE } });
    const loaded = await new SettingsStore(plugin).loadSlice("semanticSearch", {
      schema: semanticSearchSettingsSchema,
      defaults: { ...BASE },
    });
    expect(loaded).toEqual({ ...BASE });
  });

  test("a saved threshold round-trips through updateSlice", async () => {
    const { plugin, snapshot } = makePlugin({ semanticSearch: { ...BASE } });
    const store = new SettingsStore(plugin);
    await store.updateSlice("semanticSearch", (cur) => ({
      ...(cur as object),
      minSectionTokens: 8,
    }));
    expect(
      (snapshot().semanticSearch as { minSectionTokens: number })
        .minSectionTokens,
    ).toBe(8);
    const loaded = await store.loadSlice("semanticSearch", {
      schema: semanticSearchSettingsSchema,
      defaults: { ...BASE },
    });
    expect((loaded as { minSectionTokens?: number }).minSectionTokens).toBe(8);
  });

  test("a junk value in data.json does not wipe the rest of the slice", async () => {
    const { plugin } = makePlugin({
      semanticSearch: { ...BASE, provider: "auto", minSectionTokens: "abc" },
    });
    const loaded = (await new SettingsStore(plugin).loadSlice(
      "semanticSearch",
      {
        schema: semanticSearchSettingsSchema,
        defaults: { ...BASE },
      },
    )) as { provider: string };
    expect(loaded.provider).toBe("auto");
  });
});
