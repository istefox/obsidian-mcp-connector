import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type {
  McpServer,
  Result,
  ToolAnnotations,
} from "@modelcontextprotocol/server";
import { ArkError, type, type Type } from "arktype";
import { formatMcpError } from "./formatMcpError";
import { errorJson } from "$/features/mcp-tools/services/responseBuilders";
import { logger } from "$/shared";
import { scrubArgumentValues } from "$/shared/log/redact";
import { isActiveFor } from "$/features/adaptive-tool-loading/resolveToolScope";
import type { ToolScope } from "$/shared/types";
import {
  isLazyToolSchema,
  lazyToolSchema,
  type LazyToolSchema,
} from "$/shared/lazyToolSchema";

interface HandlerContext {
  server: McpServer;
  /**
   * SDK-provided notification sender, bound to the current request so the
   * message carries its `relatedRequestId` and is delivered on the POST
   * response stream (see mcpServer.ts). Optional: absent for callers that
   * don't thread it, in which case handlers fall back to a raw
   * server-initiated notification.
   */
  sendNotification?: (notification: {
    method: string;
    params?: Record<string, unknown>;
  }) => Promise<void>;
  /**
   * The calling client's already-resolved tool surface (ADR-0014 §3).
   * Optional: absent means "no per-client filtering", i.e. the global
   * surface every caller saw before per-token profiles existed. The
   * registry reads it for its own dispatch gate and forwards the whole
   * context to handlers, which is how the meta-tools reach their caller's
   * policy without a second plumbing path.
   */
  scope?: ToolScope;
  /**
   * Tools refused for this request because a folder-exclusion policy is
   * in force, mapped to the reason each cannot be constrained
   * (ADR-0020 §D9). Absent means no policy, or none of these tools.
   *
   * A resolved decision, exactly like `scope` above: the registry is
   * handed the answer rather than the inputs. mcp-transport does not
   * import mcp-tools — the composition root owns that join, which is
   * why the tool names and their reasons never appear in this file.
   */
  refusedTools?: ReadonlyMap<string, string>;
  /**
   * Whether THIS caller declared `io.modelcontextprotocol/ui` extension
   * support (R-09, ADR-0023 D9). `true`/`false` on the modern
   * (2026-07-28) era, read from `ctx.mcpReq.envelope`'s
   * `CLIENT_CAPABILITIES_META_KEY` entry at the mcpServer.ts dispatch call
   * site — the SDK's own per-request signal (`Server._inputRequestCapabilityView`'s
   * documented idiom), not a project-invented one. `undefined` on the
   * legacy era, where no per-request capability signal exists at all
   * (stateless, POST-only, no `initialize` state survives to a later
   * request) — undefined must NOT be read as "declared: false"; it means
   * "no signal", and the legacy era's unconditional attach depends on that
   * distinction.
   *
   * Populated at the `tools/call` dispatch site in mcpServer.ts and read by
   * `search_vault_simple` / `search_vault_smart`, the only two tools that
   * carry a `ui://` payload. Every other tool ignores it.
   */
  hasUiCapability?: boolean;
}

/** One `tools/list` entry, as served on the wire. */
type ToolListEntry = {
  name: string;
  /**
   * Human-readable display name (MCP `Tool.title`, spec 2025-06-18). Set
   * on the tools whose MCP Apps view a host labels: ext-apps hosts fall
   * back to `name` when it is absent, so a frame reads `search_vault_smart`.
   */
  title?: string;
  description: string | undefined;
  inputSchema: Record<string, unknown>;
  annotations?: ToolAnnotations;
  outputSchema?: Record<string, unknown>;
  /**
   * Free-form per-tool metadata, a first-class optional field of the
   * MCP `Tool` schema. Carries the MCP Apps pointer
   * (`_meta.ui.resourceUri`); a client that does not read it ignores it.
   */
  _meta?: Record<string, unknown>;
};

/** What `coerceBooleanParams` needs to know about a schema's arguments. */
type ArgumentKeys = {
  declared: ReadonlySet<string>;
  booleans: ReadonlySet<string>;
  /** The arguments node's ArkType expression, for the refusal message. */
  expression: string;
};

/** Per-call shaping of a `list()` result. */
export type ListOptions = {
  /**
   * `_meta` keys to leave off every entry served by this call, with the
   * `_meta` field itself dropped once nothing is left in it. A read-time
   * transform over the memoized entries (ADR-0023 D8), never a mutation
   * of `metaByName`: the MCP Apps off switch (discussion #543) uses it to
   * hide the `ui://` pointer from one caller while the registry's own
   * record of it stays intact for the next.
   */
  withoutMeta?: readonly string[];
};

/** `entry` without the named `_meta` keys; the same object when nothing changes. */
function withoutMetaKeys(
  entry: ToolListEntry,
  keys: readonly string[],
): ToolListEntry {
  if (!entry._meta || !keys.some((k) => k in entry._meta!)) return entry;
  const { _meta, ...rest } = entry;
  const kept = Object.fromEntries(
    Object.entries(_meta).filter(([k]) => !keys.includes(k)),
  );
  return Object.keys(kept).length > 0 ? { ...rest, _meta: kept } : rest;
}

/**
 * Ensure an MCP tool's `inputSchema` always carries an explicit
 * `properties` key (even when empty) and a well-formed
 * `additionalProperties` value. Some non-Claude MCP clients —
 * notably Letta Cloud and several OpenAI-compatible bridges — reject
 * tool schemas that omit `properties`, or that set
 * `additionalProperties: {}` (an empty-object schema, semantically
 * equivalent to `true` but not accepted by strict validators).
 *
 * This is defense in depth on top of the per-feature fix of using
 * empty-object literals instead of `Record<string, unknown>`: if a
 * future contributor reintroduces an open-record argument schema,
 * the wrapper still yields a well-formed output for strict clients.
 *
 * Exported so it can be unit-tested without instantiating the whole
 * ToolRegistry.
 *
 * See issues #63 (Letta Cloud) and #77 (openai-codex).
 */
/**
 * ArkType propagates a union's `.describe()` text onto every branch, so
 * the generated JSON Schema carries the same description once per
 * `anyOf` member on top of the property-level copy — a 5-way enum pays
 * for its description six times. Strip member descriptions that
 * duplicate the parent's, and hoist a description shared by every
 * member when the parent has none. Wire-size optimization only
 * (~19% of tools/list bytes measured at 0.15.6); no semantic change.
 */
function dedupeUnionDescriptions(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) dedupeUnionDescriptions(item);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const obj = node as Record<string, unknown>;

  if (Array.isArray(obj.anyOf)) {
    const members = obj.anyOf.filter(
      (m): m is Record<string, unknown> => typeof m === "object" && m !== null,
    );
    if (typeof obj.description === "string") {
      for (const m of members) {
        if (m.description === obj.description) delete m.description;
      }
    } else {
      const descriptions = new Set(members.map((m) => m.description));
      if (descriptions.size === 1) {
        const [shared] = descriptions;
        if (typeof shared === "string") {
          obj.description = shared;
          for (const m of members) delete m.description;
        }
      }
    }
  }

  for (const value of Object.values(obj)) dedupeUnionDescriptions(value);
}

/**
 * Collapse `anyOf` shapes that carry no information beyond a simpler
 * equivalent (ADR-0023 D6, R-06):
 *
 * - a **single-member** `anyOf` is the wrapper itself, not a union — ArkType
 *   emits `{"anyOf":[{"type":"boolean"}]}` for an optional boolean, which
 *   12 parameters across the registry pay for (`search_and_replace`'s
 *   `dry_run` among them, the shape named in issue #508). The member's keys
 *   are merged into the parent, with the parent's own keys winning: a
 *   description hoisted by `dedupeUnionDescriptions` must survive.
 * - an `anyOf` whose members are **all `const`** is an `enum`, spelled the
 *   long way. Member order is preserved.
 *
 * A genuine multi-member, non-const union is left exactly as it is. Runs
 * after `dedupeUnionDescriptions` so a hoisted description is never stranded
 * on a member about to disappear.
 */
function simplifyAnyOfNodes(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) simplifyAnyOfNodes(item);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const obj = node as Record<string, unknown>;

  // Depth-first: simplify members before deciding what this node is, so a
  // nested wrapper cannot survive inside a member we are about to hoist.
  for (const value of Object.values(obj)) simplifyAnyOfNodes(value);

  if (!Array.isArray(obj.anyOf) || obj.anyOf.length === 0) return;
  const members: unknown[] = obj.anyOf;

  if (members.length === 1) {
    const only = members[0];
    if (typeof only === "object" && only !== null && !Array.isArray(only)) {
      delete obj.anyOf;
      for (const [key, value] of Object.entries(only)) {
        if (!(key in obj)) obj[key] = value;
      }
    }
    return;
  }

  // `const` must be the member's ONLY key: a member carrying sibling
  // metadata (a description that did not dedupe away, a title) has no place
  // in a flat `enum`, and collapsing it would drop that metadata silently.
  const isConstUnion = members.every(
    (m): m is Record<string, unknown> =>
      typeof m === "object" &&
      m !== null &&
      !Array.isArray(m) &&
      "const" in m &&
      Object.keys(m).length === 1,
  );
  if (isConstUnion) {
    obj.enum = members.map((m) => m.const);
    delete obj.anyOf;
  }
}

/**
 * ArkType's `string.base64` emits the full RFC 4648 grammar as a JSON
 * Schema `pattern` — group-of-four repetition plus both padding tails:
 *
 *   ^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$
 *
 * 64 characters, advertised on every `tools/list`, to say something a
 * caller cannot act on: a client that would emit a wrongly-padded
 * base64 string is not going to be saved by reading the padding rule.
 * The advertised form is replaced with the alphabet assertion, which is
 * what a caller actually reads it for (ADR-0023 D8, R-08).
 *
 * **This does not weaken validation, because it is not the validator.**
 * Validation is layered and both layers are untouched: the ArkType
 * `string.base64` check still runs at `schema.assert()` in `dispatch()`,
 * before any handler, rejecting a bad alphabet *and* bad padding; and
 * `createVaultBinaryFile`'s handler catches an `atob()` decode failure
 * on top of that. Only the advertised description of the constraint is
 * shortened — the enforcement of it is elsewhere and unchanged.
 */
const ARKTYPE_BASE64_PATTERN =
  "^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$";

/** The advertised replacement: base64 alphabet, padding included. */
const SIMPLIFIED_BASE64_PATTERN = "^[A-Za-z0-9+/]*={0,2}$";

function simplifyBase64Pattern(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) simplifyBase64Pattern(item);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const obj = node as Record<string, unknown>;

  if (obj.pattern === ARKTYPE_BASE64_PATTERN) {
    obj.pattern = SIMPLIFIED_BASE64_PATTERN;
  }

  for (const value of Object.values(obj)) simplifyBase64Pattern(value);
}

export function normalizeInputSchema(
  jsonSchema: unknown,
): Record<string, unknown> {
  // Accept any JSON-schema-shaped value; fall back to an empty object
  // schema if the input is somehow not an object (should not happen
  // with ArkType, but we refuse to crash on malformed data).
  const base =
    typeof jsonSchema === "object" && jsonSchema !== null
      ? (jsonSchema as Record<string, unknown>)
      : { type: "object" };

  // Deep clone: dedupeUnionDescriptions mutates nested nodes, and the
  // caller's object must stay untouched.
  const result: Record<string, unknown> = structuredClone(base);

  dedupeUnionDescriptions(result);
  // Strictly after the dedupe above: it may hoist a description onto a
  // parent whose `anyOf` this pass then removes (ADR-0023 D6).
  simplifyAnyOfNodes(result);
  // Order-independent of the two above — it matches on `pattern`, which
  // neither of them reads or writes (ADR-0023 D8).
  simplifyBase64Pattern(result);

  // Force-set `type: "object"` if missing — MCP inputSchema must be an
  // object type by protocol.
  if (!("type" in result)) {
    result.type = "object";
  }

  // Guarantee `properties` is present, defaulting to an empty object
  // for no-arg tools (issue #77).
  if (!("properties" in result)) {
    result.properties = {};
  }

  // Strip `additionalProperties: {}` — an empty-object schema is
  // semantically equivalent to `additionalProperties: true` but is
  // rejected by strict validators such as Letta Cloud (issue #63).
  // `true`, `false`, and genuine sub-schemas are left untouched.
  const ap = result.additionalProperties;
  if (
    ap !== undefined &&
    typeof ap === "object" &&
    ap !== null &&
    Object.keys(ap).length === 0
  ) {
    delete result.additionalProperties;
  }

  return result;
}

/**
 * Annotation fields dropped from the wire entry when their value equals
 * the MCP spec default for an ABSENT field (ADR-0023 R-08, D8).
 *
 * Only `destructiveHint` is listed, and that is deliberate — D8's
 * "one deliberate exception" paragraph is written about this field
 * specifically: `mcp-tools/toolAnnotations.ts` sets it explicitly on
 * every writer *including where it matches the spec default*, so the
 * read/write/destructive classification stays reviewable in one place.
 * D8's resolution is to keep that explicit source table and stop the
 * WIRE paying for it, which is exactly what stripping it here does.
 *
 * `readOnlyHint` and `openWorldHint` are NOT stripped even though
 * `false`/`true` are their spec defaults: `mcpServer.test.ts`'s
 * full-registry completeness check reads both back off the wire as
 * booleans for all 52 tools, so that they are present is a load-bearing
 * invariant — it is how a tool registered without a `toolAnnotations.ts`
 * entry is caught. Omitting them would trade a real regression guard for
 * a handful of bytes. `idempotentHint` is likewise left alone: it is set
 * on only a few tools, so there is nothing to win, and keeping the
 * stripped set to the single field D8 argues for keeps this seam's
 * behaviour equal to its written justification.
 *
 * `title` has no spec default at all — free-form prose — so no value of
 * it is reproducible by omission.
 */
const STRIPPABLE_ANNOTATION_DEFAULTS = {
  destructiveHint: true,
} as const satisfies Partial<Record<keyof ToolAnnotations, boolean>>;

/**
 * Drop spec-default-valued annotation fields from the wire copy
 * (ADR-0023 R-08, D8).
 *
 * This runs at the WIRE-EMISSION seam and nowhere else: the source table
 * in `mcp-tools/toolAnnotations.ts` and the map stored by
 * `setAnnotations()` both keep the caller's literal values. Only the
 * copy served to clients is slimmed, which is the only copy anyone pays
 * tokens for.
 *
 * Returns `undefined` when nothing survives — an empty `annotations: {}`
 * object is itself pure wire cost and says no more than its absence.
 */
function stripDefaultAnnotations(
  annotations: ToolAnnotations,
): ToolAnnotations | undefined {
  const stripped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(annotations)) {
    const specDefault =
      STRIPPABLE_ANNOTATION_DEFAULTS[
        key as keyof typeof STRIPPABLE_ANNOTATION_DEFAULTS
      ];
    // `specDefault === undefined` covers every field not listed above —
    // an unlisted field is always kept, never guessed at.
    if (specDefault !== undefined && value === specDefault) continue;
    stripped[key] = value;
  }
  return Object.keys(stripped).length > 0 ? stripped : undefined;
}

const textResult = type({
  type: '"text"',
  text: "string",
});
const imageResult = type({
  type: '"image"',
  data: "string.base64",
  mimeType: "string",
});
// Audio content block — added alongside image for MCP SDK 1.29.0's
// native audio support (used by `get_vault_file` to stream audio bytes
// without base64-ifying them into text). See issue #59.
const audioResult = type({
  type: '"audio"',
  data: "string.base64",
  mimeType: "string",
});
export const resultSchema = type({
  content: textResult.or(imageResult).or(audioResult).array(),
  "isError?": "boolean",
  "structuredContent?": type("Record<string, unknown>"),
});

type ResultSchema = typeof resultSchema.infer;

/**
 * The ToolRegistry class represents a set of tools that can be used by
 * the server. It is a map of request schemas to request handlers
 * that provides a list of available tools and a method to handle requests.
 */
export class ToolRegistryClass<
  TSchema extends Type<{
    name: string;
    // `object` (not `Record<string, unknown>`) so that tools declaring
    // `arguments: {}` — i.e. no-arg tools — still type-check. See the
    // normalizeInputSchema helper below for why the empty-object form
    // is preferred over the open-record form.
    arguments?: object;
  }>,
  THandler extends (
    request: TSchema["infer"],
    context: HandlerContext,
  ) => Promise<Result>,
> {
  // Composition over `extends Map`: the inherited mutators (set/delete/
  // clear) bypassed register()'s bookkeeping (byName/enabled/listCache)
  // and could silently desync the registry if any caller reached for
  // them. The handler map is now private; register() is the only way in.
  //
  // Keyed on the tool's lazy handle, not on the compiled ArkType `Type`
  // (#629): registering, flag changes and name lookups never compile a
  // schema, so all of them stay off the load path. `slot.schema()` builds
  // it on the first list or call.
  private handlers = new Map<LazyToolSchema<TSchema>, THandler>();

  // ADR-0010: the single `enabled` Set is split into two independent
  // disable flags so `list()`/`dispatch()` can tell WHY a tool is
  // hidden — adaptive-tool-loading (soft, session-scoped, reversible
  // via activate_tool) vs the user's tool-toggle settings (hard,
  // user-authored, must never be cleared by an MCP client). A tool is
  // served only when it is in NEITHER set.
  private adaptiveDisabled = new Set<LazyToolSchema<TSchema>>();
  private userDisabled = new Set<LazyToolSchema<TSchema>>();

  private isServed = (slot: LazyToolSchema<TSchema>): boolean =>
    !this.adaptiveDisabled.has(slot) && !this.userDisabled.has(slot);

  /**
   * Every registered tool's wire entry, tagged with its schema. This is
   * the expensive half of listing — ArkType `toJsonSchema()`, the
   * normalization walk, annotations and output schemas — and it depends
   * only on what is REGISTERED: not on the disable flags, and not on who
   * is asking. Invalidated by `register`/`setAnnotations`/
   * `setOutputSchemas` and by nothing else, so a per-client `tools/list`
   * costs an array filter rather than a schema re-derivation
   * (ADR-0014 §3).
   */
  private entriesCache:
    | { slot: LazyToolSchema<TSchema>; entry: ToolListEntry }[]
    | null = null;

  /**
   * Memoized result of the UNSCOPED `list()`. Filtering the entries is
   * cheap, but returning the same object until the disable state actually
   * changes is a contract callers rely on, so the global view keeps its
   * own memo, invalidated by `setFlag()` (routed through by every mutator
   * below) on top of the registration-level invalidation above. A scoped
   * call is deliberately not memoized: the scope is per request, so a memo
   * keyed on it would be a cache keyed on the caller.
   */
  private listCache: { tools: ToolListEntry[] } | null = null;

  /** MCP tool annotations, keyed by public tool name (set via setAnnotations). */
  private annotationsByName = new Map<string, ToolAnnotations>();

  /** MCP tool `title`, keyed by public tool name (set via setTitles). */
  private titlesByName = new Map<string, string>();

  /** MCP tool outputSchema, keyed by public tool name (set via setOutputSchemas). */
  private outputSchemasByName = new Map<string, Record<string, unknown>>();

  /** MCP tool `_meta`, keyed by public tool name (set via setMeta). */
  private metaByName = new Map<string, Record<string, unknown>>();

  /** Public tool name → handle, built at register() time for O(1) lookups. */
  private byName = new Map<string, LazyToolSchema<TSchema>>();

  /**
   * Handle per already-compiled schema, for the callers that still pass a
   * `Type` (tests, and `enable`/`disable` by schema). A tool registered
   * through its lazy handle never lands here.
   */
  private slotByType = new WeakMap<TSchema, LazyToolSchema<TSchema>>();

  /**
   * Public tool name per compiled schema, for a tool registered as a
   * `Type` rather than a lazy handle (whose name is a plain string). A
   * schema's name never changes, so one `toJsonSchema()` derivation is
   * enough.
   */
  private nameBySchema = new WeakMap<TSchema, string>();

  /**
   * Per schema, the declared argument keys and which of them are
   * boolean, filled on first dispatch. The `"true"`/`"false"` coercion
   * (#444) used to walk the ArkType schema for every key of every call;
   * both sets are properties of the schema, not of the call.
   */
  private argumentKeysBySchema = new WeakMap<TSchema, ArgumentKeys>();

  /**
   * Single extraction point for the public tool name. Every tool
   * schema declares `name` as a string literal, so its JSON Schema
   * node carries `const`; the runtime guard catches a schema that
   * doesn't.
   */
  private toolNameOf = (schema: TSchema): string => {
    const cached = this.nameBySchema.get(schema);
    if (cached !== undefined) return cached;
    const node = schema.get("name").toJsonSchema() as { const?: unknown };
    const name = node.const;
    if (typeof name !== "string") {
      throw new Error("tool schema has no string-literal name");
    }
    this.nameBySchema.set(schema, name);
    return name;
  };

  /**
   * The argument keys `schema` declares, and which of them are `boolean`
   * (optional or not). Read off the arguments' JSON Schema property list,
   * then confirmed against the ArkType node the way the per-call walk
   * used to, so the two cannot disagree about what counts as boolean.
   */
  private argumentKeysOf = (schema: TSchema): ArgumentKeys => {
    const cached = this.argumentKeysBySchema.get(schema);
    if (cached) return cached;
    const argsSchema = schema.get("arguments").exclude("undefined");
    const json = argsSchema.toJsonSchema() as {
      properties?: Record<string, unknown>;
    };
    // ArkType's typed .get() no longer accepts arbitrary string keys now
    // that the registry constraint is `object` instead of
    // `Record<string, unknown>`. Cast the schema to a loose getter for
    // this lookup — the runtime behavior is identical.
    const loose = argsSchema as unknown as {
      get: (k: string) => { exclude: (s: string) => { expression: string } };
    };
    const declared = new Set(Object.keys(json.properties ?? {}));
    const booleans = new Set<string>();
    for (const key of declared) {
      if (loose.get(key).exclude("undefined").expression === "boolean") {
        booleans.add(key);
      }
    }
    const keys = { declared, booleans, expression: argsSchema.expression };
    this.argumentKeysBySchema.set(schema, keys);
    return keys;
  };

  /**
   * Attach MCP tool annotations (readOnlyHint, destructiveHint, ...)
   * by public tool name. Lookup happens lazily in list(), so the order
   * relative to register() does not matter; entries for names that
   * never register are simply unused. Invalidates the memoized list().
   */
  setAnnotations = (byName: Record<string, ToolAnnotations>) => {
    for (const [name, annotations] of Object.entries(byName)) {
      this.annotationsByName.set(name, annotations);
    }
    this.invalidateEntries();
    return this;
  };

  /**
   * Attach a display `title` to a tools/list entry by public tool name.
   * Same lazy-lookup and cache-invalidation contract as setAnnotations;
   * an entry that never received one has no `title` key at all.
   */
  setTitles = (byName: Record<string, string>) => {
    for (const [name, title] of Object.entries(byName)) {
      this.titlesByName.set(name, title);
    }
    this.invalidateEntries();
    return this;
  };

  /**
   * Attach MCP tool output schemas (the `outputSchema` field on a
   * tools/list entry, describing the `structuredContent` shape) by
   * public tool name. Same lazy-lookup / cache-invalidation contract as
   * setAnnotations: order relative to register() does not matter, and
   * entries for names that never register are simply unused.
   *
   * WARNING: only declare a schema for a tool whose EVERY non-error
   * response includes a conforming `structuredContent`. The MCP SDK
   * client hard-fails (-32600) any non-error response without it once
   * the schema is advertised, so polymorphic tools (mixed text/image/
   * audio outputs) must never appear here — get_vault_file did in
   * 0.27.2–0.27.6 and every default-format call broke.
   */
  setOutputSchemas = (byName: Record<string, Record<string, unknown>>) => {
    for (const [name, outputSchema] of Object.entries(byName)) {
      this.outputSchemasByName.set(name, outputSchema);
    }
    this.invalidateEntries();
    return this;
  };

  /**
   * Attach free-form `_meta` to a tools/list entry by public tool name.
   * Same lazy-lookup and cache-invalidation contract as setAnnotations.
   *
   * Unlike outputSchema, this is inert to a client that does not read the
   * key it carries: MCP Apps' `_meta.ui.resourceUri` points at a `ui://`
   * resource, and a host without the extension ignores the field and
   * renders the tool's ordinary text result, which the extension spec
   * requires every UI-enabled tool to keep returning.
   *
   * Keys MERGE per tool across calls: the MCP Apps pointer and the
   * `anthropic/*` hints (toolClientMeta.ts) are declared by different
   * features in whichever order they compose, and neither may erase the
   * other. A later call wins on a key both set.
   */
  setMeta = (byName: Record<string, Record<string, unknown>>) => {
    for (const [name, meta] of Object.entries(byName)) {
      this.metaByName.set(name, { ...this.metaByName.get(name), ...meta });
    }
    this.invalidateEntries();
    return this;
  };

  register<
    Schema extends TSchema,
    Handler extends (
      request: Schema["infer"],
      context: HandlerContext,
    ) => ResultSchema | Promise<ResultSchema>,
  >(schema: Schema | LazyToolSchema<Schema>, handler: Handler) {
    const slot = this.slotFor(schema);
    const name = slot.name;
    if (this.byName.has(name)) {
      throw new Error(`Tool already registered: ${name}`);
    }
    this.byName.set(name, slot);
    // A newly registered tool starts in neither disable Set (served by
    // default), so no explicit "add to enabled" step is needed — but
    // the memoized list() must still be invalidated explicitly since
    // that no longer happens as a side effect of an enable() call.
    this.invalidateEntries();
    this.handlers.set(slot, handler as unknown as THandler);
    return this;
  }

  /**
   * The handle to register: a lazy one as given, or a compiled `Type`
   * wrapped once in a handle whose name is read off the schema itself.
   */
  private slotFor = (
    schema: TSchema | LazyToolSchema<TSchema>,
  ): LazyToolSchema<TSchema> => {
    if (isLazyToolSchema(schema)) return schema as LazyToolSchema<TSchema>;
    const compiled = schema as TSchema;
    let slot = this.slotByType.get(compiled);
    if (!slot) {
      slot = lazyToolSchema(this.toolNameOf(compiled), () => compiled);
      this.slotByType.set(compiled, slot);
    }
    return slot;
  };

  /** The registered handle for `schema`, or undefined if it never registered. */
  private registeredSlot = (
    schema: TSchema | LazyToolSchema<TSchema>,
  ): LazyToolSchema<TSchema> | undefined => {
    const slot = isLazyToolSchema(schema)
      ? (schema as LazyToolSchema<TSchema>)
      : this.slotByType.get(schema as TSchema);
    return slot && this.handlers.has(slot) ? slot : undefined;
  };

  /**
   * Drop the derived entries and, with them, the filtered view built on
   * top: a changed registration invalidates both layers, while a changed
   * disable flag (setFlag below) invalidates only the filtered one.
   */
  private invalidateEntries = () => {
    this.entriesCache = null;
    this.listCache = null;
  };

  /**
   * Mutate one of the two disable-state Sets and invalidate the
   * memoized `list()` result. Every mutator below routes through this
   * so cache invalidation cannot be forgotten on one path.
   */
  private setFlag = (
    set: Set<LazyToolSchema<TSchema>>,
    slot: LazyToolSchema<TSchema>,
    disabled: boolean,
  ) => {
    if (disabled) {
      set.add(slot);
    } else {
      set.delete(slot);
    }
    this.listCache = null;
  };

  // `enable`/`disable` (schema-based) and `enableByName`/`disableByName`
  // (name-based) are kept, per SPEC, with their existing signatures —
  // they are documented aliases for the ADAPTIVE concern only. See
  // ADR-0010: this is what lets `composeToolRegistry.ts`'s existing
  // `enableInRegistry: (name) => toolRegistry.enableByName(name)` wiring
  // satisfy "activate_tool clears only the adaptive flag" with zero
  // changes to the composition root.
  enable = (schema: TSchema | LazyToolSchema<TSchema>) => {
    const slot = this.registeredSlot(schema);
    if (slot) this.setFlag(this.adaptiveDisabled, slot, false);
    return this;
  };

  disable = (schema: TSchema | LazyToolSchema<TSchema>) => {
    const slot = this.registeredSlot(schema);
    if (slot) this.setFlag(this.adaptiveDisabled, slot, true);
    return this;
  };

  /**
   * Enable/disable a tool by its public name (the string used in MCP
   * `tools/list` / `tools/call`), operating on the adaptive flag only.
   * Returns `true` if a matching tool was found, `false` otherwise.
   */
  enableByName = (name: string): boolean => {
    const slot = this.byName.get(name);
    if (!slot) return false;
    this.setFlag(this.adaptiveDisabled, slot, false);
    return true;
  };

  disableByName = (name: string): boolean => {
    const slot = this.byName.get(name);
    if (!slot) return false;
    this.setFlag(this.adaptiveDisabled, slot, true);
    return true;
  };

  /**
   * Canonical, concern-specific mutators (ADR-0010). Resolve the schema
   * by public name and flip the given flag; return `false` for an
   * unknown name without throwing.
   */
  setAdaptiveDisabled = (name: string, disabled: boolean): boolean => {
    const slot = this.byName.get(name);
    if (!slot) return false;
    this.setFlag(this.adaptiveDisabled, slot, disabled);
    return true;
  };

  setUserDisabled = (name: string, disabled: boolean): boolean => {
    const slot = this.byName.get(name);
    if (!slot) return false;
    this.setFlag(this.userDisabled, slot, disabled);
    return true;
  };

  /**
   * True iff `name` resolves to a registered tool that would NOT execute
   * for this caller and would be refused recoverably — dispatch()'s
   * branch b1 (outside the token's allowlist) or b2 (adaptive-inactive,
   * or outside the token's active set) — rather than run or return the
   * opaque Unknown-tool error. Exposed so callers outside the registry —
   * specifically mcpServer.ts's call-frequency counter — can make the same
   * outcome distinction without re-deriving it from listAll(), and without
   * dispatch() leaking the distinction onto the wire (ADR-0011).
   *
   * With no `scope` the answer is exactly the pre-ADR-0014 one: the
   * adaptive flag alone, with `userDisabled` winning over it.
   *
   * With a `scope`, the active set is the whole answer, exactly as in
   * dispatch()'s branch (a). The allowlist is NOT re-applied here: the
   * resolver already intersects `allowed` into `active` for every ordinary
   * tool, so a name the ceiling forbids is absent from `active` and reads
   * as inactive. The only names left in `active` while outside `allowed`
   * are the meta-tools the resolver adds unconditionally (ADR-0014 §4) —
   * dispatch() executes those, so this predicate must call them active
   * too. dispatch()'s own branch b1 still reads `scope.allowed`; that
   * read picks the refusal MESSAGE, not the served/refused outcome.
   */
  isInactive = (name: string, scope?: ToolScope): boolean => {
    const slot = this.byName.get(name);
    if (!slot || this.userDisabled.has(slot)) return false;
    if (this.adaptiveDisabled.has(slot)) return true;
    if (!scope) return false;
    return !scope.active.has(name);
  };

  /**
   * Derive (once) the wire entry for every registered tool. Disable state
   * is NOT applied here — the filters in `list()` own that, so this memo
   * survives every flag change.
   */
  private entries = (): {
    slot: LazyToolSchema<TSchema>;
    entry: ToolListEntry;
  }[] =>
    (this.entriesCache ??= Array.from(this.handlers.keys()).map((slot) => {
      const schema = slot.schema();
      const name = slot.name;
      const annotations = this.annotationsByName.get(name);
      // Read-time transform, never a write-time mutation of the stored
      // map (ADR-0023 D8): `annotationsByName` keeps the source table's
      // literal declaration, and only this wire copy is slimmed.
      const wireAnnotations = annotations
        ? stripDefaultAnnotations(annotations)
        : undefined;
      const outputSchema = this.outputSchemasByName.get(name);
      const meta = this.metaByName.get(name);
      const title = this.titlesByName.get(name);
      return {
        slot,
        entry: {
          name,
          ...(title ? { title } : {}),
          description: schema.description,
          inputSchema: normalizeInputSchema(
            schema.get("arguments").toJsonSchema(),
          ),
          ...(wireAnnotations ? { annotations: wireAnnotations } : {}),
          ...(outputSchema ? { outputSchema } : {}),
          ...(meta ? { _meta: meta } : {}),
        },
      };
    }));

  /**
   * The tools servable to this caller. Without a `scope` this is the
   * global surface, unchanged from before per-token profiles existed.
   * With one, it is the intersection with `scope.active` — and the
   * disable filter still runs first, so a user-disabled tool is
   * structurally invisible to every scope (R-08) without the scope layer
   * having to remember to exclude it.
   */
  list = (
    scope?: ToolScope,
    options?: ListOptions,
  ): { tools: ToolListEntry[] } => {
    const omit = options?.withoutMeta;
    if (scope) {
      return {
        tools: this.entries()
          .filter(
            ({ slot, entry }) =>
              this.isServed(slot) && scope.active.has(entry.name),
          )
          .map(({ entry }) => (omit ? withoutMetaKeys(entry, omit) : entry)),
      };
    }
    if (omit) {
      // Not memoized: the stripped view is the exception, and the
      // scoped path above is the one every real request takes anyway.
      return {
        tools: this.entries()
          .filter(({ slot }) => this.isServed(slot))
          .map(({ entry }) => withoutMetaKeys(entry, omit)),
      };
    }
    this.listCache ??= {
      tools: this.entries()
        .filter(({ slot }) => this.isServed(slot))
        .map(({ entry }) => entry),
    };
    return this.listCache;
  };

  listAll = (): {
    name: string;
    description: string;
    enabled: boolean;
    userDisabled: boolean;
  }[] =>
    Array.from(this.handlers.keys()).map((slot) => ({
      name: slot.name,
      description: slot.schema().description ?? "",
      enabled: this.isServed(slot),
      userDisabled: this.userDisabled.has(slot),
    }));

  /**
   * MCP SDK sends boolean values as "true" or "false". This method coerces the boolean
   * values in the request parameters to the expected type.
   *
   * @param schema Arktype schema
   * @param params MCP request parameters
   * @returns MCP request parameters with corrected boolean values
   */
  private coerceBooleanParams = <Schema extends TSchema>(
    schema: Schema,
    params: Schema["infer"],
  ): Schema["infer"] => {
    // `arguments` is typed as `object` at the registry level (so that
    // no-arg tools can declare `arguments: {}`), but inside this method
    // we need index access, so we treat it as an open dictionary.
    const args = params.arguments as Record<string, unknown> | undefined;
    if (!args) return params;
    const { declared, booleans, expression } = this.argumentKeysOf(schema);

    let fixed: Record<string, unknown> | undefined;
    for (const [key, value] of Object.entries(args)) {
      // An undeclared key is refused here, loudly, as the per-call
      // ArkType walk used to refuse it (its `.get()` threw this very
      // message). `schema.assert()` alone would accept and ignore the
      // key, and a misspelled `dry_run` silently falling back to the
      // tool's default is the wrong failure mode for a destructive tool.
      if (!declared.has(key)) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Key "${key}" does not exist on ${expression}`,
        );
      }
      if (
        booleans.has(key) &&
        typeof value === "string" &&
        (value === "true" || value === "false")
      ) {
        (fixed ??= { ...args })[key] = value === "true";
      }
    }
    return fixed ? { ...params, arguments: fixed } : params;
  };

  dispatch = async <Schema extends TSchema>(
    params: Schema["infer"],
    context: HandlerContext,
  ) => {
    try {
      // O(1) name lookup. A disabled tool must behave as if it did not
      // exist — otherwise `list()` and `dispatch()` would disagree and
      // clients could invoke tools the user explicitly turned off.
      const slot = this.byName.get(params.name);
      const handler = slot ? this.handlers.get(slot) : undefined;
      const scope = context.scope;
      // (a) served globally AND inside the caller's set — dispatch.
      if (
        slot &&
        handler &&
        isActiveFor(this.isServed(slot), params.name, scope)
      ) {
        // (a0) Registered, active, and refused anyway: a folder-exclusion
        // policy is in force and this tool reaches vault content by a
        // route the guarded App cannot follow (ADR-0020 §D9). Before
        // `schema.assert`, keeping the gates-run-before-validation
        // property every other branch here has.
        //
        // A tool that is BOTH allowlisted-out and unfilterable never gets
        // here — the enclosing condition already failed, so b1 answers
        // it, which is right: b1 names the vault owner, and its remedy is
        // the more specific of the two.
        //
        // This refusal does reveal that a policy exists. It reveals no
        // folder name and no count, and ADR-0020 §D8 accepts that
        // deliberately: the threat model is "the agent must not read the
        // folder", not "the agent must not know a policy exists". Do not
        // make the path-taking refusals informative to match — those must
        // stay indistinguishable from a path that never existed.
        const refusalReason = context.refusedTools?.get(params.name);
        if (refusalReason !== undefined) {
          return errorJson(
            `Tool '${params.name}' is disabled while folders are hidden from MCP. ${refusalReason} Ask the vault owner to clear the hidden-folder list in the plugin's settings.`,
            "disabled_by_hidden_folders",
            { tool: params.name },
          );
        }
        const schema = slot.schema();
        const validParams = schema.assert(
          this.coerceBooleanParams(schema, params),
        );
        // return await to handle runtime errors here
        return await handler(validParams, context);
      }
      // Both refusals below are RETURNED, not thrown, so they bypass the
      // catch block's McpError/formatMcpError wrapping and the diagnostic
      // error log: neither is an operator-actionable failure, and neither
      // counts as a call of the target tool. See ADR-0011.
      //
      // (b1) registered, NOT user-disabled, forbidden by the caller's
      // allowlist. Strictly before b2 (ADR-0014 §9): b2 tells the client
      // to run activate_tools and retry, which for an allowlisted-out tool
      // is a dead-end loop — the activation is refused too. The allowlist
      // is the vault owner's ceiling, so the message points at them
      // instead. A name the resolver put in `active` despite the ceiling
      // is a meta-tool (ADR-0014 §4) and is exempt; reading that off
      // `active` keeps the registry from having to know which names are
      // meta-tools.
      if (
        slot &&
        !this.userDisabled.has(slot) &&
        scope?.allowed &&
        !scope.allowed.has(params.name) &&
        !scope.active.has(params.name)
      ) {
        return errorJson(
          `Tool '${params.name}' is not available to this client. The token's allowed-tools list does not include it. Ask the vault owner to change it in the plugin's token settings.`,
          "not_allowed",
          { tool: params.name },
        );
      }
      // (b2) registered, NOT user-disabled, but not currently active —
      // globally (the adaptive flag) or just for this caller. Recoverable:
      // activate_tools widens the caller's own surface and the retry lands
      // on branch (a).
      if (
        slot &&
        !this.userDisabled.has(slot) &&
        (this.adaptiveDisabled.has(slot) ||
          (scope !== undefined && !scope.active.has(params.name)))
      ) {
        return errorJson(
          `Tool '${params.name}' exists but is inactive. Call activate_tools({"names":["${params.name}"]}) first, then retry this call.`,
          "tool_inactive",
          { tool: params.name },
        );
      }
      // (c) unregistered OR user-disabled (or both flags set) — unchanged.
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        `Unknown tool: ${params.name}`,
      );
    } catch (error) {
      // Surface tool failures via the MCP `isError: true` envelope
      // instead of throwing the McpError up to the transport layer.
      //
      // Why: the transport's outer serializer (and at least one client
      // shim, e.g. mcp-remote when bridging stdio↔HTTP) prepends its
      // own `MCP error -<code>:` prefix to the message of any thrown
      // McpError, producing the cosmetic `MCP error -32603: MCP error
      // -32603: <text>` double-prefix folotp observed during the
      // 0.4.0-beta.2 retest on issue #74. Returning the result as
      // `isError: true` keeps the path that does NOT add a prefix —
      // the message reaches the client clean. The `executeTemplate.ts`
      // local fix in PR #69 was the same shape; this lifts the pattern
      // up so it applies uniformly to every tool that throws.
      //
      // Logging stays on `logger.error` because we still want
      // diagnostic context (stack, error, tool name) for the operator
      // even when the client-facing surface is the cleaner envelope.
      const formattedError = formatMcpError(error);
      // Log the tool name only, never params.arguments — those carry
      // user data (note content, paths, queries) onto the on-disk log.
      // This is the one place that holds both the arguments and the error
      // text, so it is the one call-site scrub (ADR-0029 D4). Neither the
      // raw error nor the formatted error's `data` is logged: either can
      // carry an arbitrary thrown value. The response below is built from
      // the unscrubbed `formattedError`, exactly as before (R-10).
      logger.error(`Error handling ${params.name}`, {
        tool: params.name,
        errorCode: isValidationFailure(error)
          ? "invalid_params"
          : errorCodeOf(formattedError.code),
        error: {
          // Name and stack both come from the thrown error, so the line
          // never pairs the wrapper's class name with the original stack.
          name: error instanceof Error ? error.name : formattedError.name,
          message: scrubArgumentValues(
            formattedError.message,
            params.arguments,
          ),
          // The thrown error's own stack points at the failing handler;
          // the formatted one only at formatMcpError.
          stack: scrubArgumentValues(
            (error instanceof Error ? error.stack : undefined) ??
              formattedError.stack ??
              "",
            params.arguments,
          ),
        },
      });
      return errorJson(
        formattedError.message,
        errorCodeOf(formattedError.code),
        { tool: params.name },
      );
    }
  };
}

/**
 * The `errorCode` for a failure that reached the dispatcher's catch: a
 * thrown `ProtocolError`, an ArkType validation failure (which
 * `formatMcpError` turns into `InvalidParams`) or a handler's own throw.
 * Tool handlers return their expected failures through `errorJson` with a
 * specific code; what lands here is unexpected, so the vocabulary is the
 * protocol's own.
 */
const PROTOCOL_ERROR_CODE_NAMES: ReadonlyMap<number, string> = new Map([
  [ProtocolErrorCode.InvalidParams, "invalid_params"],
  [ProtocolErrorCode.InvalidRequest, "invalid_request"],
  [ProtocolErrorCode.MethodNotFound, "method_not_found"],
]);

function errorCodeOf(code: number): string {
  return PROTOCOL_ERROR_CODE_NAMES.get(code) ?? "internal_error";
}

/**
 * Whether a caught value is an ArkType validation failure. `schema.assert()`
 * throws an `AggregateError` of `ArkError`s, not an `ArkErrors` instance, so
 * `formatMcpError` maps it to `InternalError` and the response carries
 * `internal_error`. The log line names it for what it is; the response is
 * left exactly as it was (ADR-0029 D4, R-10).
 */
function isValidationFailure(error: unknown): boolean {
  if (error instanceof type.errors) return true;
  const errors: unknown =
    typeof error === "object" && error !== null
      ? (error as { errors?: unknown }).errors
      : undefined;
  return (
    Array.isArray(errors) &&
    errors.length > 0 &&
    errors.every((e) => e instanceof ArkError)
  );
}

export type ToolRegistry = ToolRegistryClass<
  Type<{
    name: string;
    // `object` (not `Record<string, unknown>`) so that tools declaring
    // `arguments: {}` — i.e. no-arg tools — still type-check. See the
    // normalizeInputSchema helper below for why the empty-object form
    // is preferred over the open-record form.
    arguments?: object;
  }>,
  (
    request: {
      name: string;
      // `object` (not `Record<string, unknown>`) so that tools declaring
      // `arguments: {}` — i.e. no-arg tools — still type-check. See the
      // normalizeInputSchema helper below for why the empty-object form
      // is preferred over the open-record form.
      arguments?: object;
    },
    context: HandlerContext,
  ) => Promise<Result>
>;
