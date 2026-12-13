import { type } from "arktype";
import { lazyToolSchema } from "$/shared/lazyToolSchema";
import { successText } from "../services/responseBuilders";
import type { McpServer } from "@modelcontextprotocol/server";
import { ToolLoadingManager } from "$/features/adaptive-tool-loading/toolLoadingManager";
import {
  isActiveFor,
  isAllowedInScope,
} from "$/features/adaptive-tool-loading/resolveToolScope";
import type { PluginDataLike, ToolScope } from "$/shared/types";
import type { RegistryLike } from "$/features/adaptive-tool-loading/types";

export const activateToolsSchema = lazyToolSchema("activate_tools", () =>
  type({
    name: '"activate_tools"',
    arguments: {
      names: type("string[]").describe(
        "Exact names of the tools to activate, in one batch.",
      ),
      "persist?": type("boolean").describe(
        "If true, write the promotions to data.json so they survive plugin reloads. Defaults to false (in-memory until the plugin reloads, available immediately).",
      ),
    },
  }).describe(
    "Promotes several inactive tools to active status in ONE call, refreshing the client's tool list once instead of once per tool. Prefer it over repeated `activate_tool` calls. Run `tool_catalog` first for the available names. With persist=true the promotions survive plugin reloads.",
  ),
);

type Outcome = "activated" | "already_active" | "not_found" | "not_allowed";

export async function activateToolsHandler({
  arguments: args,
  registry,
  plugin,
  server,
  onActivated,
  enableInRegistry,
  promoteInSession,
  scope,
  sendNotification,
  notifyToolsChanged,
}: {
  arguments: { names: string[]; persist?: boolean };
  registry: RegistryLike;
  plugin: PluginDataLike;
  server: McpServer;
  onActivated?: (toolName: string) => void;
  enableInRegistry?: (name: string) => boolean;
  /** Per-token session promotion; see activateTool.ts. */
  promoteInSession?: (tokenId: string, name: string) => void;
  /** The calling client's resolved surface; absent = global behaviour. */
  scope?: ToolScope;
  sendNotification?: (notification: {
    method: string;
    params?: Record<string, unknown>;
  }) => Promise<void>;
  /**
   * Publishes `notifications/tools/list_changed` to every open modern-era
   * `subscriptions/listen` stream (the `onToolsPromoted` fan-out). The
   * request-scoped `sendNotification` only reaches the caller's own POST
   * stream, which a conformant 2026-07-28 client does not read for this
   * notification type (issue #669). Called once, only after an activation
   * that changed the active set. Absent on the settings-UI and unit-test
   * paths.
   */
  notifyToolsChanged?: () => void;
}): Promise<{
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}> {
  const allEntries = registry.listAll();
  const byName = new Map(allEntries.map((e) => [e.name, e]));
  // Dedupe while preserving first-seen order.
  const requested = [...new Set(args.names)];

  const outcomes: Record<string, Outcome> = {};
  const activated: string[] = [];

  for (const name of requested) {
    const entry = byName.get(name);
    // Same precedence as activate_tool: the user's kill switch, then the
    // token's allowlist ceiling (neither is activatable), then whether
    // this caller already has it.
    if (!entry) {
      outcomes[name] = "not_found";
    } else if (entry.userDisabled) {
      outcomes[name] = "not_allowed";
    } else if (scope && !isAllowedInScope(scope, name)) {
      outcomes[name] = "not_allowed";
    } else if (isActiveFor(entry.enabled, name, scope)) {
      outcomes[name] = "already_active";
    } else {
      outcomes[name] = "activated";
      activated.push(name);
      onActivated?.(name);
      if (scope) {
        promoteInSession?.(scope.id, name);
      } else {
        enableInRegistry?.(name);
      }
    }
  }

  // Persist only the newly-activated tools, in a single write — into the
  // calling token's policy when there is one, so a batch from one client
  // never widens another's stored surface.
  if (args.persist === true && activated.length > 0) {
    const allNames = allEntries.map((e) => e.name);
    await new ToolLoadingManager().activateTools(
      activated,
      allNames,
      plugin,
      scope?.id,
    );
  }

  // One notification for the whole batch — the whole point of this tool.
  // Only fire when something actually changed, so a no-op batch does not
  // trigger a needless client re-list. Prefer the request-scoped sender so
  // the notification rides the POST response stream (see activateTool.ts).
  if (activated.length > 0) {
    try {
      if (sendNotification) {
        await sendNotification({ method: "notifications/tools/list_changed" });
      } else {
        await server.server.notification({
          method: "notifications/tools/list_changed",
        });
      }
    } catch {
      // Transport may not support server-initiated notifications on this
      // path. Clients pick up the change on their next tools/list request.
    }
    try {
      notifyToolsChanged?.();
    } catch {
      // Advisory; see activateTool.ts (issue #669).
    }
  }

  const summary = {
    requested: requested.length,
    activated: activated.length,
    outcomes,
    ...(args.persist === true ? { persisted: activated.length > 0 } : {}),
    note:
      activated.length > 0
        ? "Activated tools are available immediately."
        : "No changes: all requested tools were already active or unknown.",
  };

  return successText(JSON.stringify(summary));
}
