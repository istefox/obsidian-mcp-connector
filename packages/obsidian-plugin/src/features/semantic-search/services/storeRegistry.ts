import { logger } from "$/shared/logger";
import {
  createEmbeddingStore,
  type EmbeddingStore,
  type VaultAdapter,
} from "./store";

/**
 * Vector revision per provider key (see `vectorRevision` in store.ts).
 * A key that is not listed is at revision 0.
 *
 * embedding-gemma-300m 2: vectors come from the model's
 * `sentence_embedding` output instead of mean-pooled token states, and
 * are computed on WASM instead of WebGPU, so every stored Gemma vector
 * is replaced. (Revision 1, sentence_embedding on WebGPU, only existed
 * on test builds.)
 *
 * multilingual-e5-base 1: vectors are computed on WASM. Its q8 weights
 * on WebGPU ranked notes at random (#680, ADR-0034). The store does not
 * record which backend made a vector, so this also replaces indexes
 * built on machines without WebGPU, which were correct: accepted,
 * against a format change to tell the two apart.
 */
export const PROVIDER_VECTOR_REVISION: Readonly<Record<string, number>> = {
  "embedding-gemma-300m": 2,
  "multilingual-e5-base": 1,
};

export const vectorRevisionFor = (providerKey: string): number =>
  PROVIDER_VECTOR_REVISION[providerKey] ?? 0;

export interface EmbeddingStoreRegistry {
  storeFor(providerKey: string, vectorDim: number): EmbeddingStore;
  markReady(providerKey: string): void;
  isReady(providerKey: string): boolean;
  close(providerKey: string): Promise<void>;
  closeAll(): Promise<void>;
}

class EmbeddingStoreRegistryImpl implements EmbeddingStoreRegistry {
  private stores = new Map<string, EmbeddingStore>();
  private ready = new Set<string>();

  constructor(
    private adapter: VaultAdapter,
    private baseDir: string,
    private beforeVersionDiscard?: (providerKey: string) => Promise<void>,
  ) {}

  storeFor(providerKey: string, vectorDim: number): EmbeddingStore {
    const existing = this.stores.get(providerKey);
    if (existing) return existing;
    const store = createEmbeddingStore({
      adapter: this.adapter,
      binPath: `${this.baseDir}/${providerKey}/embeddings.bin`,
      indexPath: `${this.baseDir}/${providerKey}/embeddings.index.json`,
      vectorDim,
      vectorRevision: vectorRevisionFor(providerKey),
      beforeVersionDiscard: this.beforeVersionDiscard
        ? () => this.beforeVersionDiscard!(providerKey)
        : undefined,
    });
    this.stores.set(providerKey, store);
    return store;
  }

  markReady(providerKey: string): void {
    this.ready.add(providerKey);
  }

  isReady(providerKey: string): boolean {
    return this.ready.has(providerKey);
  }

  async close(providerKey: string): Promise<void> {
    const store = this.stores.get(providerKey);
    if (!store) return;
    await store.close();
    this.stores.delete(providerKey);
    this.ready.delete(providerKey);
  }

  async closeAll(): Promise<void> {
    const keys = Array.from(this.stores.keys());
    await Promise.all(keys.map((k) => this.close(k)));
  }
}

/**
 * `beforeVersionDiscard` runs before a store of this registry discards
 * records an older format or vector revision wrote (see
 * `EmbeddingStoreOpts.beforeVersionDiscard`).
 */
export function createEmbeddingStoreRegistry(
  adapter: VaultAdapter,
  baseDir: string,
  beforeVersionDiscard?: (providerKey: string) => Promise<void>,
): EmbeddingStoreRegistry {
  return new EmbeddingStoreRegistryImpl(adapter, baseDir, beforeVersionDiscard);
}

/**
 * One-time migration: moves the v1 flat store pair
 * (`${pluginDir}/embeddings.bin` + `embeddings.index.json`) to the
 * per-providerKey directory (`embeddings/native-minilm-l6-v2/`).
 * Idempotent: no-op when the flat bin is absent.
 * Failures are logged and swallowed — the re-index banner handles
 * the case where the store is absent at the new path.
 */
export async function migrateV1FlatStore(
  adapter: VaultAdapter,
  pluginDir: string,
): Promise<void> {
  const srcBin = `${pluginDir}/embeddings.bin`;
  try {
    if (!(await adapter.exists(srcBin))) return;

    const srcIndex = `${pluginDir}/embeddings.index.json`;
    const dstDir = `${pluginDir}/embeddings/native-minilm-l6-v2`;

    const sentinelPath = `${dstDir}/.migrating`;

    // Sentinel-before-mutation, source-removal-after-commit (same
    // atomicity pattern as store.ts flush). Sources are only removed
    // once the sentinel is cleared, so a leftover sentinel means an
    // interrupted copy with sources still intact — safe to redo the
    // copy (idempotent overwrite) instead of abandoning the store to
    // a silent full re-index.
    const binData = await adapter.readBinary(srcBin);
    await adapter.mkdir(dstDir);
    await adapter.write(sentinelPath, "");
    await adapter.writeBinary(`${dstDir}/embeddings.bin`, binData);

    const hasIndex = await adapter.exists(srcIndex);
    if (hasIndex) {
      const indexData = await adapter.read(srcIndex);
      await adapter.write(`${dstDir}/embeddings.index.json`, indexData);
    }

    // Commit point: destination is complete.
    await adapter.remove(sentinelPath);

    // A crash between here and the last remove re-runs the migration on
    // next startup (srcBin still present), which overwrites the
    // destination with identical data.
    await adapter.remove(srcBin);
    if (hasIndex) await adapter.remove(srcIndex);
    logger.info(
      "semantic-search: v1 flat store migrated to per-provider directory",
      { pluginDir },
    );
  } catch (error) {
    logger.warn("v1 flat store migration failed; store will be re-indexed", {
      pluginDir,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
