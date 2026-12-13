// See docs/architecture/ADR-0024-converge-anchor-matchers.md.
import { describe, expect, test, beforeEach } from "bun:test";
import { patchVaultFileHandler, patchVaultFileSchema } from "./patchVaultFile";
import {
  mockApp,
  resetMockVault,
  setMockFile,
  setMockMetadata,
  mockPlugin,
} from "$/test-setup";

beforeEach(() => resetMockVault());

describe("patch_vault_file tool", () => {
  test("schema declares the tool name", () => {
    expect(patchVaultFileSchema.schema().get("name")?.toString()).toContain(
      "patch_vault_file",
    );
  });

  test("patches heading on arbitrary path", async () => {
    setMockFile("Notes/x.md", "# Top\n\n## A\n\noldA\n");
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/x.md",
        operation: "append",
        targetType: "heading",
        target: "A",
        content: "newA",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/x.md");
    if (!file) throw new Error("expected file");
    const final = await app.vault.read(file as never);
    expect(final).toContain("oldA");
    expect(final).toContain("newA");
  });

  test("patches frontmatter on arbitrary path", async () => {
    setMockFile("Notes/x.md", "---\nstatus: draft\n---\n# Body");
    setMockMetadata("Notes/x.md", { frontmatter: { status: "draft" } });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/x.md",
        operation: "replace",
        targetType: "frontmatter",
        target: "status",
        content: "published",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/x.md");
    const cache = app.metadataCache.getFileCache(file as never);
    expect(cache?.frontmatter?.status).toBe("published");
  });

  test("returns error when path not found", async () => {
    const result = await patchVaultFileHandler({
      arguments: {
        path: "missing.md",
        operation: "append",
        targetType: "heading",
        target: "X",
        content: "Y",
      },
      app: mockApp(),
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/not found/i);
  });

  // ── Frontmatter regression coverage (issues #12, #13) ─────────────────

  test("issue #12: replace on array-valued frontmatter with scalar content → typed reject, file untouched", async () => {
    setMockFile("Notes/x.md", "---\ntags:\n  - alpha\n  - beta\n---\nbody\n");
    setMockMetadata("Notes/x.md", {
      frontmatter: { tags: ["alpha", "beta"] },
    });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/x.md",
        operation: "replace",
        targetType: "frontmatter",
        target: "tags",
        content: "gamma",
      },
      app,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/array/i);
    expect(result.content[0].text).toContain("tags");

    // File frontmatter must remain intact — no silent coercion to scalar.
    const file = app.vault.getAbstractFileByPath("Notes/x.md");
    const cache = app.metadataCache.getFileCache(file as never);
    expect(cache?.frontmatter?.tags).toEqual(["alpha", "beta"]);
  });

  test("replace on array-valued frontmatter with JSON array content succeeds", async () => {
    setMockFile("Notes/x.md", "---\ntags:\n  - a\n---\nbody\n");
    setMockMetadata("Notes/x.md", { frontmatter: { tags: ["a"] } });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/x.md",
        operation: "replace",
        targetType: "frontmatter",
        target: "tags",
        content: '["b","c"]',
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/x.md");
    const cache = app.metadataCache.getFileCache(file as never);
    expect(cache?.frontmatter?.tags).toEqual(["b", "c"]);
  });

  test("replace on array-valued frontmatter with JSON null clears the field", async () => {
    setMockFile("Notes/x.md", "---\ntags:\n  - a\n---\n");
    setMockMetadata("Notes/x.md", { frontmatter: { tags: ["a"] } });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/x.md",
        operation: "replace",
        targetType: "frontmatter",
        target: "tags",
        content: "null",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/x.md");
    const cache = app.metadataCache.getFileCache(file as never);
    expect(cache?.frontmatter?.tags).toBeNull();
  });

  test("issue #13: append on array-valued frontmatter with plain string pushes as element", async () => {
    setMockFile("Notes/x.md", "---\ntags:\n  - existing\n---\n");
    setMockMetadata("Notes/x.md", { frontmatter: { tags: ["existing"] } });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/x.md",
        operation: "append",
        targetType: "frontmatter",
        target: "tags",
        content: "new-tag",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/x.md");
    const cache = app.metadataCache.getFileCache(file as never);
    expect(cache?.frontmatter?.tags).toEqual(["existing", "new-tag"]);
  });

  test("issue #13: append on array-valued frontmatter with JSON scalar content pushes parsed scalar", async () => {
    setMockFile("Notes/x.md", "---\ntags:\n  - existing\n---\n");
    setMockMetadata("Notes/x.md", { frontmatter: { tags: ["existing"] } });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/x.md",
        operation: "append",
        targetType: "frontmatter",
        target: "tags",
        content: '"new-tag"',
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/x.md");
    const cache = app.metadataCache.getFileCache(file as never);
    expect(cache?.frontmatter?.tags).toEqual(["existing", "new-tag"]);
  });

  test("append on array-valued frontmatter with JSON array content spreads elements", async () => {
    setMockFile("Notes/x.md", "---\ntags:\n  - a\n---\n");
    setMockMetadata("Notes/x.md", { frontmatter: { tags: ["a"] } });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/x.md",
        operation: "append",
        targetType: "frontmatter",
        target: "tags",
        content: '["b","c"]',
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/x.md");
    const cache = app.metadataCache.getFileCache(file as never);
    expect(cache?.frontmatter?.tags).toEqual(["a", "b", "c"]);
  });

  test("prepend on array-valued frontmatter unshifts the parsed value", async () => {
    setMockFile("Notes/x.md", "---\ntags:\n  - tail\n---\n");
    setMockMetadata("Notes/x.md", { frontmatter: { tags: ["tail"] } });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/x.md",
        operation: "prepend",
        targetType: "frontmatter",
        target: "tags",
        content: '"head"',
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/x.md");
    const cache = app.metadataCache.getFileCache(file as never);
    expect(cache?.frontmatter?.tags).toEqual(["head", "tail"]);
  });

  test("append on missing frontmatter field with plain content creates the scalar", async () => {
    // existing is undefined → string-concat path → assigns content verbatim
    setMockFile("Notes/x.md", "---\n---\n");
    setMockMetadata("Notes/x.md", { frontmatter: {} });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/x.md",
        operation: "append",
        targetType: "frontmatter",
        target: "status",
        content: "draft",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/x.md");
    const cache = app.metadataCache.getFileCache(file as never);
    expect(cache?.frontmatter?.status).toBe("draft");
  });

  // ── Heading-replace blank-line preservation (issue #76) ───────────────
  //
  // Symmetric blank-line emission on the `replace` branch: both the leading
  // separator (between the heading line and the new body) and the trailing
  // separator (between the new body and the next sibling heading) are
  // re-emitted unless the content already supplies them. Matches 0.3.x
  // behaviour and the Linter-normalised shape, so that MCP-driven edits do
  // not diverge from UI-driven edits in raw view.

  test("issue #76: replace on heading section emits leading blank between heading and new body", async () => {
    setMockFile("Notes/h.md", "## A\n\nold\n\n## B\n");
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/h.md",
        operation: "replace",
        targetType: "heading",
        target: "A",
        content: "new",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/h.md");
    if (!file) throw new Error("expected file");
    const final = await app.vault.read(file as never);
    // Must keep blank lines on BOTH sides of the patched body.
    expect(final).toContain("## A\n\nnew\n\n## B");
  });

  test("issue #76: replace on heading section emits leading blank even when input has none (normalises to Linter shape)", async () => {
    setMockFile("Notes/h.md", "## A\nold\n\n## B\n");
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/h.md",
        operation: "replace",
        targetType: "heading",
        target: "A",
        content: "new",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/h.md");
    if (!file) throw new Error("expected file");
    const final = await app.vault.read(file as never);
    // Even when the input had heading and body adjacent, the replace emits
    // the Linter-correct shape — symmetric with the trailing-separator fix
    // which already normalises regardless of input shape.
    expect(final).toContain("## A\n\nnew\n\n## B");
  });

  test("issue #76: replace on heading section does NOT double-emit when content already starts with blank", async () => {
    setMockFile("Notes/h.md", "## A\n\nold\n\n## B\n");
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/h.md",
        operation: "replace",
        targetType: "heading",
        target: "A",
        content: "\nnew",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/h.md");
    if (!file) throw new Error("expected file");
    const final = await app.vault.read(file as never);
    // Caller-supplied leading newline is respected: do not produce
    // `## A\n\n\nnew` (which would render as two consecutive blanks).
    expect(final).toContain("## A\n\nnew\n\n## B");
    expect(final).not.toContain("## A\n\n\nnew");
  });

  test("regression: block target with createTargetIfMissing=false on table-located block fails loud", async () => {
    // Simulates issue #71: block id ^X exists in markdown table cell,
    // but Obsidian's metadataCache.blocks does NOT index blocks inside tables.
    // Our findBlockPositionFromCache returns null → with default
    // createTargetIfMissing=false (block-specific), we fail loud.
    setMockFile("a.md", "| col |\n| --- |\n| ^X data |\n");
    setMockMetadata("a.md", { blocks: {} });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "a.md",
        operation: "append",
        targetType: "block",
        target: "X",
        content: "boom",
      },
      app,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/block.*not found|unresolved/i);
  });
});

describe("patch_vault_file — converged heading and block targets", () => {
  test("R-01/R-03: resolves a heading target case-insensitively", async () => {
    setMockFile("Notes/case.md", "# Top\n\n## Section A\n\nold\n");
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/case.md",
        operation: "replace",
        targetType: "heading",
        target: "section a",
        createTargetIfMissing: false,
        content: "patched",
      },
      app,
    });

    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/case.md");
    if (!file) throw new Error("expected file");
    const final = await app.vault.read(file as never);
    expect(final).toContain("## Section A\n\npatched");
    expect(final).not.toContain("\nold\n");
  });

  test("R-04: explicit nested path changes only the matching ancestor branch", async () => {
    setMockFile(
      "Notes/nested.md",
      "# A\n\n## X\n\nfromA\n\n# B\n\n## X\n\nfromB\n",
    );
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/nested.md",
        operation: "replace",
        targetType: "heading",
        target: "B::X",
        createTargetIfMissing: false,
        content: "patchedB",
      },
      app,
    });

    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/nested.md");
    if (!file) throw new Error("expected file");
    const final = await app.vault.read(file as never);
    expect(final).toContain("# A\n\n## X\n\nfromA");
    expect(final).toContain("# B\n\n## X\n\npatchedB");
    expect(final).not.toContain("fromB");
  });

  test("R-05: ambiguous same-level heading errors without changing the file", async () => {
    const fixture = "# A\n\n## Notes\n\nfirst\n\n# B\n\n## Notes\n\nsecond\n";
    setMockFile("Notes/ambiguous.md", fixture);
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/ambiguous.md",
        operation: "replace",
        targetType: "heading",
        target: "Notes",
        createTargetIfMissing: false,
        content: "must-not-write",
      },
      app,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Ambiguous heading target");
    const file = app.vault.getAbstractFileByPath("Notes/ambiguous.md");
    if (!file) throw new Error("expected file");
    expect(await app.vault.read(file as never)).toBe(fixture);
  });

  test("R-05: ambiguity still errors when createTargetIfMissing is true", async () => {
    const fixture = "# A\n\n## Notes\n\nfirst\n\n# B\n\n## Notes\n\nsecond\n";
    setMockFile("Notes/ambiguous-create.md", fixture);
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/ambiguous-create.md",
        operation: "append",
        targetType: "heading",
        target: "Notes",
        createTargetIfMissing: true,
        content: "must-not-append-at-eof",
      },
      app,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Ambiguous heading target");
    const file = app.vault.getAbstractFileByPath("Notes/ambiguous-create.md");
    if (!file) throw new Error("expected file");
    expect(await app.vault.read(file as never)).toBe(fixture);
  });

  test("R-08: content fallback ignores a heading inside a fenced block", async () => {
    const fixture = "# Top\n\n```md\n## Target\ninside\n```\n";
    setMockFile("Notes/fenced-content.md", fixture);
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/fenced-content.md",
        operation: "replace",
        targetType: "heading",
        target: "Target",
        createTargetIfMissing: false,
        content: "must-not-write",
      },
      app,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Heading not found");
    const file = app.vault.getAbstractFileByPath("Notes/fenced-content.md");
    if (!file) throw new Error("expected file");
    expect(await app.vault.read(file as never)).toBe(fixture);
  });

  test("R-08: cache miss also ignores a heading inside a fenced block", async () => {
    const fixture = "# Top\n\n```md\n## Target\ninside\n```\n";
    setMockFile("Notes/fenced-cache.md", fixture);
    setMockMetadata("Notes/fenced-cache.md", {
      headings: [{ heading: "Top", level: 1, line: 0 }],
    });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/fenced-cache.md",
        operation: "replace",
        targetType: "heading",
        target: "Target",
        createTargetIfMissing: false,
        content: "must-not-write",
      },
      app,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Heading not found");
    const file = app.vault.getAbstractFileByPath("Notes/fenced-cache.md");
    if (!file) throw new Error("expected file");
    expect(await app.vault.read(file as never)).toBe(fixture);
  });

  test("R-07: stale heading cache falls back to the current content location", async () => {
    setMockFile("Notes/stale.md", "# Top\n\n## Section\n\nold\n");
    setMockMetadata("Notes/stale.md", {
      headings: [{ heading: "Section", level: 2, line: 99 }],
    });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/stale.md",
        operation: "replace",
        targetType: "heading",
        target: "Section",
        createTargetIfMissing: false,
        content: "patched-at-line-2",
      },
      app,
    });

    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/stale.md");
    if (!file) throw new Error("expected file");
    const final = await app.vault.read(file as never);
    expect(final).toContain("## Section\n\npatched-at-line-2");
    expect(final).not.toContain("\nold\n");
  });

  test("R-10: caret and bare block targets resolve identically through cache", async () => {
    const outputs: string[] = [];
    for (const [index, target] of ["abc123", "^abc123"].entries()) {
      const path = `Notes/block-cache-${index}.md`;
      setMockFile(path, "before\n\nblock body\n^abc123\n\nafter\n");
      setMockMetadata(path, {
        blocks: { abc123: { startLine: 2, endLine: 3 } },
      });
      const app = mockApp();
      const result = await patchVaultFileHandler({
        arguments: {
          path,
          operation: "replace",
          targetType: "block",
          target,
          createTargetIfMissing: false,
          content: "patched block",
        },
        app,
      });
      expect(result.isError).toBeUndefined();
      const file = app.vault.getAbstractFileByPath(path);
      if (!file) throw new Error("expected file");
      outputs.push(await app.vault.read(file as never));
    }
    expect(outputs[1]).toBe(outputs[0]);
    expect(outputs[0]).toContain("patched block");
  });

  test("R-10: caret and bare block targets resolve identically through regex fallback", async () => {
    const outputs: string[] = [];
    for (const [index, target] of ["abc123", "^abc123"].entries()) {
      const path = `Notes/block-content-${index}.md`;
      setMockFile(path, "before\n\nblock body\n^abc123\n\nafter\n");
      const app = mockApp();
      const result = await patchVaultFileHandler({
        arguments: {
          path,
          operation: "replace",
          targetType: "block",
          target,
          createTargetIfMissing: false,
          content: "patched block",
        },
        app,
      });
      expect(result.isError).toBeUndefined();
      const file = app.vault.getAbstractFileByPath(path);
      if (!file) throw new Error("expected file");
      outputs.push(await app.vault.read(file as never));
    }
    expect(outputs[1]).toBe(outputs[0]);
    expect(outputs[0]).toContain("patched block");
  });

  test("R-09: caret block target preserves table refusal and file bytes", async () => {
    const fixture =
      "## Section\n\n| Col | Data |\n| --- | --- |\n| a | b ^tablecell |\n";
    setMockFile("Notes/table-caret.md", fixture);
    setMockMetadata("Notes/table-caret.md", {
      blocks: { tablecell: { startLine: 4, endLine: 4 } },
    });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/table-caret.md",
        operation: "replace",
        targetType: "block",
        target: "^tablecell",
        createTargetIfMissing: false,
        content: "must-not-corrupt-table",
      },
      app,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(
      /markdown table or fenced code block/i,
    );
    const file = app.vault.getAbstractFileByPath("Notes/table-caret.md");
    if (!file) throw new Error("expected file");
    expect(await app.vault.read(file as never)).toBe(fixture);
  });
});

// ─── Regression rejects: 0.4.x parity with 0.3.x legacy chain ─────────────
//
// Both surfaced by folotp during the round-3 retest on the actual
// HTTP-embedded chain after the chain mis-identification was corrected
// (soak round 3, issues #80/#81 thread). See issues #80 and #81.

describe("patch_vault_file — H2-root reject (#80)", () => {
  test("#80 (mixed doc) still rejects root-orphan H2 when an H1 exists elsewhere (createTargetIfMissing=false)", async () => {
    // #139 narrowed the H2-root guard: a *mixed* document (an H1 exists
    // somewhere, but the target H2 has no H1 parent) is still ambiguous,
    // so the #80 reject is preserved here. The H1-free sub-case that #80
    // originally filed is now intentionally allowed — see the #139 tests.
    const fixture =
      "## RootHeading\n\nBody content.\n\n# Real Title\n\n## Under\n\nx\n";
    setMockFile("Notes/r1.md", fixture);
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/r1.md",
        operation: "replace",
        targetType: "heading",
        target: "RootHeading",
        createTargetIfMissing: false,
        content: "REPLACED.\n",
      },
      app,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/level-2 heading with no level-1/i);
    // File content must be unchanged.
    const file = app.vault.getAbstractFileByPath("Notes/r1.md");
    if (!file) throw new Error("expected file");
    const final = await app.vault.read(file as never);
    expect(final).toBe(fixture);
  });

  test("succeeds on H2 nested under H1 (control: not root-orphan)", async () => {
    setMockFile("Notes/r1c.md", "# Top\n\n## Sub\n\nBody.\n");
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/r1c.md",
        operation: "replace",
        targetType: "heading",
        target: "Sub",
        createTargetIfMissing: false,
        content: "REPLACED.\n",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
  });

  test("bypasses reject when createTargetIfMissing=true (default for heading)", async () => {
    setMockFile("Notes/r1b.md", "## RootHeading\n\nBody.\n");
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/r1b.md",
        operation: "replace",
        targetType: "heading",
        target: "RootHeading",
        createTargetIfMissing: true,
        content: "REPLACED.\n",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
  });

  test("#80 (mixed doc) rejects level-3 root-orphan heading symmetrically (parity)", async () => {
    setMockFile("Notes/r1d.md", "### Deep\n\nBody.\n\n# Real Title\n\nx\n");
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/r1d.md",
        operation: "replace",
        targetType: "heading",
        target: "Deep",
        createTargetIfMissing: false,
        content: "X.\n",
      },
      app,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/level-3 heading with no level-1/i);
  });

  // ── #139: B (explicit allowRootHeadings) + narrowed-A (H1-free file) ──
  test("#139 narrowed-A: entirely H1-free file → root H2 replace succeeds (createTargetIfMissing=false, no flag)", async () => {
    // folotp's #139 fixture: title via frontmatter, body starts at H2.
    const fixture =
      "---\ntitle: My Note\n---\n\n## Introduction\n\nSome content here.\n\n## Conclusion\n\nMore content.\n";
    setMockFile("Notes/h1free.md", fixture);
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/h1free.md",
        operation: "replace",
        targetType: "heading",
        target: "Introduction",
        createTargetIfMissing: false,
        content: "Updated content.\n",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/h1free.md");
    if (!file) throw new Error("expected file");
    const final = await app.vault.read(file as never);
    expect(final).toContain("Updated content.");
    expect(final).not.toContain("Some content here.");
    expect(final).toContain("## Conclusion");
    expect(final).toContain("More content.");
  });

  test("#139 B: mixed doc + allowRootHeadings:true → root-orphan H2 replace bypasses the guard", async () => {
    setMockFile(
      "Notes/optin.md",
      "## Orphan\n\nold\n\n# Real Title\n\n## Under\n\ny\n",
    );
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/optin.md",
        operation: "replace",
        targetType: "heading",
        target: "Orphan",
        createTargetIfMissing: false,
        allowRootHeadings: true,
        content: "REPLACED.\n",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/optin.md");
    if (!file) throw new Error("expected file");
    const final = await app.vault.read(file as never);
    expect(final).toContain("REPLACED.");
    expect(final).not.toContain("old");
    expect(final).toContain("# Real Title");
  });

  test("#139: mixed doc, no flag → still rejected (contract: narrowed-A does not weaken the ambiguous case)", async () => {
    setMockFile(
      "Notes/mixed.md",
      "## Orphan\n\nbody\n\n# Real Title\n\n## Under\n\nz\n",
    );
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/mixed.md",
        operation: "replace",
        targetType: "heading",
        target: "Orphan",
        createTargetIfMissing: false,
        content: "X.\n",
      },
      app,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/level-2 heading with no level-1/i);
  });
});

describe("patch_vault_file — block-in-table / fenced-code reject (#81)", () => {
  test("rejects block-in-table replace and preserves the file (folotp R2)", async () => {
    // Folotp's fixture verbatim. The metadataCache reports the block at the
    // data-row line — Obsidian newer versions do index inside-table blocks
    // (the legacy "tables aren't indexed" comment in #71 has shifted),
    // which is what made this regression surface in the first place.
    const fixture =
      "## Section\n\n| Col | Data |\n| --- | --- |\n| a   | b ^cell-id |\n";
    setMockFile("Notes/r2.md", fixture);
    setMockMetadata("Notes/r2.md", {
      blocks: {
        "cell-id": { startLine: 4, endLine: 4 },
      },
    });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/r2.md",
        operation: "replace",
        targetType: "block",
        target: "cell-id",
        createTargetIfMissing: false,
        content: "X.\n",
      },
      app,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(
      /markdown table or fenced code block/i,
    );
    // File content must be unchanged — this is the vault-safety property.
    const file = app.vault.getAbstractFileByPath("Notes/r2.md");
    if (!file) throw new Error("expected file");
    const final = await app.vault.read(file as never);
    expect(final).toBe(fixture);
  });

  test("rejects block-in-fenced-code replace symmetrically", async () => {
    const fixture = "## Section\n\n```\ncode line ^block-id\n```\n\nEnd.\n";
    setMockFile("Notes/r2f.md", fixture);
    setMockMetadata("Notes/r2f.md", {
      blocks: {
        "block-id": { startLine: 3, endLine: 3 },
      },
    });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/r2f.md",
        operation: "replace",
        targetType: "block",
        target: "block-id",
        createTargetIfMissing: false,
        content: "X.\n",
      },
      app,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(
      /markdown table or fenced code block/i,
    );
    const file = app.vault.getAbstractFileByPath("Notes/r2f.md");
    if (!file) throw new Error("expected file");
    expect(await app.vault.read(file as never)).toBe(fixture);
  });

  test("succeeds on block in normal paragraph (control)", async () => {
    setMockFile(
      "Notes/r2c.md",
      "## Section\n\nFirst paragraph.\n^my-block\n\nSecond.\n",
    );
    setMockMetadata("Notes/r2c.md", {
      blocks: {
        "my-block": { startLine: 2, endLine: 3 },
      },
    });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/r2c.md",
        operation: "replace",
        targetType: "block",
        target: "my-block",
        createTargetIfMissing: false,
        content: "REPLACED.\n",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
  });

  test("rejects symmetrically on append/prepend (gate runs before op dispatch)", async () => {
    const fixture =
      "## Section\n\n| Col | Data |\n| --- | --- |\n| a   | b ^cell-id |\n";
    setMockFile("Notes/r2a.md", fixture);
    setMockMetadata("Notes/r2a.md", {
      blocks: {
        "cell-id": { startLine: 4, endLine: 4 },
      },
    });
    const app = mockApp();
    const r = await patchVaultFileHandler({
      arguments: {
        path: "Notes/r2a.md",
        operation: "append",
        targetType: "block",
        target: "cell-id",
        createTargetIfMissing: false,
        content: "X",
      },
      app,
    });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/markdown table or fenced code block/i);
  });
});

describe("patch_vault_file — block-in-fenced-code via regex-fallback (#84)", () => {
  test("rejects #84 fixture byte-exact via regex-fallback (no cache mock)", async () => {
    // Folotp's #84 fixture verbatim. Critical: NO setMockMetadata — this
    // forces findBlockPositionFromCache to miss, exercising the regex
    // fallback findBlockReferenceInContent. That walk-back stops at blank
    // lines and captures the opening fence as startLine, which the 0.4.2
    // single-line check on isInsideTableOrFencedCode missed (because the
    // count-up-to-lineIdx loop hadn't toggled `inFence` yet at line=fence).
    // 0.4.3 fixes this via (a) helper boundary case (fence-delimiter line
    // returns true) plus (b) range check across [startLine, endLine].
    const fixture =
      '# Document\n\n## Section\n\nSome text inside.\n\n```\necho "hello"\n^block-id\n```\n\nEnd of section.\n';
    setMockFile("Notes/r84.md", fixture);
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/r84.md",
        operation: "replace",
        targetType: "block",
        target: "block-id",
        createTargetIfMissing: false,
        content: "REPLACEMENT fenced block.",
      },
      app,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(
      /markdown table or fenced code block/i,
    );
    // Vault-safety property: file untouched byte-exact.
    const file = app.vault.getAbstractFileByPath("Notes/r84.md");
    if (!file) throw new Error("expected file");
    expect(await app.vault.read(file as never)).toBe(fixture);
  });

  test("rejects on append op symmetrically (regex-fallback path)", async () => {
    const fixture = "## Section\n\n```\nx\n^id\n```\n\nEnd.\n";
    setMockFile("Notes/r84a.md", fixture);
    const app = mockApp();
    const r = await patchVaultFileHandler({
      arguments: {
        path: "Notes/r84a.md",
        operation: "append",
        targetType: "block",
        target: "id",
        createTargetIfMissing: false,
        content: "X",
      },
      app,
    });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/markdown table or fenced code block/i);
  });

  test("control: paragraph immediately before a fence still patches cleanly", async () => {
    // Regression sentinel: a block id in a normal paragraph that happens
    // to sit just before a fenced code block must still patch successfully.
    // The walk-back stops at the blank line before the fence — startLine
    // points inside the safe paragraph, not at the fence. No false-positive
    // reject from the 0.4.3 boundary extension.
    const fixture =
      "## Section\n\nFirst paragraph.\n^my-block\n\n```\ncode\n```\n";
    setMockFile("Notes/r84c.md", fixture);
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/r84c.md",
        operation: "replace",
        targetType: "block",
        target: "my-block",
        createTargetIfMissing: false,
        content: "REPLACED.\n",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath("Notes/r84c.md");
    if (!file) throw new Error("expected file");
    const final = await app.vault.read(file as never);
    expect(final).toContain("REPLACED.");
    expect(final).toContain("```");
    expect(final).toContain("code");
  });

  // ── #137: heading-branch fenced-code silent-destruction regression ────
  test("issue #137: heading replace honours fenced code with internal ## (no orphan tail)", async () => {
    const fixture = [
      "---",
      "title: fixture",
      "type: test",
      "---",
      "",
      "# Root",
      "",
      "## Section A",
      "",
      "Préambule prose.",
      "",
      "```text",
      "## Identity",
      "Bloc en mode paste.",
      "## Language",
      "Suite du bloc.",
      "```",
      "",
      "Postambule prose.",
      "",
      "## Section B",
      "",
      "Autre contenu.",
      "",
    ].join("\n");
    setMockFile("Tests/fixture-heading-fenced.md", fixture);
    const app = mockApp();
    const newBody = [
      "Nouveau corps de Section A.",
      "",
      "```text",
      "## Identity",
      "Bloc remplacé.",
      "## Language",
      "Bloc remplacé suite.",
      "```",
      "",
      "Postambule réécrit.",
      "",
    ].join("\n");
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Tests/fixture-heading-fenced.md",
        target: "Root::Section A",
        targetType: "heading",
        operation: "replace",
        targetDelimiter: "::",
        createTargetIfMissing: false,
        content: newBody,
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    const file = app.vault.getAbstractFileByPath(
      "Tests/fixture-heading-fenced.md",
    );
    if (!file) throw new Error("expected file");
    const final = await app.vault.read(file as never);

    // New body landed.
    expect(final).toContain("Nouveau corps de Section A.");
    expect(final).toContain("Bloc remplacé.");
    expect(final).toContain("Postambule réécrit.");
    // Next section intact, exactly once.
    expect(final).toContain("## Section B");
    expect(final).toContain("Autre contenu.");
    expect(final.match(/^## Section B$/gm)?.length).toBe(1);
    // The original in-fence tail must be GONE — its survival is the #137
    // silent-destruction signature (orphan headings + dangling fence).
    expect(final).not.toContain("Bloc en mode paste.");
    expect(final).not.toContain("Suite du bloc.");
    expect(final).not.toContain("Postambule prose.");
  });
});

// ── Non-markdown guard + false-success fix ──────────────────────────────
describe("patch_vault_file — non-markdown guard and change detection", () => {
  test("rejects frontmatter target on a non-markdown (.json) file", async () => {
    setMockFile("state/data.json", '{"key": "value"}');
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "state/data.json",
        operation: "replace",
        targetType: "frontmatter",
        target: "none",
        content: "x",
      },
      app,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/markdown/i);
    const file = app.vault.getAbstractFileByPath("state/data.json");
    if (!file) throw new Error("expected file");
    const final = await app.vault.read(file as never);
    expect(final).toBe('{"key": "value"}');
  });

  test("block target on a non-markdown (.json) file is exempt from the guard", async () => {
    setMockFile("state/data.json", "para one.\n^my-block\n\npara two.\n");
    setMockMetadata("state/data.json", {
      blocks: { "my-block": { startLine: 1, endLine: 1 } },
    });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "state/data.json",
        operation: "replace",
        targetType: "block",
        target: "my-block",
        createTargetIfMissing: false,
        content: "REPLACED.",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
  });

  test("frontmatter createTargetIfMissing:false + missing key returns an error, not success", async () => {
    setMockFile("Notes/x.md", "---\nstatus: draft\n---\nBody");
    setMockMetadata("Notes/x.md", { frontmatter: { status: "draft" } });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/x.md",
        operation: "replace",
        targetType: "frontmatter",
        target: "none",
        createTargetIfMissing: false,
        content: "x",
      },
      app,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/not found/i);
    const file = app.vault.getAbstractFileByPath("Notes/x.md");
    const cache = app.metadataCache.getFileCache(file as never);
    expect(cache?.frontmatter?.none).toBeUndefined();
  });

  test("frontmatter replace with a value identical to the existing one reports no change", async () => {
    setMockFile("Notes/x.md", "---\nstatus: draft\n---\nBody");
    setMockMetadata("Notes/x.md", { frontmatter: { status: "draft" } });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/x.md",
        operation: "replace",
        targetType: "frontmatter",
        target: "status",
        content: "draft",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toMatch(/no changes detected/i);
  });

  test("heading replace with content identical to the existing section reports no change", async () => {
    // Fixture chosen so the reconstructed text (heading + normalized blank
    // separators + body + next heading) is byte-identical to the original —
    // replacing "old" with "old" under the same blank-line rules is a true no-op.
    setMockFile("Notes/h.md", "## A\n\nold\n\n## B\n");
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: "Notes/h.md",
        operation: "replace",
        targetType: "heading",
        target: "A",
        content: "old",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toMatch(/no changes detected/i);
  });
});

describe("patch_vault_file — expectedContent write precondition (ADR-0019)", () => {
  const FILE = "Notes/precond.md";
  const ORIGINAL = "## A\n\nwhat the human just wrote\n\n## B\n";

  /** Reads the file back through the vault, so assertions are about disk. */
  async function readBack(app: ReturnType<typeof mockApp>): Promise<string> {
    const file = app.vault.getAbstractFileByPath(FILE);
    return await app.vault.read(file as never);
  }

  test("a stale expectation refuses AND leaves the file byte-identical", async () => {
    setMockFile(FILE, ORIGINAL);
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: FILE,
        operation: "replace",
        targetType: "heading",
        target: "A",
        content: "the agent's stale rewrite",
        expectedContent: "what the agent read ten minutes ago",
      },
      app,
    });
    expect(result.isError).toBe(true);
    // The refusal is only worth having if nothing was written.
    expect(await readBack(app)).toBe(ORIGINAL);
  });

  test("the refusal is machine-readable and names its cause", async () => {
    setMockFile(FILE, ORIGINAL);
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: FILE,
        operation: "replace",
        targetType: "heading",
        target: "A",
        content: "x",
        expectedContent: "stale",
      },
      app,
    });
    const parsed = JSON.parse(result.content[0].text) as {
      error: string;
      errorCode: string;
      targetType: string;
      target: string;
    };
    expect(parsed.errorCode).toBe("stale_precondition");
    expect(parsed.target).toBe("A");
    expect(parsed.targetType).toBe("heading");
    expect(parsed.error).toContain("get_vault_file");
  });

  test("a matching expectation writes, whitespace drift included", async () => {
    setMockFile(FILE, ORIGINAL);
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: FILE,
        operation: "replace",
        targetType: "heading",
        target: "A",
        content: "replaced",
        // Trailing spaces and CRLF: what a model round-tripping text produces.
        expectedContent: "what the human just wrote  \r\n",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    expect(await readBack(app)).toContain("replaced");
  });

  test("omitting it keeps today's behaviour exactly", async () => {
    setMockFile(FILE, ORIGINAL);
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: FILE,
        operation: "replace",
        targetType: "heading",
        target: "A",
        content: "replaced with no precondition",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    expect(await readBack(app)).toContain("replaced with no precondition");
  });

  test("append ignores it, so an additive call cannot be blocked", async () => {
    setMockFile(FILE, ORIGINAL);
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: FILE,
        operation: "append",
        targetType: "heading",
        target: "A",
        content: "appended",
        expectedContent: "deliberately wrong",
      },
      app,
    });
    expect(result.isError).toBeUndefined();
    expect(await readBack(app)).toContain("appended");
  });

  test("with requireWritePreconditions on, omitting it is refused", async () => {
    setMockFile(FILE, ORIGINAL);
    const app = mockApp();
    const plugin = mockPlugin({
      app,
      loadData: async () => ({ mcpTools: { requireWritePreconditions: true } }),
    } as never);
    const result = await patchVaultFileHandler({
      arguments: {
        path: FILE,
        operation: "replace",
        targetType: "heading",
        target: "A",
        content: "no precondition given",
      },
      app,
      plugin,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("requires a write precondition");
    expect(await readBack(app)).toBe(ORIGINAL);
  });

  test("with the setting on, a correct expectation still writes", async () => {
    setMockFile(FILE, ORIGINAL);
    const app = mockApp();
    const plugin = mockPlugin({
      app,
      loadData: async () => ({ mcpTools: { requireWritePreconditions: true } }),
    } as never);
    const result = await patchVaultFileHandler({
      arguments: {
        path: FILE,
        operation: "replace",
        targetType: "heading",
        target: "A",
        content: "allowed",
        expectedContent: "what the human just wrote",
      },
      app,
      plugin,
    });
    expect(result.isError).toBeUndefined();
    expect(await readBack(app)).toContain("allowed");
  });

  test("guards a block replace too, not only headings", async () => {
    const blockFile = "Notes/blk.md";
    const original = "## S\n\nFirst paragraph.\n^my-block\n\nSecond.\n";
    setMockFile(blockFile, original);
    setMockMetadata(blockFile, {
      blocks: { "my-block": { startLine: 2, endLine: 3 } },
    });
    const app = mockApp();
    const result = await patchVaultFileHandler({
      arguments: {
        path: blockFile,
        operation: "replace",
        targetType: "block",
        target: "my-block",
        content: "rewritten",
        expectedContent: "something that is not there",
        createTargetIfMissing: false,
      },
      app,
    });
    expect(result.isError).toBe(true);
    const file = app.vault.getAbstractFileByPath(blockFile);
    expect(await app.vault.read(file as never)).toBe(original);
  });
});
