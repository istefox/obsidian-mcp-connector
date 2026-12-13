# ADR-0037: Key a remote embedding index by server, model and width, normalize on the client, prompt queries only, and bound what one request asks for

- **Status:** Accepted (PR #689)
- **Date:** 2026-12-13
- **Scope:** The `remote` semantic-search provider, which embeds through any OpenAI-compatible `/v1/embeddings` server the user runs (LM Studio, llama.cpp, Ollama, text-embeddings-inference)
- **Relates to:** [ADR-0034](/docs/architecture/ADR-0034-embeddinggemma-sentence-embedding.md) (per-provider stores and vector revisions, which this reuses)

## Context

The bundled providers fix their model, width, prompting and input limits in code, so a store key like `embedding-gemma-300m` says everything about the vectors inside. A remote provider fixes none of these. The user chooses the server and the model, the server chooses what the model's name means, and the plugin finds out the width by asking. Four things that the bundled providers get for free have to be decided here:

- which settings identify an index;
- who guarantees unit-length vectors;
- how instruction-tuned embedders are prompted;
- how large one request may get.

## Decision

1. **The store key is `remote-<slug>-<hash>-<width>`, where the hash covers the server and the exact model id.**
   - The hash is 64-bit FNV-1a over `<endpoint>\n<model id>`. It isn't a security boundary. It only has to keep the handful of models one vault sees in separate stores.
   - The endpoint is the embeddings URL the configured address resolves to, normalized by WHATWG `URL`: host lowercased, default port dropped. A trailing slash, `/v1` or the full endpoint path is the same server. `localhost` and `127.0.0.1` are not, because nothing short of resolving the name says they are, and a spurious rebuild is the cheap side of that mistake.
   - The model id alone is not an identity. It is an alias the server picks, and two servers can serve different weights under one name.
   - The slug (lowercased, punctuation collapsed, cut at 40) only makes the folder readable. It is lossy, so it is never the identity: `org/model` and `org-model` share a slug but not a key.
   - The width is in the key so that a model with another output width starts a fresh store instead of appending vectors the store would refuse.
   - Not in the key: API key, timeouts, batch sizes and the query instruction. They change how requests are made, not which vectors come back. A change to any of them keeps the index, and reaches the existing provider through a config source it reads on every call.
   - One key derivation (`remoteStoreFor`) serves the wiring, `applySettings`, the settings panel and `search_vault_smart`.
   - Only the selected remote index has a live indexer. Switching server, model or provider stops the others, so a server the user moved away from receives no more notes. Their stores stay on disk, and switching back reuses them.
2. **Vectors are L2-normalized on the client.**
   The store scores with a bare dot product, which is cosine similarity only for unit vectors, and servers disagree about whether they normalize. Normalizing an already-normalized vector changes nothing. A response containing any value that is not a finite float32 is refused whole, checked after conversion to float32. A JSON number above 3.4e38 is a finite double that becomes `Infinity` in the store, and the base64 form can carry NaN directly. Results are placed by the response's `index` field, so a reordered or short response is an error, not a misaligned index.
3. **Only queries get an instruction.**
   A query is sent as `Instruct: <instruction>\nQuery: <text>`, which is the format instruction-tuned retrieval embedders such as Qwen3-Embedding and gte-Qwen2 document for queries. Passages go in unchanged. The instruction is editable, so a non-English vault can phrase it in the vault's language, and an empty instruction sends the query bare. It is not part of the store key, because it doesn't touch any stored vector.
4. **Two size limits, with defaults above anything the chunker legitimately produces.**
   The chunker keeps an oversized code fence whole. A note that is one long `dataviewjs` block therefore reaches the embedder as one chunk many times its token budget. The bundled ONNX providers truncate that at the tokenizer. A remote server accepts it, and a large model on a consumer GPU runs out of memory and fails the request. Retrying fails at the same chunk.
   - `maxInputChars` (6,000) clamps one text, before the instruction prefix, so the prompt is never what gets cut.
   - `maxRequestChars` (24,000) bounds one HTTP request. `batchSize` (8) alone doesn't bound the work a request asks for: total sequence length across the batch is what has to fit in the KV cache. So batches are packed by size as well as by count.
   - Batches run one after another, since the server is typically one GPU.

## Consequences

- Changing the model, or the address in a way that isn't just a different spelling of the same endpoint, builds a new index. The old one stays on disk until the user deletes it, and switching back to it costs nothing.
- An index built through `localhost` is not found through `127.0.0.1`. That costs a rebuild, never wrong vectors.
- A server that stops normalizing, or returns its vectors in another order, doesn't silently corrupt search.
- Changing the query instruction takes effect on the next query, with no rebuild. Stored passages are the same either way.
- Chunks longer than `maxInputChars` are embedded from their first 6,000 characters. The logs report how many were cut. Prose chunks at the default 512-token budget run to about 3,500 characters, so in practice this cuts only oversized code fences.
- The API key is stored in plain text in `data.json`, like the MCP tokens, and the README says so. Moving it to Obsidian's secret storage, with a fallback for app versions without it, is a separate change.
- Notes and queries go to whatever address the user configures. The settings say so next to the address field, and say "unencrypted" when a non-loopback address uses plain `http://`.
