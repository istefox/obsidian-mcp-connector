import { type } from "arktype";
import { lazyToolSchema } from "$/shared/lazyToolSchema";
import { errorJson, successText } from "../services/responseBuilders";
import type { App } from "obsidian";
import { normalizeAppendBody } from "$/features/mcp-tools/services/patchHelpers";
import { withVaultWriteLock } from "$/features/mcp-tools/services/vaultWriteLock";

export const appendToActiveFileSchema = lazyToolSchema(
  "append_to_active_file",
  () =>
    type({
      name: '"append_to_active_file"',
      arguments: {
        content: type("string").describe(
          "Markdown content to append at the end of the active note.",
        ),
      },
    }).describe(
      "Appends content to the end of the currently active note. A trailing double newline is added when missing to keep the next section visually separated.",
    ),
);

export type AppendToActiveFileContext = {
  arguments: { content: string };
  app: App;
};

export async function appendToActiveFileHandler(
  ctx: AppendToActiveFileContext,
): Promise<{
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}> {
  const file = ctx.app.workspace.getActiveFile();
  if (!file) {
    return errorJson("No active file.", "no_active_file");
  }
  const normalized = normalizeAppendBody(ctx.arguments.content, "append");
  // Atomic append under the vault write lock — see vaultWriteLock.ts.
  await withVaultWriteLock(() =>
    ctx.app.vault.process(file, (existing) => existing + normalized),
  );
  return successText("OK");
}
