import type { SemanticSearchState } from "..";

/**
 * What the Rebuild button announces once `startRebuildFor` has passed its
 * pre-flight: the rebuild, or the reason it did not start (#680). It does
 * not wait for the build, so a model that fails later is not reported
 * here: that is the build's own error, shown where build errors are.
 */
export async function rebuildStartNotice(
  state: Pick<SemanticSearchState, "rebuildStartRefusal">,
  providerKey: string,
  label: string,
): Promise<string> {
  const refusal = (await state.rebuildStartRefusal?.(providerKey)) ?? null;
  return refusal === null
    ? "Rebuilding index in background…"
    : `Could not rebuild the ${label} index: ${refusal}`;
}
