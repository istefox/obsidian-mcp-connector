import { MIN_SECTION_TOKENS_CEILING, MIN_SECTION_TOKENS_FLOOR } from "../types";

/**
 * Turn what a `<input type="number">` hands back into a threshold to save.
 * Svelte's `bind:value` on a number input yields a number, or null when the
 * field is empty, so the raw value is never assumed to be a string.
 * Returns null when there is nothing usable (empty, NaN, not a number): the
 * caller then puts the saved value back. Otherwise rounds to an integer and
 * clamps to the allowed range.
 */
export function parseMinSectionInput(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  let parsed: number;
  if (typeof raw === "number") {
    parsed = raw;
  } else if (typeof raw === "string") {
    if (raw.trim() === "") return null;
    parsed = Number(raw);
  } else {
    return null;
  }
  if (!Number.isFinite(parsed)) return null;
  return Math.min(
    MIN_SECTION_TOKENS_CEILING,
    Math.max(MIN_SECTION_TOKENS_FLOOR, Math.round(parsed)),
  );
}
