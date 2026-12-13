/**
 * Phase 3 semantic-search production wiring, extracted from main.ts so
 * the index-format probe, the silent stale-store wipe, and the
 * provider/indexer construction are testable against a mock Obsidian
 * app instead of only running inside onload(). Behavior is unchanged:
 * onload() awaits this and assigns the returned state.
 */

import os from "os";
import { type EventRef, Notice, TFile } from "obsidian";
import type McpToolsPlugin from "$/main";
import { logger } from "$/shared/logger";
import { SettingsStore } from "$/shared/settingsStore";
import { createExclusionFilter } from "$/shared/isUserIgnored";
import { pathPolicyFor } from "$/shared/policyProvider";
import type { PathPolicy } from "$/shared/pathPolicy";
import {
  setup as semanticSearchSetup,
  createModelDownloader,
  type SemanticSearchState,
} from "../index";
import {
  createEmbedder,
  DEFAULT_MODEL,
  probeBackend,
  realPipelineFactory,
  wasmPinForDtype,
  type DtypeSpec,
} from "./embedder";
import { installVectorProbeHook } from "./vectorProbeHook";
import { embeddingWorkerSpawner } from "./embeddingWorkerSpawn";
import {
  createWorkerPipelineFactory,
  workerPoolSize,
} from "./workerPipelineFactory";
import { ALL_PROVIDER_KEYS, type ProviderKey } from "./providerFactory";
import {
  createNativeEmbeddingProvider,
  MAX_INPUT_TOKENS as NATIVE_MAX_INPUT_TOKENS,
} from "./nativeEmbeddingProvider";
import {
  createEmbeddingStoreRegistry,
  migrateV1FlatStore,
  vectorRevisionFor,
  type EmbeddingStoreRegistry,
} from "./storeRegistry";
import {
  createEmbeddingGemmaProvider,
  EMBEDDING_GEMMA_BACKEND,
  EMBEDDING_GEMMA_BATCH_SIZE,
  EMBEDDING_GEMMA_MODEL_ID,
} from "./embeddingGemmaProvider";
import {
  createMultilingualE5Provider,
  MULTILINGUAL_E5_MODEL_ID,
} from "./multilingualE5Provider";
import { detectNonAsciiRatio } from "./langDetect";
import type { VaultAdapter } from "./store";
import { FORMAT_VERSION, SEGMENT_COUNT } from "./store";
import {
  createLiveIndexer,
  createLowPowerIndexer,
  type SemanticIndexer,
  type VaultLike,
} from "./indexer";
import { makeChunkerForProvider } from "./chunker";
import {
  createBackgroundThrottleGuard,
  withFullSpeedRebuild,
} from "./backgroundThrottle";
import {
  guardChooserWithPolicy,
  guardProviderWithPolicy,
} from "./policyGuardedProvider";
import type { ExcerptResolver } from "./nativeProvider";

/**
 * The live indexing path must see the SAME set of files as the rebuild
 * (`vault.getMarkdownFiles()`): only `.md`. Without this guard, a
 * `create`/`modify` for a PDF or other attachment is forwarded to the
 * indexer, which reads it as UTF-8 and embeds it as garbage (CPU spike +
 * polluted index).
 */
export function isIndexableFile(f: unknown): f is TFile {
  return f instanceof TFile && f.extension === "md";
}

/** First wait after a failed native first start, doubling up to the cap. */
// Weight precision per backend, read by the model downloaders below and
// by the vector probe's model table (#680). The reasons are next to the
// downloaders.
const GEMMA_DTYPE: DtypeSpec = { wasm: "q8", webgpu: "q4" };
const E5_DTYPE: DtypeSpec = { wasm: "q8", webgpu: "q8" };
// Where E5 runs follows from its dtype: quantized weights on WebGPU mean
// WASM (#680). Its downloader derives the same value on its own; this
// copy is for the provider and for the probe's model table.
const E5_BACKEND = wasmPinForDtype(E5_DTYPE);

const E5_PROVIDER_KEY: ProviderKey = "multilingual-e5-base";

/**
 * What the user reads when startup discarded stale indexes.
 * `outdatedVectorKeys` are the ones discarded for their vectors, not
 * their layout. E5 gets its own sentence there: its rebuild now runs on
 * WASM, far slower than the WebGPU one it replaces, and "format upgraded"
 * would not say why a healthy-looking index is gone (#680).
 */
export function staleStoresNotice(
  staleKeys: readonly ProviderKey[],
  outdatedVectorKeys: readonly ProviderKey[],
  /** The selected provider's key, the only one rebuilt at startup. */
  selectedKey: ProviderKey | null = null,
): string {
  const e5 = outdatedVectorKeys.includes(E5_PROVIDER_KEY);
  const others = staleKeys.length - (e5 ? 1 : 0);
  const parts: string[] = [];
  if (others > 0) {
    const rebuilding =
      selectedKey !== null &&
      selectedKey !== E5_PROVIDER_KEY &&
      staleKeys.includes(selectedKey);
    parts.push(
      `Semantic search index format upgraded (${others} provider${others > 1 ? "s" : ""} migrated). ${
        rebuilding
          ? "Rebuilding automatically."
          : "An index is rebuilt when its provider is selected."
      }`,
    );
  }
  if (e5) {
    parts.push(
      selectedKey === E5_PROVIDER_KEY
        ? "The Multilingual E5 index was discarded: on some GPUs its vectors were wrong. Its rebuild runs on the CPU and can take hours on a large vault."
        : "The Multilingual E5 index was discarded: on some GPUs its vectors were wrong. It is rebuilt when Multilingual E5 is selected again, on the CPU, which can take hours on a large vault.",
    );
  }
  return `MCP Tools: ${parts.join(" ")}`;
}

/**
 * Written before a DLC store is discarded at startup, removed once the
 * rebuild that replaces it has finished. The discard is the only signal
 * that a rebuild is owed, and it does not survive a restart: without
 * this file, Obsidian closing before the rebuild starts would leave the
 * index gone and nothing to bring it back (#680).
 */
export const rebuildPendingPath = (baseDir: string, key: string): string =>
  `${baseDir}/${key}/rebuild.pending`;

/**
 * What the user reads when a finished build could not read some notes:
 * the index is served without them and the next pass retries them.
 */
export function unreadableNotesNotice(paths: readonly string[]): string {
  const shown = paths.slice(0, 3).join(", ");
  const more = paths.length > 3 ? ` and ${paths.length - 3} more` : "";
  return `MCP Tools: semantic search could not read ${paths.length} note${paths.length > 1 ? "s" : ""} (${shown}${more}). Search works without ${paths.length > 1 ? "them" : "it"}; ${paths.length > 1 ? "they are" : "it is"} retried at the next indexing pass.`;
}

const START_RETRY_BASE_MS = 30_000;
const START_RETRY_CAP_MS = 10 * 60_000;

export async function wireSemanticSearch(
  plugin: McpToolsPlugin,
  { now = Date.now }: { now?: () => number } = {},
): Promise<SemanticSearchState | undefined> {
  const ssAdapter: VaultAdapter = {
    exists: (p) => plugin.app.vault.adapter.exists(p),
    read: (p) => plugin.app.vault.adapter.read(p),
    write: (p, d) => plugin.app.vault.adapter.write(p, d),
    readBinary: (p) => plugin.app.vault.adapter.readBinary(p),
    writeBinary: (p, d) => plugin.app.vault.adapter.writeBinary(p, d),
    remove: (p) => plugin.app.vault.adapter.remove(p),
    mkdir: (p) => plugin.app.vault.adapter.mkdir(p),
  };

  const ssVault: VaultLike = {
    getMarkdownFiles: () =>
      plugin.app.vault.getMarkdownFiles().map((f) => ({
        path: f.path,
        mtime: f.stat?.mtime,
      })),
    read: async (path) => {
      const f = plugin.app.vault.getAbstractFileByPath(path);
      if (!(f instanceof TFile)) {
        throw new Error(`semantic-search: not a file: ${path}`);
      }
      return plugin.app.vault.cachedRead(f);
    },
    getFileMtime: (path) => {
      const f = plugin.app.vault.getAbstractFileByPath(path);
      return f instanceof TFile ? f.stat?.mtime : undefined;
    },
    on: (event, handler) => {
      // Obsidian's vault.on signatures are event-specific. The
      // unsubscribe is offref(EventRef). Wrap so our VaultLike
      // contract stays clean.
      const ref = (
        plugin.app.vault as unknown as {
          on: (
            event: string,
            handler: (f: unknown, oldPath?: unknown) => void,
          ) => EventRef;
        }
      ).on(event, (f: unknown, oldPath?: unknown) => {
        if (event === "rename") {
          // Files only, any extension: the indexer needs the old path
          // even when the new name is no longer markdown. Folders are
          // skipped, Obsidian also emits one `rename` per file inside.
          if (f instanceof TFile && typeof oldPath === "string") {
            handler(f.path, oldPath);
          }
          return;
        }
        if (isIndexableFile(f)) handler(f.path);
      });
      return () => plugin.app.vault.offref(ref);
    },
  };

  // Two independent exclusion lists, unioned (ADR-0020 §Consequences):
  // Obsidian's own `Files & Links → Excluded files` (RFC #238) and this
  // plugin's hidden-folder policy. Neither derives from the other, and a
  // file named by either never enters any embedding store — in the full
  // rebuild and in the live event listener alike. Built once here where
  // `app.metadataCache` is in scope, and injected into every indexer
  // below.
  //
  // The indexer runs outside a request (vault events, the onLayoutReady
  // rebuild, work deferred past a tool call), so it reads the vault-wide
  // policy explicitly. A shared embedding store must never inherit one
  // client's exclusions. That policy starts at deny-all until the first
  // successful settings read (ADR-0020 §D7). For a read that posture is a
  // safe refusal; for the index it would be a silent wipe, every file
  // skipped and the store rebuilt empty. This one resolving read, before
  // any indexer exists, is what keeps fail-closed from meaning
  // fail-destructive, and the only thing that does: no request refresh
  // runs before the indexer's first read. A *later* read failure is harmless: the
  // provider retains the last policy it resolved.
  const policyProvider = pathPolicyFor(plugin);
  await policyProvider.refresh();
  const isUserIgnored = createExclusionFilter(plugin.app);
  // Read per call, never captured: the list can change between two files
  // of the same rebuild.
  const ssIsExcluded = (path: string): boolean =>
    isUserIgnored(path) || policyProvider.vaultWide.isExcluded(path);

  const ssExcerpt: ExcerptResolver = async (path, offset, maxLen) => {
    const f = plugin.app.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile)) return { excerpt: "", line: null };
    const text = await plugin.app.vault.cachedRead(f);
    // 0-indexed, matching the line convention get_vault_file_partial's
    // document-map mode already exposes externally.
    const line = text.slice(0, offset).split("\n").length - 1;
    return { excerpt: text.slice(offset, offset + maxLen), line };
  };

  const pluginDir =
    plugin.manifest.dir ??
    `${plugin.app.vault.configDir}/plugins/${plugin.manifest.id}`;

  // Migrate v1 flat store before constructing any registry entry.
  await migrateV1FlatStore(ssAdapter, pluginDir);

  // One cheap probe per provider replaces the three eager store
  // loads this block used to do (stale-version JSON parse, native
  // init, DLC size checks): it reads the meta sidecar (or the index
  // JSON once, for pre-sidecar stores), never the bin, so no vector
  // data sits in RAM for providers that may never be queried this
  // session. Stores init lazily on first indexer/search use.
  const embeddingsBaseDir = `${pluginDir}/embeddings`;
  // Loading a store an older revision wrote discards its records, and the
  // next flush writes it back empty: whatever loads it first (a rebuild,
  // the hidden-folder purge, a live edit) records the rebuild owed before
  // that, or loads nothing (#680). The native index needs no record, as
  // at startup: its indexer runs on the first search whatever it holds.
  const registry = createEmbeddingStoreRegistry(
    ssAdapter,
    embeddingsBaseDir,
    (key) =>
      key === "native-minilm-l6-v2"
        ? Promise.resolve()
        : ensurePendingRebuild(ssAdapter, embeddingsBaseDir, key),
  );
  const {
    staleKeys: staleProviderKeys,
    outdatedVectorKeys,
    rebuildPendingKeys,
    incompleteKeys: incompleteProviderKeys,
    probedCounts,
  } = await probeAndWipeStaleStores(registry, ssAdapter, embeddingsBaseDir);

  // Called once the selected provider is known, so the notice only
  // promises a rebuild for the store that actually gets one.
  const announceStaleStores = (selectedKey: ProviderKey | null) => {
    if (staleProviderKeys.length === 0) return;
    const text = staleStoresNotice(
      staleProviderKeys,
      outdatedVectorKeys,
      selectedKey,
    );
    // The E5 sentence is longer and announces a slow rebuild: give it time.
    const durationMs = outdatedVectorKeys.includes(E5_PROVIDER_KEY)
      ? 20_000
      : 8000;
    plugin.app.workspace.onLayoutReady(() => {
      new Notice(text, durationMs);
    });
  };

  // WASM inference runs in a Web Worker; WebGPU models, and every model
  // when no worker can start, stay on the main thread (ADR-0036).
  const pipelineFactory = createWorkerPipelineFactory({
    inner: realPipelineFactory,
    spawn: embeddingWorkerSpawner(),
    poolSize: workerPoolSize({
      cores:
        typeof navigator !== "undefined"
          ? navigator.hardwareConcurrency
          : undefined,
      totalMemoryBytes: os.totalmem(),
    }),
  });

  // Diagnostic build only (#680). The comparison is written out here, not
  // behind a helper, so every other build folds it to dead code.
  // Removed by teardown, or at once if the setup below fails: a stale
  // hook would hand the probe a factory from an unloaded plugin.
  let uninstallVectorProbe: (() => void) | undefined;
  if (process.env.MCP_VECTOR_PROBE === "1") {
    uninstallVectorProbe = installVectorProbeHook(
      globalThis as Record<string, unknown>,
      {
        pipelineFactory,
        machineBackend: () => probeBackend(),
        models: [
          {
            label: "MiniLM",
            modelId: DEFAULT_MODEL,
            maxInputTokens: NATIVE_MAX_INPUT_TOKENS,
            queryPrefix: "",
            passagePrefix: "",
          },
          {
            label: "Multilingual E5 base",
            modelId: MULTILINGUAL_E5_MODEL_ID,
            dtype: E5_DTYPE,
            ...(E5_BACKEND !== undefined ? { backend: E5_BACKEND } : {}),
            maxInputTokens: 512,
            queryPrefix: "query: ",
            passagePrefix: "passage: ",
          },
          {
            label: "EmbeddingGemma 300M",
            modelId: EMBEDDING_GEMMA_MODEL_ID,
            dtype: GEMMA_DTYPE,
            backend: EMBEDDING_GEMMA_BACKEND,
            sentenceEmbedding: true,
            batchSize: EMBEDDING_GEMMA_BATCH_SIZE,
            maxInputTokens: 512,
            queryPrefix: "task: search result | query: ",
            passagePrefix: "title: none | text: ",
          },
        ],
      },
    );
  }

  // Native MiniLM — always available (store loads lazily).
  const nativeDownloader = createModelDownloader({
    innerFactory: pipelineFactory,
  });
  // Construction-time read: toggling the setting takes effect at
  // the next plugin reload (the settings UI says so).
  const semanticPrefs = ((await new SettingsStore(plugin).readSlice(
    "semanticSearch",
  )) ?? {}) as { unloadModelWhenIdle?: boolean };
  const embedder = createEmbedder({
    pipelineFactory: nativeDownloader.factory,
    maxInputTokens: NATIVE_MAX_INPUT_TOKENS,
    unloadWhenIdle: semanticPrefs.unloadModelWhenIdle === true,
  });
  const nativeEp = createNativeEmbeddingProvider(embedder);
  const nativeStore = registry.storeFor("native-minilm-l6-v2", 384);
  // No eager init: the indexer/search path inits on first use. The
  // native provider is always available, so it is always "ready".
  registry.markReady("native-minilm-l6-v2");

  // DLC providers — pipeline loads lazily on first embed call.
  // The dtype is per backend because transformers.js defaults to fp32
  // everywhere but WASM: 1.23 GB for Gemma and 1.11 GB for E5 on WebGPU
  // (#597). Gemma has a 4-bit build (~197 MB) that WebGPU supports; fp16
  // and q4f16 do not work for it. E5's q4 is 823 MB, so it keeps q8.
  // Since #680 neither model reaches WebGPU: quantized weights give wrong
  // vectors there, and a model downloader pins such a dtype to WASM
  // (`wasmPinForDtype`). The WebGPU entries stay as what the vector probe
  // forces on that backend, and as what the rule reads.
  const gemmaDownloader = createModelDownloader({
    innerFactory: pipelineFactory,
    dtype: GEMMA_DTYPE,
    // Gemma's vectors are wrong on WebGPU (ADR-0034). Stated on its own,
    // though its q4 would pin it anyway: the provider reads the same
    // constant for its input cap.
    backend: EMBEDDING_GEMMA_BACKEND,
  });
  const gemmaProvider = createEmbeddingGemmaProvider(gemmaDownloader.factory);
  const e5Downloader = createModelDownloader({
    innerFactory: pipelineFactory,
    dtype: E5_DTYPE,
  });
  const e5Provider = createMultilingualE5Provider(
    e5Downloader.factory,
    E5_BACKEND,
  );

  const embeddingProviders = {
    "embedding-gemma-300m": gemmaProvider,
    "multilingual-e5-base": e5Provider,
  };

  const semanticResult = await semanticSearchSetup(plugin, {
    factoryDeps: {
      plugin,
      embedder,
      store: nativeStore,
      excerptResolver: ssExcerpt,
      registry,
      embeddingProviders,
    },
  });

  if (semanticResult.success) {
    const state = semanticResult.state;
    // All three, not only MiniLM's: the Gemma and e5 downloads are the
    // large ones, and showed no progress at all.
    state.downloaders = [
      { label: "MiniLM", downloader: nativeDownloader },
      { label: "EmbeddingGemma 300M", downloader: gemmaDownloader },
      { label: "Multilingual E5 base", downloader: e5Downloader },
    ];
    state.store = nativeStore;
    state.registry = registry;
    // DLC readiness came from the probe pass above (no store init);
    // the settings UI uses these counts while stores are still lazy.
    state.probedCounts = probedCounts;

    // Enforce the hidden-folder policy on every provider this state will
    // ever hold. The chooser is wrapped as well as the instance setup
    // already built from it, because the settings UI re-runs the chooser
    // on a provider swap and would otherwise install an unguarded
    // provider (see policyGuardedProvider's header).
    const policySource = () => policyProvider.current();
    if (state.chooser) {
      state.chooser = guardChooserWithPolicy(state.chooser, policySource);
    }
    state.provider = guardProviderWithPolicy(state.provider, policySource);

    // Native indexer — lazy start on first search tool call.
    // The chunker tracks the provider's effective max-input-tokens
    // (backend-resolved via getMaxInputTokens()), with a small safety
    // margin for the task-prompt prefix prepended at embed time.
    const nativeChunker = makeChunkerForProvider(nativeEp);
    // Opt-in "full speed while rebuilding": read live, so the toggle
    // applies to the next rebuild without a plugin reload.
    const throttleGuard = createBackgroundThrottleGuard({
      enabled: () => state.settings.fullSpeedWhileRebuilding === true,
    });
    const rawIndexer =
      state.settings.indexingMode === "low-power"
        ? createLowPowerIndexer({
            vault: ssVault,
            chunker: nativeChunker,
            embedder: nativeEp,
            store: nativeStore,
            isExcluded: ssIsExcluded,
          })
        : createLiveIndexer({
            vault: ssVault,
            chunker: nativeChunker,
            embedder: nativeEp,
            store: nativeStore,
            isExcluded: ssIsExcluded,
          });
    state.releaseBackgroundThrottle = () => throttleGuard.releaseAll();
    const indexer = withFullSpeedRebuild(rawIndexer, throttleGuard);
    state.indexer = indexer;

    let indexerStarted = false;
    let closed = false;
    // A start that keeps failing (say, one note the embedder always
    // chokes on) is retried by the next search, so the retries back off
    // instead of running a whole new attempt per search call.
    let failedStarts = 0;
    let retryNotBefore = 0;
    state.startIndexerIfNeeded = () => {
      if (indexerStarted || closed || now() < retryNotBefore) return;
      indexerStarted = true;
      // #344: mark the build in-flight before kicking it off so a
      // search_vault_smart call landing in this same tick already sees
      // the flag. Cleared on both success and failure — a failed build
      // must not permanently block search with a stale "still building"
      // signal.
      state.nativeIndexBuildInProgress = true;
      state.nativeIndexBuildStartedAt = now();
      // The first pass prunes records of files missing from the vault
      // listing, so it must not run on a partial listing. A search can
      // reach here before Obsidian has finished listing the vault.
      new Promise<void>((resolve) =>
        plugin.app.workspace.onLayoutReady(resolve),
      )
        .then(() => (closed ? undefined : indexer.start()))
        .catch(async (err) => {
          logger.error("semantic-search: indexer start failed", {
            error: err instanceof Error ? err.message : String(err),
          });
          // Let the next search retry. A failed start (say, the model
          // download with no network) must not disable search until
          // restart. stop() first: start() returns at once on an indexer
          // that still thinks it is running, so a retry would build
          // nothing. Partial progress is flushed and kept.
          await indexer.stop().catch(() => {});
          failedStarts += 1;
          retryNotBefore =
            now() +
            Math.min(
              START_RETRY_BASE_MS * 2 ** (failedStarts - 1),
              START_RETRY_CAP_MS,
            );
          indexerStarted = false;
        })
        .finally(() => {
          state.nativeIndexBuildInProgress = false;
        });
    };

    // Language detection for multilingual provider suggestion (fire-and-forget).
    // Deferred to onLayoutReady: during onload() getMarkdownFiles() can be
    // empty or partial (Obsidian's vault scan is still in flight), so the
    // sample came out empty and the suggestion never fired, and the 50 file
    // reads ran inside plugin load. Only the settings tab reads the result.
    plugin.app.workspace.onLayoutReady(() => {
      detectNonAsciiRatio(ssVault)
        .then((ratio) => {
          if (
            ratio > 0.3 &&
            state.settings.provider !== "embedding-gemma" &&
            state.settings.provider !== "multilingual-e5-base"
          ) {
            state.autoSuggestProvider = "embedding-gemma-300m";
          }
        })
        .catch(() => {
          // best-effort — non-ASCII sampling failure must not affect startup
        });
    });

    // Map from `SemanticSearchSettings.provider` string to the
    // registry providerKey. Declared once here and reused by both the
    // auto-subscribe block below and the post-migration auto-rebuild
    // trigger further down.
    const settingToRegistryKey: Partial<Record<string, ProviderKey>> = {
      native: "native-minilm-l6-v2",
      auto: "native-minilm-l6-v2",
      "embedding-gemma": "embedding-gemma-300m",
      "multilingual-e5-base": "multilingual-e5-base",
      // "smart-connections" has no local store — no rebuild needed.
    };

    // Persistent DLC indexers — created on first rebuild or at
    // plugin-load auto-subscribe for the active provider. Each one
    // subscribes to vault create/modify/delete events so live edits
    // update the matching store without requiring a full rebuild.
    state.dlcIndexers = new Map<string, SemanticIndexer>();

    // Helper: build a fresh DLC indexer for a providerKey. Pure
    // construction — does not start / subscribe. Caller decides.
    const buildDlcIndexer = (
      providerKey: keyof typeof embeddingProviders,
    ): SemanticIndexer | null => {
      const ep = embeddingProviders[providerKey];
      if (!ep) return null;
      const dlcStore = registry.storeFor(providerKey, ep.dimensions);
      return withFullSpeedRebuild(
        createLiveIndexer({
          vault: ssVault,
          chunker: makeChunkerForProvider(ep),
          embedder: ep,
          store: dlcStore,
          isExcluded: ssIsExcluded,
        }),
        throttleGuard,
      );
    };

    // DLC rebuild hook — download + full index for one provider.
    // First call creates the indexer and `start()`s it (subscribes +
    // initial rebuild). Subsequent calls reuse the live indexer and
    // run a fresh `rebuildAll()` against it; the subscription stays
    // intact so post-rebuild edits keep flowing.
    const _rebuildingProviders = new Set<string>();
    // The finishing step of each rebuild that ran to the end (flush, mark
    // ready, provider swap). Teardown waits for these before it closes the
    // stores. Only this step is tracked, not the rebuild itself, which
    // settles once stop() has cut it short.
    const _completingRebuilds = new Set<Promise<void>>();
    const _rebuildErrors = new Map<string, string>();
    // Builds scheduled for onLayoutReady at startup. They count as
    // building already, so a search in that window answers
    // index_building rather than "not built, click Rebuild" (#694).
    const _queuedRebuilds = new Set<string>();
    // Stores found stale at this start and not yet rebuilt. Their rebuild
    // replaces them (prune, migration, rewrite), so it starts only once
    // the rebuild owed is recorded on disk, whoever starts it: the start
    // itself, a provider switch or the Rebuild button. A current store
    // needs no record: its build resumes from its own checkpoint.
    const _staleStores = new Set<string>(
      staleProviderKeys.filter((k) => k !== "native-minilm-l6-v2"),
    );
    state.isRebuildingFor = (providerKey: string) =>
      _rebuildingProviders.has(providerKey) || _queuedRebuilds.has(providerKey);
    state.dlcRebuildErrors = _rebuildErrors;
    // Per provider, the pre-flight of the last rebuild started: the
    // refusal message, or null once it is under way.
    const _rebuildPreflights = new Map<string, Promise<string | null>>();
    state.rebuildStartRefusal = (providerKey: string) =>
      _rebuildPreflights.get(providerKey) ?? Promise.resolve(null);
    state.startRebuildFor = (providerKey: string) => {
      // After teardown nothing may build or start an indexer: it would
      // be untracked and keep receiving vault events.
      if (closed || _rebuildingProviders.has(providerKey)) return;
      _rebuildingProviders.add(providerKey);
      _rebuildErrors.delete(providerKey);
      const epKey = providerKey as keyof typeof embeddingProviders;
      const ep = embeddingProviders[epKey];
      if (!ep) {
        _rebuildingProviders.delete(providerKey);
        return;
      }

      const existing = state.dlcIndexers?.get(providerKey);
      const dlcIndexer = existing ?? buildDlcIndexer(epKey);
      if (!dlcIndexer) {
        _rebuildingProviders.delete(providerKey);
        return;
      }
      if (!existing) {
        state.dlcIndexers?.set(providerKey, dlcIndexer);
      }

      const begin = () => {
        // Until this build runs to the end, every checkpoint and flush
        // records the store as incomplete: a restart in between must not
        // find a partial index that claims to be whole (#694). The indexer
        // marks it complete once its pass finishes; the flush below
        // persists that.
        registry.storeFor(providerKey, ep.dimensions).markBuildIncomplete();
        return existing ? dlcIndexer.rebuildAll() : dlcIndexer.start();
      };
      const recorded = _staleStores.has(providerKey)
        ? ensurePendingRebuild(ssAdapter, embeddingsBaseDir, providerKey)
        : null;
      _rebuildPreflights.set(
        providerKey,
        recorded
          ? recorded.then(
              () => null,
              (err: unknown) =>
                err instanceof Error ? err.message : String(err),
            )
          : Promise.resolve(null),
      );
      const work: Promise<boolean> = recorded
        ? recorded.then(
            async () => {
              if (closed) return false;
              await begin();
              return true;
            },
            (err: unknown) => {
              // Not started, so not kept: a later attempt starts it afresh.
              if (
                !existing &&
                state.dlcIndexers?.get(providerKey) === dlcIndexer
              ) {
                state.dlcIndexers.delete(providerKey);
              }
              throw err;
            },
          )
        : begin().then(() => true);

      work
        .then((ran) => {
          if (!ran) return;
          // A rebuild that stop() cut short returns as if it had finished.
          // Only teardown stops a DLC indexer, so a closed wiring means the
          // index is partial: leave it unready and the banner up, and touch
          // nothing that teardown is closing. The next session finishes it.
          if (closed) return;
          const completion = (async () => {
            const dlcStore = registry.storeFor(providerKey, ep.dimensions);
            await dlcStore.flush();
            // The rebuild owed since a discard is now on disk, but only
            // once the build is whole: until then the next start resumes.
            if (dlcStore.isBuildComplete()) {
              _staleStores.delete(providerKey);
              await ssAdapter
                .remove(rebuildPendingPath(embeddingsBaseDir, providerKey))
                .catch(() => {});
            }
            // Teardown may have started during the flush. It waits for this
            // step, but it must not find the provider swapped in behind it.
            if (closed) return;
            // The indexer leaves the store incomplete when the model is
            // not available. Whatever the
            // store holds is then partial, or empty: report it, never
            // serve it as ready (#694). The next start resumes it when
            // the store holds records or a rebuild is owed.
            if (!dlcStore.isBuildComplete()) {
              _rebuildErrors.set(
                providerKey,
                "the embedding model was not available, so the index build did not finish",
              );
              logger.warn(
                "semantic-search: DLC rebuild did not run to the end",
                {
                  providerKey,
                },
              );
              return;
            }
            const unreadable = dlcStore.unreadablePaths();
            if (unreadable.length > 0) {
              // Certified without them (#694): say which notes are
              // missing from search until the next pass reads them.
              logger.warn("semantic-search: index built without some notes", {
                providerKey,
                count: unreadable.length,
                paths: unreadable.slice(0, 20),
              });
              new Notice(unreadableNotesNotice(unreadable), 15_000);
            }
            registry.markReady(providerKey);
            if (state.pendingProvider === providerKey) {
              state.pendingProvider = null;
              state.pendingProviderStartedAt = null;
            }
            if (state.chooser) {
              state.provider = state.chooser(state.settings);
            }
          })();
          _completingRebuilds.add(completion);
          return completion.finally(() => {
            _completingRebuilds.delete(completion);
          });
        })
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          _rebuildErrors.set(providerKey, message);
          logger.error("semantic-search: DLC rebuild failed", {
            providerKey,
            error: message,
          });
        })
        .finally(() => {
          _rebuildingProviders.delete(providerKey);
        });
    };

    // Auto-subscribe active DLC provider at plugin load when its
    // store already has content. Subscribes to vault events and runs the
    // session-start pass, as the native indexer does: files whose stored
    // mtime matches are skipped unread, so an index that an interrupted
    // build left partial is completed. Deferred to onLayoutReady to
    // match the same vault-scan-ready guarantee as the migration
    // auto-trigger below.
    const _autoSubscribeDlc = (
      providerKey: keyof typeof embeddingProviders,
    ): void => {
      if (state.dlcIndexers?.has(providerKey)) return;
      const dlcIndexer = buildDlcIndexer(providerKey);
      if (!dlcIndexer) return;
      state.dlcIndexers?.set(providerKey, dlcIndexer);
      plugin.app.workspace.onLayoutReady(() => {
        if (closed) return;
        dlcIndexer.start().catch((err) => {
          logger.error("semantic-search: DLC auto-subscribe failed", {
            providerKey,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      });
    };

    for (const key of [
      "embedding-gemma-300m",
      "multilingual-e5-base",
    ] as const) {
      // Auto-subscribe only when the provider is currently active AND
      // its store is ready (probe pass found a current store with
      // records). Inactive providers stay dormant — the user can
      // switch into them, which routes through startRebuildFor and
      // lazily starts the indexer at that point.
      const isActive = settingToRegistryKey[state.settings.provider] === key;
      if (isActive && registry.isReady(key)) {
        _autoSubscribeDlc(key);
      }
    }

    // B3: Trigger rebuild for the active provider's store that was just
    // wiped by the migration. Deferred to onLayoutReady because
    // vault.getMarkdownFiles() can return an empty/partial snapshot
    // during onload() — Obsidian's vault scan is still in flight.
    // Firing earlier silently produces a 0-chunk rebuild and the .then()
    // flush writes an empty store.
    // A pending rebuild may also date from an earlier start that closed
    // before this callback ran (#680).
    const activeRegistryKey = settingToRegistryKey[state.settings.provider];
    announceStaleStores(activeRegistryKey ?? null);
    if (activeRegistryKey === "native-minilm-l6-v2") {
      if (staleProviderKeys.includes(activeRegistryKey)) {
        plugin.app.workspace.onLayoutReady(() => {
          state.startIndexerIfNeeded?.();
        });
      }
    } else if (
      activeRegistryKey &&
      (staleProviderKeys.includes(activeRegistryKey) ||
        rebuildPendingKeys.includes(activeRegistryKey))
    ) {
      _queuedRebuilds.add(activeRegistryKey);
      plugin.app.workspace.onLayoutReady(() => {
        _queuedRebuilds.delete(activeRegistryKey);
        state.startRebuildFor?.(activeRegistryKey);
      });
    } else if (
      activeRegistryKey &&
      incompleteProviderKeys.includes(activeRegistryKey)
    ) {
      // #694: the active DLC index was left partial (a restart in the
      // middle of its build). Resume it: start() skips every file whose
      // stored mtime matches, so only the missing ones are embedded.
      _queuedRebuilds.add(activeRegistryKey);
      plugin.app.workspace.onLayoutReady(() => {
        _queuedRebuilds.delete(activeRegistryKey);
        state.startRebuildFor?.(activeRegistryKey);
      });
    }

    // Purge hook for the hidden-folder settings UI (ADR-0020 §D15).
    // Deliberately NOT subscribed to a settings event: the UI awaits
    // this, so a failed purge surfaces where the user just clicked
    // rather than in a log nobody reads.
    state.purgeExcludedFolders = async () => {
      // Refresh first. The UI has just written the list, and this is
      // also what brings the vault-wide policy — the one the indexer
      // reads — up to date for every file indexed from here on.
      const policy = await policyProvider.refresh();
      return purgeExcludedFromStores(registry, policy);
    };

    state.teardown = async () => {
      closed = true;
      uninstallVectorProbe?.();
      // Restore first: the stops below wait for pending rebuilds, and
      // Obsidian does not wait for onunload. A late release finds no
      // holder left and does not restore a second time.
      throttleGuard.releaseAll();
      // Always, not only after the first search: the settings "Rebuild"
      // button runs `rebuildAll()` on this indexer before any search has
      // started it, and stop() waits for that rebuild's writes.
      try {
        await indexer.stop();
      } catch {
        // best-effort
      }
      // Stop every persistent DLC indexer so its debounced flush
      // drains to disk before the plugin unloads.
      if (state.dlcIndexers) {
        for (const [providerKey, dlcIndexer] of state.dlcIndexers) {
          try {
            await dlcIndexer.stop();
          } catch (err) {
            logger.warn("semantic-search: DLC indexer stop failed", {
              providerKey,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        state.dlcIndexers.clear();
      }
      // A rebuild that stop() cut short takes the closed path at once. One
      // that had already finished may be mid-flush, and closing the registry
      // under it would let it write after teardown. Nothing here holds it
      // up: its rebuild is over and only the flush is left.
      await Promise.allSettled([..._completingRebuilds]);
      // Release the models: the ONNX sessions live outside the JavaScript
      // heap and survive the plugin instance otherwise (ADR-0032).
      for (const [providerKey, ep] of Object.entries(embeddingProviders)) {
        try {
          await ep.unload?.();
        } catch (err) {
          logger.warn("semantic-search: provider unload failed", {
            providerKey,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      try {
        await embedder.unload();
      } catch {
        // best-effort
      }
      try {
        await registry.closeAll();
      } catch {
        // best-effort
      }
    };

    logger.info("semantic-search: started", {
      provider: state.settings.provider,
    });
    return state;
  } else {
    announceStaleStores(null);
    uninstallVectorProbe?.();
    logger.error("Semantic search setup failed", {
      error: semanticResult.error,
    });
  }
  return undefined;
}

/** Vector dimensions per provider key. */
const PROVIDER_DIMS = {
  "native-minilm-l6-v2": 384,
  "embedding-gemma-300m": 768,
  "multilingual-e5-base": 768,
} as const satisfies Record<ProviderKey, number>;

/**
 * Drop every embedding under a hidden folder, across every provider
 * store, and return how many paths were removed (ADR-0020 §D15).
 *
 * Extracted from the settings hook for the same reason
 * `probeAndWipeStaleStores` is: it is the destructive half, and it is
 * worth testing against an in-memory adapter rather than only through a
 * live plugin.
 *
 * Every provider is swept, not just the active one. A store the user
 * switched away from keeps its records, and "the folder is hidden unless
 * you switch back to the provider you used last month" is not a policy.
 * Smart Connections is the one index this cannot reach — it is
 * third-party and gets filtered at query time instead.
 */
export async function purgeExcludedFromStores(
  registry: EmbeddingStoreRegistry,
  policy: PathPolicy,
): Promise<number> {
  if (policy.isEmpty) return 0;
  let removed = 0;
  const failures: string[] = [];
  for (const key of ALL_PROVIDER_KEYS) {
    const store = registry.storeFor(key, PROVIDER_DIMS[key]);
    // Skip a store that is empty in memory AND absent on disk: probing
    // is a sidecar read, while initializing would pull the whole bin of
    // a provider this vault may never have used.
    if (store.size() === 0 && (await store.probe()) === null) continue;
    // One index that cannot be purged (a stale one whose rebuild cannot
    // be recorded, #680) does not keep the others holding the hidden
    // notes: purge the rest, then report it where the user clicked.
    try {
      removed += await store.purge((path) => policy.isExcluded(path));
    } catch (err) {
      failures.push(
        `${key}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `hidden folders could not be removed from every semantic index (${failures.join("; ")})`,
    );
  }
  return removed;
}

/**
 * Probe each provider's store via its cheap metadata sidecar (never the
 * bin), mark current non-empty stores ready, and silently wipe stores
 * whose on-disk format predates FORMAT_VERSION or whose vectors predate
 * the provider's vector revision. Embedding data is fully
 * re-derivable from the vault, so an upgrade wipe loses nothing and
 * needs no user confirmation. Extracted from wireSemanticSearch so this
 * (the riskiest startup path) is unit-testable with an in-memory adapter.
 */
/**
 * Write {@link rebuildPendingPath} and check it landed. Throws when it
 * did not, so the caller can leave the store untouched.
 */
/**
 * {@link recordPendingRebuild} unless the marker is already on disk: a
 * record that exists is not put at risk by writing it again.
 */
export async function ensurePendingRebuild(
  adapter: VaultAdapter,
  baseDir: string,
  key: string,
): Promise<void> {
  const present = await adapter
    .exists(rebuildPendingPath(baseDir, key))
    .catch(() => false);
  if (!present) await recordPendingRebuild(adapter, baseDir, key);
}

export async function recordPendingRebuild(
  adapter: VaultAdapter,
  baseDir: string,
  key: string,
): Promise<void> {
  const pending = rebuildPendingPath(baseDir, key);
  try {
    await adapter.mkdir(`${baseDir}/${key}`);
    await adapter.write(pending, "");
    if (!(await adapter.exists(pending))) {
      throw new Error("the marker is missing after its write");
    }
  } catch (err) {
    throw new Error(
      `could not record the rebuild on disk, so it did not start: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function probeAndWipeStaleStores(
  registry: EmbeddingStoreRegistry,
  adapter: VaultAdapter,
  baseDir: string,
): Promise<{
  staleKeys: ProviderKey[];
  /** The stale stores whose vectors predate the provider's revision. */
  outdatedVectorKeys: ProviderKey[];
  /**
   * DLC stores discarded at this start or an earlier one whose rebuild
   * has not finished yet: their {@link rebuildPendingPath} file exists.
   */
  rebuildPendingKeys: ProviderKey[];
  /**
   * Current stores holding records whose last full build did not run to
   * the end (#694). Left unready: the caller resumes the active one.
   */
  incompleteKeys: ProviderKey[];
  probedCounts: Partial<Record<ProviderKey, number>>;
}> {
  const staleKeys: ProviderKey[] = [];
  const incompleteKeys: ProviderKey[] = [];
  const outdatedVectorKeys: ProviderKey[] = [];
  const probedCounts: Partial<Record<ProviderKey, number>> = {};
  for (const key of ALL_PROVIDER_KEYS) {
    const probed = await registry.storeFor(key, PROVIDER_DIMS[key]).probe();
    if (!probed) {
      // probe() answers null for a store that is absent and for one a
      // crash left mid-flush. The second is a build to redo: its next
      // init() discards the records, so the resume rebuilds from zero.
      if (
        key !== "native-minilm-l6-v2" &&
        (await adapter
          .exists(`${baseDir}/${key}/embeddings.index.json.writing`)
          .catch(() => false))
      ) {
        incompleteKeys.push(key);
      }
      continue;
    }
    // Older layout, or vectors an earlier build of this provider made.
    if (
      probed.version < FORMAT_VERSION ||
      (probed.version === FORMAT_VERSION &&
        probed.revision < vectorRevisionFor(key))
    ) {
      staleKeys.push(key);
      if (probed.revision < vectorRevisionFor(key)) {
        outdatedVectorKeys.push(key);
      }
    } else if (
      probed.version === FORMAT_VERSION &&
      probed.revision === vectorRevisionFor(key) &&
      // A finished build of a vault with no notes holds no records and
      // is still an index; an unfinished one with none is nothing yet.
      (probed.recordCount > 0 || probed.complete)
    ) {
      // A build checkpoints partial records to disk (#671), so records
      // alone do not make an index whole: only the completion marker does.
      if (probed.complete) registry.markReady(key);
      else incompleteKeys.push(key);
      probedCounts[key] = probed.recordCount;
    }
  }

  for (const key of staleKeys) {
    const dirPath = `${baseDir}/${key}`;
    // Record the owed rebuild before discarding anything, so a restart
    // in between cannot lose it. The native index needs none: its
    // indexer starts on the first search whatever the store holds.
    // If that record cannot be written, keep the stale store: it is not
    // served (it is not marked ready), and the next start finds it
    // stale again and retries, where a wipe would leave it "never built".
    if (key !== "native-minilm-l6-v2") {
      try {
        await recordPendingRebuild(adapter, baseDir, key);
      } catch (err) {
        logger.warn(
          "semantic-search: failed to record a pending rebuild, stale index kept",
          {
            dir: dirPath,
            error: err instanceof Error ? err.message : String(err),
          },
        );
        continue;
      }
    }
    try {
      // A stale store may be in the legacy single-pair layout, the
      // segmented layout, or (mid-migration) both — remove every
      // candidate file, tolerating absence.
      const targets = [
        `${dirPath}/embeddings.bin`,
        `${dirPath}/embeddings.index.json`,
        `${dirPath}/embeddings.index.json.writing`,
        `${dirPath}/mtimes.json`,
        `${dirPath}/embeddings.meta.json`,
      ];
      for (let seg = 0; seg < SEGMENT_COUNT; seg++) {
        targets.push(
          `${dirPath}/embeddings.seg${seg}.bin`,
          `${dirPath}/embeddings.seg${seg}.index.json`,
        );
      }
      for (const target of targets) {
        await adapter.remove(target).catch(() => {});
      }
    } catch (err) {
      logger.warn("semantic-search: failed to wipe stale index directory", {
        dir: dirPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const rebuildPendingKeys: ProviderKey[] = [];
  for (const key of ALL_PROVIDER_KEYS) {
    if (key === "native-minilm-l6-v2") continue;
    if (
      await adapter.exists(rebuildPendingPath(baseDir, key)).catch(() => false)
    ) {
      rebuildPendingKeys.push(key);
    }
  }

  return {
    staleKeys,
    outdatedVectorKeys,
    incompleteKeys,
    rebuildPendingKeys,
    probedCounts,
  };
}
