import { type } from "arktype";
import { lazyToolSchema } from "$/shared/lazyToolSchema";
import type { App } from "obsidian";
import { logger } from "$/shared/logger";
import { isUnderFolder, normalizeFolderEntry } from "$/shared/pathPolicy";
import { resolveLinkTarget } from "../services/resolveLinkTarget";

export const findBrokenLinksSchema = lazyToolSchema("find_broken_links", () =>
  type({
    name: '"find_broken_links"',
    arguments: {
      "exclude_folders?": type("string[]").describe(
        'Vault-relative folder prefixes to skip. Default: `["templates","attachments","_archive"]`. Override is complete (not additive): passing `["custom"]` scans templates too.',
      ),
      "scope?": type("string[]").describe(
        "Optional list of vault-relative paths or folder prefixes to limit the scan. A folder prefix matches any file under it. Omit for vault-wide scan.",
      ),
      "limit?": type("number>0").describe(
        "Max results returned (default 200).",
      ),
    },
  }).describe(
    "Scans the vault (or a scoped subset) for unresolved links (wiki-links, markdown links, embeds, frontmatter links) and returns each with source file, 1-based line, target, syntax, type and a reason (`file_not_found`, or `subpath_not_found` for a missing `#heading`/`#^block` anchor). Metadata cache only. Read-only.",
  ),
);

export type FindBrokenLinksContext = {
  arguments: { exclude_folders?: string[]; scope?: string[]; limit?: number };
  app: App;
};

const DEFAULT_EXCLUDE = ["templates", "attachments", "_archive"];

type BrokenLinkEntry = {
  source_path: string;
  line_number: number;
  link_target: string;
  display_text?: string;
  link_type: "link" | "embed" | "frontmatter";
  original: string;
  reason: "file_not_found" | "subpath_not_found";
};

type RawCacheLink = {
  link: string;
  original: string;
  displayText?: string;
  position?: { start: { line: number } };
};

export async function findBrokenLinksHandler(
  ctx: FindBrokenLinksContext,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const rawExcludes = ctx.arguments.exclude_folders ?? DEFAULT_EXCLUDE;
  // Shared with ADR-0020's vault-wide policy: strips a leading slash (a
  // pasted "/templates" used to match nothing, since no real path starts
  // with "/"), backslashes, repeated slashes and traversal segments, not
  // only the trailing slash this used to handle alone.
  const excludes = rawExcludes
    .map(normalizeFolderEntry)
    .filter((e): e is string => e !== undefined);
  const scope = ctx.arguments.scope?.map((s) => s.replace(/\/+$/, ""));

  const isExcluded = (path: string): boolean =>
    excludes.some((ex) => isUnderFolder(path, ex));

  const inScope = (path: string): boolean =>
    scope === undefined ||
    scope.some((s) => path === s || path.startsWith(s + "/"));

  const files = ctx.app.vault.getMarkdownFiles();
  const broken: BrokenLinkEntry[] = [];
  let scannedFiles = 0;

  for (const file of files) {
    if (isExcluded(file.path)) continue;
    if (!inScope(file.path)) continue;
    scannedFiles++;

    const cache = ctx.app.metadataCache.getFileCache(file);
    if (!cache) {
      logger.warn("find_broken_links: no cache for file, skipping", {
        path: file.path,
      });
      continue;
    }

    const check = (
      raw: RawCacheLink,
      kind: "link" | "embed" | "frontmatter",
    ): void => {
      // The file portion must resolve to a vault file, and any
      // `#heading`/`#^block` subpath must resolve against that file's
      // cache (see #525 — a link was previously reported resolved
      // whenever it merely started with "#", with no check that the
      // anchor existed).
      const r = resolveLinkTarget(ctx.app, raw.link, file);
      if (r.resolved) return; // resolved — not broken
      const entry: BrokenLinkEntry = {
        source_path: file.path,
        // frontmatterLinks have no position; use 0 as sentinel.
        line_number: raw.position != null ? raw.position.start.line + 1 : 0,
        link_target: raw.link,
        link_type: kind,
        original: raw.original,
        reason: r.reason,
      };
      if (raw.displayText !== undefined) entry.display_text = raw.displayText;
      broken.push(entry);
    };

    const c = cache as {
      links?: RawCacheLink[];
      embeds?: RawCacheLink[];
      frontmatterLinks?: RawCacheLink[];
    };
    for (const l of c.links ?? []) check(l, "link");
    for (const e of c.embeds ?? []) check(e, "embed");
    for (const f of c.frontmatterLinks ?? []) check(f, "frontmatter");
  }

  const limit = Math.min(
    1000,
    Math.max(1, Math.floor(ctx.arguments.limit ?? 200)),
  );
  const truncated = broken.length > limit;

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          total_broken_links: broken.length,
          scanned_files: scannedFiles,
          excluded_folders: excludes,
          ...(scope !== undefined ? { scope } : {}),
          ...(truncated ? { truncated: true } : {}),
          broken_links: truncated ? broken.slice(0, limit) : broken,
        }),
      },
    ],
  };
}
