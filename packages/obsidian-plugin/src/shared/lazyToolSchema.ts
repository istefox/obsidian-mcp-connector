/**
 * A tool's ArkType request schema, compiled on first use instead of at
 * module load (#629).
 *
 * Building every tool schema at module scope cost about 90 ms and 30 MB
 * before `onload` ran. The registry only needs a tool's public name to
 * register it, so the handle carries that name as a plain string and the
 * schema is built the first time something actually reads it: the first
 * `tools/list`, the first call, or a settings page listing descriptions.
 *
 * `name` must equal the schema's `name` literal. The registry routes calls
 * by this string while the wire entry is derived from the schema, so a
 * mismatch would advertise one name and dispatch another; a test walks
 * every registered tool and compares the two.
 */
export type LazyToolSchema<T> = {
  readonly [LAZY_TOOL_SCHEMA]: true;
  readonly name: string;
  /** The compiled schema, built on the first call and reused after. */
  readonly schema: () => T;
};

/** Brand that tells a handle apart from an ArkType `Type`, itself a function with a `name`. */
export const LAZY_TOOL_SCHEMA: unique symbol = Symbol("lazyToolSchema");

export function lazyToolSchema<T>(
  name: string,
  build: () => T,
): LazyToolSchema<T> {
  let compiled: T | undefined;
  return {
    [LAZY_TOOL_SCHEMA]: true,
    name,
    schema: () => (compiled ??= build()),
  };
}

export function isLazyToolSchema(
  value: unknown,
): value is LazyToolSchema<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    (value as { [LAZY_TOOL_SCHEMA]?: unknown })[LAZY_TOOL_SCHEMA] === true
  );
}
