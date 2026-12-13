import { describe, expect, test, beforeEach } from "bun:test";
import { renameHeadingHandler, renameHeadingSchema } from "./renameHeading";
import {
  mockApp,
  resetMockVault,
  setMockFile,
  setMockMetadata,
  setMockResolvedLinks,
  setMockModifyFail,
  setMockReadMutation,
} from "$/test-setup";
import { createGuardedApp } from "$/shared/guardedApp";
import { compilePolicy } from "$/shared/pathPolicy";

beforeEach(() => resetMockVault());

describe("rename_heading tool", () => {
  test("schema declares the tool name", () => {
    expect(renameHeadingSchema.schema().get("name")?.toString()).toContain(
      "rename_heading",
    );
  });

  test("returns file_not_found when source path does not resolve", async () => {
    const r = await renameHeadingHandler({
      arguments: { path: "missing.md", from: { text: "Foo" }, to: "Bar" },
      app: mockApp(),
    });
    expect(r.isError).toBe(true);
    const payload = JSON.parse(r.content[0].text);
    expect(payload.errorCode).toBe("file_not_found");
  });

  test("positive: rewrites the source heading and one backlinker", async () => {
    setMockFile("source.md", "## Old heading\nbody");
    setMockFile("back.md", "See [[source#Old heading]] please.");
    setMockMetadata("source.md", {
      headings: [{ heading: "Old heading", level: 2, line: 0 }],
    });
    setMockResolvedLinks("back.md", { "source.md": 1 });

    const r = await renameHeadingHandler({
      arguments: {
        path: "source.md",
        from: { text: "Old heading" },
        to: "New heading",
      },
      app: mockApp(),
    });
    expect(r.isError).toBeUndefined();
    const payload = JSON.parse(r.content[0].text);
    expect(payload.ok).toBe(true);
    expect(payload.updatedFiles.sort()).toEqual(["back.md", "source.md"]);
    expect(payload.linkRewriteCount).toBe(1);
  });

  test("returns heading_not_found from the walker when no heading matches", async () => {
    setMockFile("source.md", "## Other");
    setMockMetadata("source.md", {
      headings: [{ heading: "Other", level: 2, line: 0 }],
    });

    const r = await renameHeadingHandler({
      arguments: { path: "source.md", from: { text: "Missing" }, to: "X" },
      app: mockApp(),
    });
    expect(r.isError).toBe(true);
    const payload = JSON.parse(r.content[0].text);
    expect(payload.errorCode).toBe("heading_not_found");
  });

  test("returns ambiguous_heading with candidates when level is omitted and multi-match", async () => {
    setMockFile("source.md", "## Foo\n\n\n\n### Foo");
    setMockMetadata("source.md", {
      headings: [
        { heading: "Foo", level: 2, line: 0 },
        { heading: "Foo", level: 3, line: 4 },
      ],
    });

    const r = await renameHeadingHandler({
      arguments: { path: "source.md", from: { text: "Foo" }, to: "Bar" },
      app: mockApp(),
    });
    expect(r.isError).toBe(true);
    const payload = JSON.parse(r.content[0].text);
    expect(payload.errorCode).toBe("ambiguous_heading");
    expect(payload.candidates).toHaveLength(2);
    expect(payload.candidates.map((c: { level: number }) => c.level)).toEqual([
      2, 3,
    ]);
  });

  test("`from.level` disambiguates between same-text headings at different levels", async () => {
    setMockFile("source.md", "## Foo\nbody2\n\n### Foo\nbody3");
    setMockMetadata("source.md", {
      headings: [
        { heading: "Foo", level: 2, line: 0 },
        { heading: "Foo", level: 3, line: 3 },
      ],
    });

    const r = await renameHeadingHandler({
      arguments: {
        path: "source.md",
        from: { text: "Foo", level: 3 },
        to: "Bar",
      },
      app: mockApp(),
    });
    expect(r.isError).toBeUndefined();
    const payload = JSON.parse(r.content[0].text);
    expect(payload.ok).toBe(true);
  });

  test("returns heading_collision when `to` already exists at the same level", async () => {
    setMockFile("source.md", "## Old\n\n\n\n## Existing");
    setMockMetadata("source.md", {
      headings: [
        { heading: "Old", level: 2, line: 0 },
        { heading: "Existing", level: 2, line: 4 },
      ],
    });

    const r = await renameHeadingHandler({
      arguments: {
        path: "source.md",
        from: { text: "Old" },
        to: "Existing",
      },
      app: mockApp(),
    });
    expect(r.isError).toBe(true);
    const payload = JSON.parse(r.content[0].text);
    expect(payload.errorCode).toBe("heading_collision");
  });

  test("rewrites self-references inside the source file (e.g. TOC entries)", async () => {
    setMockFile(
      "source.md",
      "# Title\n[[#Old heading]] (TOC)\n\n## Old heading\nbody",
    );
    setMockMetadata("source.md", {
      headings: [
        { heading: "Title", level: 1, line: 0 },
        { heading: "Old heading", level: 2, line: 3 },
      ],
    });
    // No backlinkers in `resolvedLinks` — but the source itself has a
    // self-reference that must be rewritten.

    const r = await renameHeadingHandler({
      arguments: {
        path: "source.md",
        from: { text: "Old heading" },
        to: "New heading",
      },
      app: mockApp(),
    });
    expect(r.isError).toBeUndefined();
    const payload = JSON.parse(r.content[0].text);
    expect(payload.updatedFiles).toEqual(["source.md"]);
    expect(payload.linkRewriteCount).toBe(1); // self-ref rewrite counts
  });

  test("skips files in resolvedLinks that do not actually reference the heading", async () => {
    setMockFile("source.md", "## Old");
    setMockFile("noref.md", "I link to [[source]] without #fragment.");
    setMockMetadata("source.md", {
      headings: [{ heading: "Old", level: 2, line: 0 }],
    });
    // noref.md has a wikilink to source.md but with NO heading fragment.
    setMockResolvedLinks("noref.md", { "source.md": 1 });

    const r = await renameHeadingHandler({
      arguments: { path: "source.md", from: { text: "Old" }, to: "New" },
      app: mockApp(),
    });
    expect(r.isError).toBeUndefined();
    const payload = JSON.parse(r.content[0].text);
    // Source updated, noref.md should NOT appear in updatedFiles because
    // it had no heading-link to rewrite.
    expect(payload.updatedFiles).toEqual(["source.md"]);
    expect(payload.linkRewriteCount).toBe(0);
  });

  test("counts multiple link rewrites accurately across backlinkers", async () => {
    setMockFile("source.md", "## Target");
    setMockFile(
      "a.md",
      "Two refs: [[source#Target]] and [[source#Target|alias]].",
    );
    setMockFile("b.md", "One ref: [text](source.md#Target).");
    setMockMetadata("source.md", {
      headings: [{ heading: "Target", level: 2, line: 0 }],
    });
    setMockResolvedLinks("a.md", { "source.md": 2 });
    setMockResolvedLinks("b.md", { "source.md": 1 });

    const r = await renameHeadingHandler({
      arguments: { path: "source.md", from: { text: "Target" }, to: "Hit" },
      app: mockApp(),
    });
    expect(r.isError).toBeUndefined();
    const payload = JSON.parse(r.content[0].text);
    expect(payload.updatedFiles.sort()).toEqual(["a.md", "b.md", "source.md"]);
    expect(payload.linkRewriteCount).toBe(3);
  });

  test("RFC edge case #4 — subheading-path link rewrite via the wrapper end-to-end", async () => {
    setMockFile("source.md", "# Parent\n## Old\nbody");
    setMockFile(
      "back.md",
      "Deep ref: [[source#Parent > Old]] and shallow [[source#Old]].",
    );
    setMockMetadata("source.md", {
      headings: [
        { heading: "Parent", level: 1, line: 0 },
        { heading: "Old", level: 2, line: 1 },
      ],
    });
    setMockResolvedLinks("back.md", { "source.md": 2 });

    const r = await renameHeadingHandler({
      arguments: { path: "source.md", from: { text: "Old" }, to: "Renamed" },
      app: mockApp(),
    });
    expect(r.isError).toBeUndefined();
    const payload = JSON.parse(r.content[0].text);
    expect(payload.linkRewriteCount).toBe(2);
  });

  // ── #143 hardening: partial_failure (M2) + TOCTOU guard (H3) ──────────
  test("M2: a backlinker write failure surfaces partial_failure with both lists", async () => {
    setMockFile("source.md", "## Old\nbody");
    setMockFile("ok.md", "Ref [[source#Old]].");
    setMockFile("bad.md", "Ref [[source#Old]].");
    setMockMetadata("source.md", {
      headings: [{ heading: "Old", level: 2, line: 0 }],
    });
    setMockResolvedLinks("ok.md", { "source.md": 1 });
    setMockResolvedLinks("bad.md", { "source.md": 1 });
    setMockModifyFail("bad.md");

    const r = await renameHeadingHandler({
      arguments: { path: "source.md", from: { text: "Old" }, to: "New" },
      app: mockApp(),
    });
    expect(r.isError).toBe(true);
    const payload = JSON.parse(r.content[0].text);
    expect(payload.errorCode).toBe("partial_failure");
    expect(payload.updatedFiles.sort()).toEqual(["ok.md", "source.md"]);
    expect(payload.failedFiles.map((f: { path: string }) => f.path)).toEqual([
      "bad.md",
    ]);
  });

  test("H3: a backlinker changed between plan and apply is not clobbered (partial_failure)", async () => {
    setMockFile("source.md", "## Old\nbody");
    setMockFile("back.md", "Ref [[source#Old]].");
    setMockMetadata("source.md", {
      headings: [{ heading: "Old", level: 2, line: 0 }],
    });
    setMockResolvedLinks("back.md", { "source.md": 1 });
    // back.md is read once during planning, then mutates before apply.
    setMockReadMutation("back.md", "Concurrently edited by the user.");

    const r = await renameHeadingHandler({
      arguments: { path: "source.md", from: { text: "Old" }, to: "New" },
      app: mockApp(),
    });
    expect(r.isError).toBe(true);
    const payload = JSON.parse(r.content[0].text);
    expect(payload.errorCode).toBe("partial_failure");
    expect(payload.failedFiles.map((f: { path: string }) => f.path)).toEqual([
      "back.md",
    ]);
    // The concurrent edit must be preserved, not overwritten.
    const back = mockApp().vault.getAbstractFileByPath("back.md");
    expect(await mockApp().vault.read(back as never)).toBe(
      "Concurrently edited by the user.",
    );
  });

  test("H3: source changed between plan and apply aborts before any write", async () => {
    setMockFile("source.md", "## Old\nbody");
    setMockFile("back.md", "Ref [[source#Old]].");
    setMockMetadata("source.md", {
      headings: [{ heading: "Old", level: 2, line: 0 }],
    });
    setMockResolvedLinks("back.md", { "source.md": 1 });
    setMockReadMutation("source.md", "## Concurrently renamed\nbody");

    const r = await renameHeadingHandler({
      arguments: { path: "source.md", from: { text: "Old" }, to: "New" },
      app: mockApp(),
    });
    expect(r.isError).toBe(true);
    const payload = JSON.parse(r.content[0].text);
    expect(payload.errorCode).toBe("source_write_failed");
    // back.md untouched — abort happened before the backlinker loop.
    const back = mockApp().vault.getAbstractFileByPath("back.md");
    expect(await mockApp().vault.read(back as never)).toBe(
      "Ref [[source#Old]].",
    );
  });

  test("ADR-0020: a backlinker inside an excluded folder is skipped, not read or written", async () => {
    setMockFile("source.md", "## Old heading\nbody");
    setMockFile("Secret/back.md", "See [[source#Old heading]] please.");
    setMockFile("back2.md", "See [[source#Old heading]] too.");
    setMockMetadata("source.md", {
      headings: [{ heading: "Old heading", level: 2, line: 0 }],
    });
    setMockResolvedLinks("Secret/back.md", { "source.md": 1 });
    setMockResolvedLinks("back2.md", { "source.md": 1 });

    const app = createGuardedApp(mockApp(), () => compilePolicy(["Secret"]));
    const r = await renameHeadingHandler({
      arguments: {
        path: "source.md",
        from: { text: "Old heading" },
        to: "New heading",
      },
      app,
    });
    expect(r.isError).toBeUndefined();
    const payload = JSON.parse(r.content[0].text);
    expect(payload.ok).toBe(true);
    // Only the public backlinker is rewritten — the excluded one is never
    // discovered, so it is absent from both the file list and the count.
    expect(payload.updatedFiles.sort()).toEqual(["back2.md", "source.md"]);
    expect(payload.linkRewriteCount).toBe(1);

    // Byte-identical: not read, not written.
    const back = mockApp().vault.getAbstractFileByPath("Secret/back.md");
    expect(await mockApp().vault.read(back as never)).toBe(
      "See [[source#Old heading]] please.",
    );
  });
});

describe("rename_heading — dry_run", () => {
  test("returns the plan with per-file rewrite counts and writes nothing", async () => {
    setMockFile("source.md", "## Old heading\nbody");
    setMockFile(
      "back.md",
      "See [[source#Old heading]] and [[source#Old heading|x]].",
    );
    setMockFile("other.md", "See [[source#Old heading]].");
    setMockMetadata("source.md", {
      headings: [{ heading: "Old heading", level: 2, line: 0 }],
    });
    setMockResolvedLinks("back.md", { "source.md": 2 });
    setMockResolvedLinks("other.md", { "source.md": 1 });
    const app = mockApp();
    const r = await renameHeadingHandler({
      arguments: {
        path: "source.md",
        from: { text: "Old heading" },
        to: "New heading",
        dry_run: true,
      },
      app,
    });
    expect(r.isError).toBeUndefined();
    const data = JSON.parse(r.content[0].text);
    expect(data).toEqual({
      ok: true,
      dryRun: true,
      updatedFiles: ["source.md", "back.md", "other.md"],
      linkRewriteCount: 3,
      files: [
        { path: "source.md", headingRenamed: true, linkRewrites: 0 },
        { path: "back.md", headingRenamed: false, linkRewrites: 2 },
        { path: "other.md", headingRenamed: false, linkRewrites: 1 },
      ],
    });
    const source = app.vault.getAbstractFileByPath("source.md");
    expect(await app.vault.read(source as never)).toBe("## Old heading\nbody");
    const back = app.vault.getAbstractFileByPath("back.md");
    expect(await app.vault.read(back as never)).toContain("Old heading");
  });

  test("dry_run still fails loud on a missing heading and a collision", async () => {
    setMockFile("source.md", "## A\n## B\n");
    setMockMetadata("source.md", {
      headings: [
        { heading: "A", level: 2, line: 0 },
        { heading: "B", level: 2, line: 1 },
      ],
    });
    const missing = await renameHeadingHandler({
      arguments: {
        path: "source.md",
        from: { text: "Z" },
        to: "Q",
        dry_run: true,
      },
      app: mockApp(),
    });
    expect(JSON.parse(missing.content[0].text).errorCode).toBe(
      "heading_not_found",
    );
    const collision = await renameHeadingHandler({
      arguments: {
        path: "source.md",
        from: { text: "A" },
        to: "B",
        dry_run: true,
      },
      app: mockApp(),
    });
    expect(JSON.parse(collision.content[0].text).errorCode).toBe(
      "heading_collision",
    );
  });
});
