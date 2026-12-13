# ADR-0034: Run EmbeddingGemma on WASM, read its sentence_embedding output, and rebuild one provider's index without the others

- **Status:** Accepted and implemented
- **Date:** 2026-10-25
- **Scope:** How the EmbeddingGemma provider turns model output into a vector, and how a store finds out that its stored vectors are stale when the layout has not changed
- **Relates to:** [ADR-0032](/docs/architecture/ADR-0032-release-the-instance-at-unload.md) (pipeline disposal, which this keeps)

## Context

A user rebuilt a 7,995-file vault with EmbeddingGemma on 3.1.1 and got near-random results. Every note scored between 0.85 and 0.89 against any query, a nonsense query scored 0.79, and a note's exact title did not bring that note up. The report is in a comment on #597.

All three Transformers.js providers call the feature-extraction pipeline with `pooling: "mean"`. In Transformers.js 4.2.0 that pipeline takes `last_hidden_state`, mean-pools it and normalizes it (`src/pipelines/feature-extraction.js`). This is verified in the installed package.

EmbeddingGemma is a sentence-transformers model, and its sentence vector is mean pooling followed by two Dense projections and a normalize step. The onnx-community export returns that finished vector as a second graph output, `sentence_embedding`. Its model card reads it with `AutoModel`, not with the pipeline. The q4 and q8 graphs do return it: we checked both outputs on a real machine. So the plugin indexed and searched with vectors that never went through the projections. MiniLM and multilingual-e5 have no projection layers, so mean pooling is their real output and they are not affected.

The same pipeline also ignores the `max_length` it is given: it calls the tokenizer with `padding` and `truncation` only. The per-backend cap (512 on WASM, for #202) therefore was never applied by the pipeline. The chunker sizing chunks from that cap is what kept inputs short.

The fix changes every vector Gemma produces, so stored Gemma vectors have to go. The only invalidation the store had was `FORMAT_VERSION`, which is global. Bumping it would also rebuild every MiniLM and e5 index, which costs every user a full reindex for a change that does not touch them.

### What a test on real hardware showed

We built the branch on a Mac (Apple Silicon, Electron, onnxruntime-web 1.26.0) and indexed a 12-note test vault. Eight queries each had an obvious expected note, and one query was nonsense.

| Run                                            | Expected note first | Nonsense query, best score |
| ---------------------------------------------- | ------------------- | -------------------------- |
| WebGPU, q4, `sentence_embedding`               | 1 of 7              | 0.44                       |
| WebGPU, q8, `sentence_embedding`               | 1 of 7              | 0.35                       |
| WASM, q8, `sentence_embedding`                 | 7 of 7              | 0.17                       |
| Node CPU, fp32 / q8 / q4, `sentence_embedding` | 6 / 7 / 6 of 7      | 0.15 / 0.16 / 0.17         |
| Node CPU, fp32 / q8 / q4, mean pooling         | 7 / 7 / 6 of 7      | 0.50 / 0.49 / 0.50         |

So the WebGPU execution provider is what broke the rankings, not quantization: the same q8 file ranks correctly on WASM and randomly on WebGPU. In Node on the CPU, `sentence_embedding` and mean pooling both rank well. `sentence_embedding` separates the hits from the nonsense far better (0.6–0.7 against 0.16, compared with about 0.5 for the nonsense under mean pooling). On a Mac the plugin picks WebGPU automatically, so it is the likely main cause of the #597 report. We do not know for sure which backend that reporter was on.

## Decision

0. **EmbeddingGemma always runs on WASM.**
   Its model downloader passes `backend: "wasm"` to the pipeline factory, and the provider takes its input cap from the WASM entry (512 tokens). The ONNX environment is still resolved once for the whole plugin, so MiniLM and multilingual-e5 keep WebGPU where it was resolved. We have not checked whether e5 has the same problem on WebGPU.

1. **The Gemma provider reads `sentence_embedding`.**
   `withSentenceEmbedding` wraps the pipeline factory. It keeps the pipeline object, uses its tokenizer and model directly, and returns the `sentence_embedding` rows. It normalizes them when the caller asks, which every caller does.
   Loading, download progress and `dispose()` still go through the pipeline object, so ADR-0032 is unchanged.
2. **No fallback.**
   If the model returns no `sentence_embedding`, the embed call throws. Falling back to mean pooling would silently rebuild the index this fix exists to replace.
3. **The tokenizer gets `max_length`.**
   The wrapper passes it through, so the cap the provider declares is the cap that applies.
4. **Stores carry a vector revision next to the format version.**
   `vectorRevision` is a per-provider number, written to the meta sidecar and to every segment index. A store written before this field reads as revision 0. At startup, `probeAndWipeStaleStores` wipes a store whose revision is below its provider's, the same way it wipes an older format, and the active provider rebuilds through the existing path. A segment that is loaded with a different revision is treated as a version mismatch.
   `embedding-gemma-300m` goes to revision 2 (revision 1, `sentence_embedding` still on WebGPU, only existed on test builds). The other providers stay at 0.
5. **`FORMAT_VERSION` stays 4.**
   It still means the on-disk layout. The vector revision means "the same model now gives different vectors".

## Consequences

- EmbeddingGemma users get one automatic rebuild of the Gemma index after updating, with the same notice an upgrade wipe already shows. Nobody else reindexes.
- On machines that had WebGPU, Gemma indexing is slower and its chunks hold up to 512 tokens instead of 2048. Going back to WebGPU needs a test like the table above passing on that path first.
- Running a WASM session inside an environment configured for WebGPU (the JSEP build, with no thread count set) is a combination the test above did not cover: there the whole plugin was forced to WASM. It has to be tested on a real build before release.
- If the export ever drops `sentence_embedding`, Gemma indexing fails loudly instead of degrading.
- The next time a provider's vectors change (a different dtype, prefix or model build), bumping its entry in `PROVIDER_VECTOR_REVISION` is the whole migration.
- Downgrading to a build before this one leaves a revision-1 store. Older code ignores the field and reads the vectors as its own. Search quality on the downgraded build is then what it was before, and nothing breaks.
- EmbeddingGemma 2 (#610) should read the same output. The wrapper is written for that.

## Alternatives considered

- **Bumping `FORMAT_VERSION`.** Rejected. It forces every provider to reindex.
- **A new provider key for Gemma.** Rejected. The key is stored in settings and names the index directory, so this would mean a settings migration and an orphaned directory.
- **Keeping WebGPU with q8 weights.** Rejected. It was tested and ranked as badly as q4.
- **Forcing WASM for every provider.** Not chosen for now. Only Gemma was shown to be broken on WebGPU, and MiniLM and e5 would lose the GPU without evidence that they need to.
- **Applying the Dense projections in JavaScript.** Rejected. The export already does it in the graph, and doing it again in JavaScript would mean shipping the weights twice.

## Addendum 2026-12-13: no quantized weights on WebGPU, for any model (#680)

### What the vector probe showed

The vector probe (`scripts/vector-probe/`, #680) embeds the same sentences with this plugin's bundle on WebGPU and on WASM, inside Obsidian, and compares the vectors. It ran on 2026-12-13 on a machine that resolves WebGPU, with 8 sentences and an agreement threshold of cosine 0.99. The ranking column is how many of 8 queries put the right note first.

| Model | Weights | Cosine WebGPU against WASM (min / mean) | Ranking WebGPU | Ranking WASM |
| --- | --- | --- | --- | --- |
| MiniLM | none stated (fp32 on WebGPU) | 1.0000 / 1.0000 | 8/8 | 8/8 |
| MiniLM | fp32 on both | 1.0000 / 1.0000 | 8/8 | 8/8 |
| MiniLM | q8 on both | -0.0775 / 0.0263 | 1/8 | 8/8 |
| Multilingual E5 base | q8 on both, as shipped | 0.6913 / 0.7320 | 1/8 | 8/8 |
| EmbeddingGemma | q8 on both | mean -0.0004 | 0/8 | 8/8 |
| EmbeddingGemma | q4 on both | mean 0.0478 | 1/8 | 8/8 |

No run returned NaN or Infinity. The WebGPU side ran on the main thread and the WASM side in an embedding worker, as production does.

So the fault this ADR found in EmbeddingGemma is not Gemma's. Every quantized weight file gives wrong vectors on the WebGPU execution provider in this environment, MiniLM's included, and fp32 is exact. Multilingual E5 shipped with q8 on WebGPU: on a machine with a GPU its index ranked notes close to at random, with no error anywhere.

### Decision

6. **One rule: a model whose WebGPU weights are not fp32 runs on WASM.**
   `wasmPinForDtype` (`services/embedder.ts`) reads the model's dtype and answers `"wasm"` or nothing. The rule is "fp32 only", not a list of the precisions seen to fail: fp16 and the mixed ones were not measured, and an unmeasured precision does not get the benefit of the doubt.
7. **No dtype for WebGPU counts as fp32.**
   That is transformers.js' default on every device but WASM, and it is how MiniLM loads. It is an assumption about the library. The probe's MiniLM row is what would show it changing.
8. **The rule is applied by the model downloader, not by a pipeline factory.**
   The downloader is where a model's dtype is fixed, and every DLC model loads through one. The pin then travels in the load options, so the worker factory, its main-thread fallbacks and the `model backend` log line all agree. A factory that applied the rule itself would also reroute the probe, which asks the same factory for a quantized load on WebGPU: both sides would run on WASM and the broken case would read as fixed. Tests hold this on both ends.
9. **Today this moves Multilingual E5 only.**
   E5 goes to WASM in an embedding worker (ADR-0036) with the q8 file it already downloaded. MiniLM states no dtype and stays on WebGPU. EmbeddingGemma keeps its own explicit pin from decision 1 of the first part, which the rule would give it anyway.
10. **`multilingual-e5-base` goes to vector revision 1.**
    Its stored vectors are replaced. There is no user setting for the backend, so there is nothing for the rule to override; if one is ever added, the rule wins and logs it.

### Consequences

- Every Multilingual E5 user gets one rebuild after updating, **including those on a machine with no WebGPU, whose index was correct**. The store does not record which backend made a vector, and telling the two apart would have needed a format change. The cost was accepted knowingly (decision of 2026-12-13).
- On a machine with WebGPU the E5 rebuild is slower than the one it replaces: it runs on the CPU, and on a large vault it can take hours. The startup notice says so in its own sentence instead of "index format upgraded". The existing checkpoint and resume (ADR-0036) apply.
- Only the active provider rebuilds by itself. An E5 index that is discarded while another provider is selected is rebuilt when E5 is selected again.
- The WebGPU entry of a quantized dtype is no longer loaded in production. It stays in the dtype record because it is what the rule reads and what the probe forces on that backend.
- Running E5 at fp32 on WebGPU would keep the GPU, at a 1.11 GB download. It was not measured and is not done here. The probe can answer it: an fp32 row for E5 that passes is the evidence it would need.
- A model that is added later with quantized WebGPU weights is pinned without anyone having to remember this ADR. A model added with a differing input cap per backend still has to pass the same backend to its provider, as E5 and Gemma do.
- "Forcing WASM for every provider", rejected above for lack of evidence, is still not what this does: fp32 on WebGPU is measured correct and MiniLM keeps it.
