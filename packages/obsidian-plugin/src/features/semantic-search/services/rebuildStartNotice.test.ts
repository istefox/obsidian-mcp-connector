import { describe, expect, test } from "bun:test";
import { rebuildStartNotice } from "./rebuildStartNotice";

describe("rebuildStartNotice", () => {
  test("announces the rebuild when it started", async () => {
    const state = { rebuildStartRefusal: async () => null };
    expect(
      await rebuildStartNotice(
        state,
        "multilingual-e5-base",
        "Multilingual E5 base",
      ),
    ).toBe("Rebuilding index in background…");
  });

  test("names the refusal instead when the rebuild could not be recorded (#680)", async () => {
    const state = {
      rebuildStartRefusal: async () =>
        "could not record the rebuild on disk, so it did not start: EIO",
    };
    expect(
      await rebuildStartNotice(
        state,
        "multilingual-e5-base",
        "Multilingual E5 base",
      ),
    ).toBe(
      "Could not rebuild the Multilingual E5 base index: could not record the rebuild on disk, so it did not start: EIO",
    );
  });

  test("announces the rebuild when the wiring reports no pre-flight", async () => {
    expect(
      await rebuildStartNotice(
        {},
        "embedding-gemma-300m",
        "EmbeddingGemma 300M",
      ),
    ).toBe("Rebuilding index in background…");
  });
});
