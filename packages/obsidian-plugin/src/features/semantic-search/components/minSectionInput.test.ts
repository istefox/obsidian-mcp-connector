import { describe, expect, test } from "bun:test";
import { parseMinSectionInput } from "./minSectionInput";

describe("parseMinSectionInput", () => {
  test.each([
    [5, 5],
    ["5", 5],
    [20, 20],
    ["20", 20],
    [0, 1],
    ["0", 1],
    [500, 200],
    ["500", 200],
    [7.6, 8],
    [-3, 1],
    [" 12 ", 12],
  ])("%p -> %p", (raw, expected) => {
    expect(parseMinSectionInput(raw)).toBe(expected);
  });

  test.each([
    [null],
    [undefined],
    [""],
    ["   "],
    [NaN],
    [Infinity],
    ["abc"],
    [{}],
  ])("%p -> null (keep the saved value)", (raw) => {
    expect(parseMinSectionInput(raw)).toBeNull();
  });
});
