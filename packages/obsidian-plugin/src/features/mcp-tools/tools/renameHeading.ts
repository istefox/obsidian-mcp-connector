import { type } from "arktype";
import { lazyToolSchema } from "$/shared/lazyToolSchema";
import { fsErrorMessage } from "../services/fsErrorMessage";
import { errorJson, successText } from "../services/responseBuilders";
import { TFile, type App } from "obsidian";
import { resolveTFile } from "../services/resolveTFile";

import {
  planRename,
  type HeadingCacheEntry,
  type RenameError,
  type ResolveLinkpath,
} from "../services/headingRename";
import { withVaultWriteLock } from "../services/vaultWriteLock";

export const renameHeadingSchema = lazyToolSchema("rename_heading", () =>
  type({
    name: '"rename_heading"',
    arguments: {
      path: type("string>0").describe(
        "Vault-relative path of the file containing the heading to rename.",
      ),
      from: {
        text: type("string>0").describe(
          "Exact (case-sensitive) heading text to match. Cache-derived; matching is case-sensitive, mirroring Obsidian's link resolution.",
        ),
        "level?": type("1<=number.integer<=6").describe(
          "Heading level (1-6). Optional. When omitted, ambiguity across levels surfaces as `errorCode: ambiguous_heading` with a `candidates` array.",
        ),
      },
      to: type("string>0").describe(
        "New heading text. Must not match an existing same-level heading in the file (fail-loud per `heading_collision`).",
      ),
      "dry_run?": type("boolean").describe(
        "When `true`, computes the full plan (the files that would change and how many links each would have rewritten) and writes nothing. Default `false`.",
      ),
    },
  }).describe(
    "Renames a heading in a vault file and rewrites every backlinking reference (wikilinks, markdown links, subheading paths) across the vault. Plans first, then applies atomically; `dry_run: true` returns the plan alone. Fails on a missing heading, ambiguous match or destination collision. Frontmatter aliases and hidden folders are not rewritten.",
  ),
);

export type RenameHeadingContext = {
  arguments: {
    path: string;
    from: { text: string; level?: number };
    to: string;
    dry_run?: boolean;
  };
  app: App;
};

type MockCacheShape = {
  headings?: Array<HeadingCacheEntry>;
};

function successResponse(payload: {
  ok: true;
  updatedFiles: string[];
  linkRewriteCount: number;
}): { content: Array<{ type: "text"; text: string }> } {
  return successText(JSON.stringify(payload));
}

/**
 * Find every file in the vault that has a resolved link to `sourcePath`.
 * Reads `app.metadataCache.resolvedLinks`, which is shaped as
 * `Record<linkingFile, Record<targetFile, count>>`. Excludes the source
 * file itself — self-references are handled inside the source patch.
 */
function findBacklinkerPaths(
  resolvedLinks: Record<string, Record<string, number>>,
  sourcePath: string,
): string[] {
  const out: string[] = [];
  for (const [linkingPath, targets] of Object.entries(resolvedLinks)) {
    if (linkingPath === sourcePath) continue;
    if (sourcePath in targets) out.push(linkingPath);
  }
  return out;
}

export async function renameHeadingHandler(ctx: RenameHeadingContext): Promise<{
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}> {
  // The whole plan→apply pipeline holds the vault write lock: the plan
  // is a multi-file snapshot (source + every backlinker), and the apply
  // writes the same set — another MCP write interleaving anywhere in
  // between would invalidate the plan (see vaultWriteLock.ts). The
  // per-file TOCTOU guards below still run inside vault.process to
  // cover writers the lock cannot see (the editor, sync).
  return withVaultWriteLock(() => renameHeadingLocked(ctx));
}

async function renameHeadingLocked(ctx: RenameHeadingContext): Promise<{
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}> {
  const { path, from, to } = ctx.arguments;

  // ── 1. Load source file ─────────────────────────────────────────────────
  const resolved = resolveTFile(ctx.app.vault, path);
  if (!resolved.ok) {
    return errorJson(`Source file not found: ${path}`, "file_not_found", {
      path,
    });
  }
  const sourceFile = resolved.file;

  const sourceText = await ctx.app.vault.cachedRead(sourceFile);
  const sourceCache = (ctx.app.metadataCache.getFileCache(sourceFile) ??
    {}) as MockCacheShape;
  const sourceHeadings = sourceCache.headings ?? [];

  // ── 2. Identify backlinkers + load their text ───────────────────────────
  const resolvedLinks =
    (
      ctx.app.metadataCache as unknown as {
        resolvedLinks?: Record<string, Record<string, number>>;
      }
    ).resolvedLinks ?? {};
  const backlinkerPaths = findBacklinkerPaths(resolvedLinks, path);

  const backlinkerTexts: Record<string, string> = {};
  for (const bp of backlinkerPaths) {
    const f = ctx.app.vault.getAbstractFileByPath(bp);
    if (!(f instanceof TFile)) continue; // resolvedLinks can lag behind file deletes
    try {
      backlinkerTexts[bp] = await ctx.app.vault.cachedRead(f);
    } catch {
      // Read failures during PRE-WRITE plan-building are non-fatal —
      // they surface as a partial-failure if/when we try to write.
      continue;
    }
  }

  // ── 3. Build `ResolveLinkpath` around the live metadataCache ────────────
  // `getFirstLinkpathDest` honours the vault's default linker setting
  // ("Use shortest path" / "Relative to file" / "Absolute"), so the
  // walker's link-match predicate is identical to Obsidian's at runtime.
  const resolve: ResolveLinkpath = (linkpath, fromPath) => {
    const dest = (
      ctx.app.metadataCache as unknown as {
        getFirstLinkpathDest?: (
          linkpath: string,
          sourcePath: string,
        ) => TFile | null;
      }
    ).getFirstLinkpathDest?.(linkpath, fromPath);
    return dest?.path ?? null;
  };

  // ── 4. Compute the plan ─────────────────────────────────────────────────
  const plan = planRename({
    sourcePath: path,
    sourceText,
    sourceHeadings,
    from,
    to,
    backlinkers: backlinkerTexts,
    resolve,
  });

  if ("errorCode" in plan) {
    return renameErrorToResponse(plan);
  }

  if (ctx.arguments.dry_run) {
    return successText(
      JSON.stringify({
        ok: true,
        dryRun: true,
        updatedFiles: [
          plan.source.path,
          ...plan.backlinkers.map((b) => b.path),
        ],
        linkRewriteCount: plan.linkRewriteCount,
        files: [
          { path: plan.source.path, headingRenamed: true, linkRewrites: 0 },
          ...plan.backlinkers.map((b) => ({
            path: b.path,
            headingRenamed: false,
            linkRewrites: b.rewriteCount,
          })),
        ],
      }),
    );
  }

  // ── 5. Phase-2 apply: write source, then each backlinker patch ──────────
  //
  // RFC edge case #6: two-phase commit. Phase 1 (plan computation) is
  // pure and reports collisions / ambiguity before any I/O. Phase 2
  // writes; on mid-walk failure we surface `partial_failure` with the
  // accurate list of files that did and did not get the rewrite.
  const updatedFiles: string[] = [];
  const failedFiles: Array<{ path: string; error: string }> = [];

  // Source first — if the source write fails, no backlinker has been
  // touched yet, so the file system is unchanged. TOCTOU guard: the plan
  // was built from a snapshot; if the file changed since (live editing in
  // Obsidian), abort rather than clobber the concurrent edit. The check
  // runs INSIDE vault.process so check and write are one atomic step —
  // the old cachedRead-then-modify pair left a window for exactly the
  // race it guards against.
  try {
    let sourceStale = false;
    await ctx.app.vault.process(sourceFile, (current) => {
      if (current !== sourceText) {
        sourceStale = true;
        return current;
      }
      return plan.source.newText;
    });
    if (sourceStale) {
      return errorJson(
        "Source file changed between plan and apply; aborted before any write to avoid overwriting a concurrent edit. Re-run the rename.",
        "source_write_failed",
        { path },
      );
    }
    updatedFiles.push(plan.source.path);
  } catch (e) {
    return errorJson(
      `Failed to write source file: ${fsErrorMessage(e)}`,
      "source_write_failed",
      { path },
    );
  }

  for (const bp of plan.backlinkers) {
    const f = ctx.app.vault.getAbstractFileByPath(bp.path);
    if (!(f instanceof TFile)) {
      failedFiles.push({
        path: bp.path,
        error: "Backlinker file disappeared between plan and apply.",
      });
      continue;
    }
    try {
      // TOCTOU guard: the patch was computed from the plan-phase snapshot.
      // If the file changed since, do NOT write the stale patch — surface
      // it as a failed file so the caller can re-run, not a silent
      // lost update. Check and write are one atomic vault.process step
      // (same rationale as the source write above).
      let backlinkerStale = false;
      await ctx.app.vault.process(f, (currentText) => {
        if (currentText !== backlinkerTexts[bp.path]) {
          backlinkerStale = true;
          return currentText;
        }
        return bp.newText;
      });
      if (backlinkerStale) {
        failedFiles.push({
          path: bp.path,
          error:
            "File changed between plan and apply; left untouched to avoid overwriting a concurrent edit. Re-run the rename.",
        });
        continue;
      }
      updatedFiles.push(bp.path);
    } catch (e) {
      failedFiles.push({
        path: bp.path,
        error: fsErrorMessage(e),
      });
    }
  }

  if (failedFiles.length > 0) {
    return errorJson(
      `Heading renamed but ${failedFiles.length} backlinker write(s) failed. The source file was updated; some references may still point at the old heading.`,
      "partial_failure",
      { updatedFiles, failedFiles, linkRewriteCount: plan.linkRewriteCount },
    );
  }

  return successResponse({
    ok: true,
    updatedFiles,
    linkRewriteCount: plan.linkRewriteCount,
  });
}

/**
 * Map a `planRename` error to the MCP isError response shape, preserving
 * the discriminator (`errorCode`) + payload (`candidates`, etc.) so the
 * caller can branch on it.
 */
function renameErrorToResponse(err: RenameError): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
} {
  if (err.errorCode === "ambiguous_heading") {
    return errorJson(err.message, err.errorCode, {
      candidates: err.candidates,
    });
  }
  return errorJson(err.message, err.errorCode);
}
