import { type } from "arktype";
import { lazyToolSchema } from "$/shared/lazyToolSchema";
import type { App } from "obsidian";
import { logger } from "$/shared/logger";
import { isUnderFolder, normalizeFolderEntry } from "$/shared/pathPolicy";

export const findOrphanedNotesSchema = lazyToolSchema(
  "find_orphaned_notes",
  () =>
    type({
      name: '"find_orphaned_notes"',
      arguments: {
        "exclude_folders?": type("string[]").describe(
          'Vault-relative folder prefixes whose notes are omitted from the orphan list. Default: `["templates","attachments","_archive"]`. Links FROM excluded folders still count as incoming references — they do not make a note an orphan.',
        ),
        "limit?": type("number>0").describe(
          "Max results returned (default 200).",
        ),
      },
    }).describe(
      "Returns all markdown notes that have zero incoming resolved links from any vault file. Notes in excluded folders (this tool's own `exclude_folders`, or any folder hidden vault-wide) are omitted from the output, but their outgoing links still count toward other notes' reference status.",
    ),
);

export type FindOrphanedNotesContext = {
  arguments: { exclude_folders?: string[]; limit?: number };
  app: App;
};

const DEFAULT_EXCLUDE = ["templates", "attachments", "_archive"];

export async function findOrphanedNotesHandler(
  ctx: FindOrphanedNotesContext,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const rawExcludes = ctx.arguments.exclude_folders ?? DEFAULT_EXCLUDE;
  // Shared with ADR-0020's vault-wide policy: strips a leading slash (a
  // pasted "/templates" used to match nothing, since no real path starts
  // with "/"), backslashes, repeated slashes and traversal segments, not
  // only the trailing slash this used to handle alone.
  const excludes = rawExcludes
    .map(normalizeFolderEntry)
    .filter((e): e is string => e !== undefined);

  const isExcluded = (path: string): boolean =>
    excludes.some((ex) => isUnderFolder(path, ex));

  // Build the referenced set from ALL resolvedLinks values — excludes do NOT
  // filter link sources here (ADR-0004 §Decision 2).
  const referenced = new Set<string>();
  const resolvedLinks = (
    ctx.app.metadataCache as unknown as {
      resolvedLinks: Record<string, Record<string, number>>;
    }
  ).resolvedLinks;
  for (const targets of Object.values(resolvedLinks)) {
    for (const target of Object.keys(targets)) {
      referenced.add(target);
    }
  }

  const files = ctx.app.vault.getMarkdownFiles();
  const orphans: Array<{ path: string; mtime: number; size: number }> = [];
  let scannedFiles = 0;

  for (const file of files) {
    if (isExcluded(file.path)) continue;
    scannedFiles++;
    if (referenced.has(file.path)) continue;
    const stat = (file as unknown as { stat?: { mtime: number; size: number } })
      .stat;
    if (!stat) {
      logger.warn("find_orphaned_notes: file has no stat, skipping", {
        path: file.path,
      });
      continue;
    }
    orphans.push({ path: file.path, mtime: stat.mtime, size: stat.size });
  }

  const limit = Math.min(
    1000,
    Math.max(1, Math.floor(ctx.arguments.limit ?? 200)),
  );
  const truncated = orphans.length > limit;

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          total_orphaned: orphans.length,
          scanned_files: scannedFiles,
          excluded_folders: excludes,
          ...(truncated ? { truncated: true } : {}),
          orphaned_notes: truncated ? orphans.slice(0, limit) : orphans,
        }),
      },
    ],
  };
}
