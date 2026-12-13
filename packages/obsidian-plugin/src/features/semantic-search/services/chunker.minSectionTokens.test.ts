import { describe, expect, test } from "bun:test";
import { chunk, countTokens, makeChunkerForProvider } from "./chunker";
import type { EmbeddingProvider } from "../types";

const words = (n: number): string =>
  Array.from({ length: n }, (_, i) => `w${i}`).join(" ");

const tokens = (c: { text: string }[]): number[] =>
  c.map((x) => countTokens(x.text));

describe("chunker — minSectionTokens (r2.1)", () => {
  // A 10-word section is under the default 20 and over 5.
  const shortNote = `# Title\n\n${words(10)}`;

  test("default drops a section under 20 tokens, as before", async () => {
    expect(await chunk(shortNote)).toHaveLength(0);
    expect(await chunk(shortNote, { minSectionTokens: 20 })).toHaveLength(0);
  });

  test("a lower threshold keeps the same section (no short-note exception)", async () => {
    const out = await chunk(shortNote, { minSectionTokens: 5 });
    expect(out).toHaveLength(1);
  });

  test("a note with no heading and a short body follows the same rule", async () => {
    expect(await chunk(words(10), { minSectionTokens: 20 })).toHaveLength(0);
    expect(await chunk(words(10), { minSectionTokens: 5 })).toHaveLength(1);
  });

  test("default 20 output is pinned to the pre-change result, with or without the option", async () => {
    const note = `# A\n\n${words(30)}\n\n## B\n\n${words(8)}\n\n## C\n\n${words(60)}`;
    // Fixed expectation captured from the chunker before this ticket: the
    // 8-word section B is dropped, A and C survive.
    const pinned = [
      { id: "0", heading: "A", length: 114 },
      { id: "1", heading: "C", length: 235 },
    ];
    const shape = (
      cs: { id: string; heading: string | null; text: string }[],
    ) =>
      cs.map((c) => ({ id: c.id, heading: c.heading, length: c.text.length }));
    expect(shape(await chunk(note))).toEqual(pinned);
    expect(shape(await chunk(note, { minSectionTokens: 20 }))).toEqual(pinned);
  });

  test("the H3 sub-split drop site honours the threshold too", async () => {
    const note = [
      "# T",
      "",
      words(3),
      "",
      "### Small",
      "",
      words(8),
      "",
      "### Big",
      "",
      words(40),
    ].join("\n");
    const strict = await chunk(note, { maxTokens: 25, minSectionTokens: 20 });
    const loose = await chunk(note, { maxTokens: 25, minSectionTokens: 3 });
    expect(loose.length).toBeGreaterThan(strict.length);
    for (const t of tokens(strict)) expect(t).toBeGreaterThanOrEqual(20);
  });

  test("frontmatter keeps its own threshold (minTokens), unaffected", async () => {
    const note = `---\ntag: a\n---\n# T\n\n${words(30)}`;
    const withLow = await chunk(note, { minSectionTokens: 1 });
    expect(withLow.some((c) => c.id === "#frontmatter")).toBe(false);
  });

  test("legacy minTokens still controls sections when minSectionTokens is absent", async () => {
    const note = `# T\n\n${words(50)}`;
    expect(await chunk(note, { minTokens: 200 })).toHaveLength(0);
  });

  test("makeChunkerForProvider reads the threshold at call time", async () => {
    const provider = {
      getMaxInputTokens: async () => 256,
    } as unknown as EmbeddingProvider;
    let min = 20;
    const chunker = makeChunkerForProvider(provider, () => min);
    expect(await chunker(shortNote)).toHaveLength(0);
    min = 5;
    expect(await chunker(shortNote)).toHaveLength(1);
  });

  test("makeChunkerForProvider default getter is 20", async () => {
    const provider = {
      getMaxInputTokens: async () => 256,
    } as unknown as EmbeddingProvider;
    expect(await makeChunkerForProvider(provider)(shortNote)).toHaveLength(0);
  });
});
