import { describe, expect, test } from "bun:test";
import { type } from "arktype";
import {
  DEFAULT_MIN_SECTION_TOKENS,
  DEFAULT_SEMANTIC_SETTINGS,
  MIN_SECTION_TOKENS_CEILING,
  MIN_SECTION_TOKENS_FLOOR,
  normalizeMinSectionTokens,
  resolveMinSectionTokens,
  semanticSearchSettingsSchema,
} from "./types";

describe("minSectionTokens — normalization (r2.1)", () => {
  test("default is 20 and bounds are 1..200", () => {
    expect(DEFAULT_MIN_SECTION_TOKENS).toBe(20);
    expect(MIN_SECTION_TOKENS_FLOOR).toBe(1);
    expect(MIN_SECTION_TOKENS_CEILING).toBe(200);
  });

  test("in-range integers pass through", () => {
    for (const n of [1, 5, 20, 100, 200]) {
      expect(normalizeMinSectionTokens(n)).toBe(n);
    }
  });

  test("out-of-range integers clamp", () => {
    expect(normalizeMinSectionTokens(0)).toBe(1);
    expect(normalizeMinSectionTokens(-7)).toBe(1);
    expect(normalizeMinSectionTokens(201)).toBe(200);
    expect(normalizeMinSectionTokens(10_000)).toBe(200);
  });

  test("anything that is not an integer falls back to 20", () => {
    for (const v of [
      undefined,
      null,
      "30",
      "",
      NaN,
      Infinity,
      -Infinity,
      12.5,
      {},
      [],
      true,
    ]) {
      expect(normalizeMinSectionTokens(v)).toBe(20);
    }
  });

  test("resolveMinSectionTokens reads a legacy slice (key absent) as 20", () => {
    expect(resolveMinSectionTokens(DEFAULT_SEMANTIC_SETTINGS)).toBe(20);
    expect(resolveMinSectionTokens(null)).toBe(20);
    expect(resolveMinSectionTokens({ minSectionTokens: 42 })).toBe(42);
    expect(resolveMinSectionTokens({ minSectionTokens: "x" })).toBe(20);
  });

  test("defaults do not carry the key (existing fixtures stay valid)", () => {
    expect("minSectionTokens" in DEFAULT_SEMANTIC_SETTINGS).toBe(false);
  });
});

describe("semanticSearchSettingsSchema — minSectionTokens", () => {
  const BASE = {
    provider: "native",
    indexingMode: "live",
    unloadModelWhenIdle: true,
  } as const;

  test("a slice without the key (legacy) is valid", () => {
    expect(semanticSearchSettingsSchema(BASE) instanceof type.errors).toBe(
      false,
    );
  });

  test("a slice with the key is valid, whatever its value", () => {
    for (const v of [20, 1, 200, 999, "x"]) {
      const out = semanticSearchSettingsSchema({
        ...BASE,
        minSectionTokens: v,
      });
      expect(out instanceof type.errors).toBe(false);
    }
  });
});
