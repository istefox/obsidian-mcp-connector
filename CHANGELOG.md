# Changelog

All notable changes to **MCP Connector** (formerly `obsidian-mcp-tools`) are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versioning follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- **A local semantic search rebuild can continue with less memory.** If an embedding worker reports an allocation failure and another worker is ready, the plugin releases the failing worker and retries its batch once on the smaller pool. Other inference errors still fail the call (#682).
- **Multilingual E5 no longer returns wrong search results on a machine with a GPU.** On WebGPU, quantized model weights give wrong vectors inside Obsidian: measured with the vector probe, Multilingual E5 put the right note first for 1 query out of 8 there, against 8 out of 8 on WASM, with no error and nothing in the log. A model whose WebGPU weights are not full precision now always runs on WASM, in a background worker. Today that moves Multilingual E5; MiniLM uses full-precision weights on WebGPU, measured correct, and stays there; EmbeddingGemma has run on WASM since 3.2.1. **The Multilingual E5 index is rebuilt once after updating**, on every machine, including those without a GPU where it was already correct, because the index does not record where its vectors were computed. If Multilingual E5 is not your selected provider, the rebuild waits until you select it again. The rebuild runs on the CPU and can take hours on a large vault; it saves its progress and resumes after a restart, including a restart that comes before it has started. No new download (#680, ADR-0034)
- **An EmbeddingGemma or Multilingual E5 index left half-built by a restart is no longer served as finished.** Since 3.4.0 a rebuild saves its progress every 5 minutes, and on the next start any saved index with records counted as ready, so a search after a restart in the middle of a build answered from part of the vault with no warning. The index now records whether its last build ran to the end. A partial index is not marked ready: if it belongs to the selected provider, its build resumes once Obsidian has loaded, skipping the notes already indexed, and `search_vault_smart` answers `index_building` until it finishes. A crash in the middle of a save now rebuilds the index instead of leaving it unbuilt. A note the build could not read (a locked or unreadable file) no longer counts as indexed: the index is served without it, a notice names it, and the next indexing pass reads it again. A finished index of a vault with no notes now stays ready after a restart. An index saved by an earlier release carries no such record, so on the first start after updating the selected provider's index goes through one quick check pass: notes already indexed are not embedded again, the model loads only if some note needs embedding, and search answers `index_building` until the pass ends (#694)

### Added

- **Optional "Full speed while rebuilding in the background" setting.** When the Obsidian window is hidden or covered, macOS moves its busy threads to the efficiency cores and an embedding rebuild runs about three times slower. With this option on (Settings, Semantic Search; off by default), the plugin switches Chromium's background throttling off while a rebuild runs and switches it back on when the rebuild finishes, fails, is stopped or the plugin unloads. Off keeps today's behaviour exactly. It applies to the next rebuild, needs no reload, and does nothing where Electron's `remote` is not available (mobile). Throttling is restored at the end of the rebuild, but a window that is already hidden is only demoted again the next time it is hidden

### Changed

- **The plugin does less work before Obsidian finishes loading it.** Every tool's argument schema was built when `main.js` was evaluated, before `onload`. Each is now built the first time it is needed: on the first MCP request, or on a settings page that lists tool descriptions. Loading `main.js` measured about 85 ms less CPU and about 19 MB less heap (215 to 131 ms, 47 to 28 MB, Node 22, minimum of 15 runs); the first request pays about 55 ms once instead, after Obsidian has finished starting. The tool list clients receive is byte-identical (#629)

### Fixed

- **Every JSON response from the MCP server now carries a `Content-Length` and is never chunked.** #693 reports 200 responses on a 3.4.0 Windows install that advertised `Transfer-Encoding: chunked` while the body had no chunk framing, so strict clients failed to parse them. The cause has not been reproduced: on macOS, under both Bun and Node, every response read off the socket was validly framed. Both MCP transports could still send a JSON response chunked, because they write its head before its length is known (modern `server/discover` and the protocol-version 400s did). JSON responses are now buffered and sent with an explicit length, which every HTTP/1.1 client parses; the body is a single message that was already in memory. SSE streams are left alone and keep their chunked framing. Whether this fixes #693 is still to be confirmed by the reporter (#693)

### Internal

- **Regression tests for HTTP response framing.** #693 reports 200 responses that carry `Transfer-Encoding: chunked` with a body that is not chunk-framed. New tests read every response shape as raw socket bytes, directly and through the broker, and fail unless it is framed one valid way: legacy `initialize`, `tools/list` and the SSE `activate_tool` reply, modern `server/discover`, and the protocol-version 400s. A strict Node `http.request` client must also complete each one. They also check that JSON is never chunked and that SSE stays chunked (#693)

## [3.4.0] — 2026-12-04

### Changed

- **Building an EmbeddingGemma or multilingual-e5 index no longer freezes Obsidian.** A full rebuild ran the model on the main thread for hours, so the interface, the MCP server and the shared broker stalled until it ended. Inference that runs on WASM now happens in background workers: EmbeddingGemma always, MiniLM and multilingual-e5 on a machine with no WebGPU. Up to four workers run at once, depending on cores and memory, and stop after a minute idle; search queries go ahead of indexing work. If a worker cannot start, the model runs on the main thread as before. The vectors are identical, so no index has to be rebuilt. Reported by @folotp, design proposed by @marcoaperez on #664 (#664, ADR-0036)
- **Rebuilding the EmbeddingGemma or multilingual-e5 index on embedding workers no longer slows down on long notes.** A note's chunks went to one worker at a time, so every 5-minute checkpoint waited for the longest note in flight on a single worker while the others sat idle, and the idle ones were then shut down and reloaded. A note's chunks are now spread across all the workers. Measured on a 271-note vault with three 300 KB transcripts, with the Obsidian window hidden: 44 chunks/min, against 35 before this fix and 23 with inference on the main thread, and the MCP server kept answering throughout (median 21 ms). Reported by @marcoaperez on #678
- **A long index rebuild saves its progress and resumes after a restart.** A rebuild wrote nothing to disk until it finished, so restarting Obsidian started it again from zero. The index is now saved every 5 minutes during a rebuild, with a log line giving files done, chunks and speed, and a restart skips the files already indexed (#664)

### Fixed

- **`activate_tool` and `activate_tools` notify clients on a 2026-07-28 listen stream.** A client listening for `notifications/tools/list_changed` got it after an automatic promotion but not after an explicit activation, so it kept its old tool list. Both tools now send it once per activation that changes the active set; legacy clients are unaffected (#669, ADR-0016)
- **The `get_note_property` description points at `get_note_properties` to read the whole frontmatter.** It named `get_vault_file_partial` with `mode:"frontmatter"`, which reads one field only (#668)
- **A vault synced between devices no longer keeps showing "Vault location changed".** The broker route saved the vault's absolute location in `data.json`, which syncs with the vault, so a second device read the first one's path as a moved or copied vault, dropped the broker route, and confirming the move there wrote a path that broke the first device. A vault synced between macOS and Windows could never match. Each device now keeps the location in Obsidian's local storage, keyed by the route, and the plugin no longer writes it to `data.json`; a value saved there by an older release is left in place. A synced vault registers its route on every device with no prompt, and a move or a copy on the same device is still caught. On the first start after the update, a device whose older saved location has the same path style but another path, such as a second Mac, asks once, and the answer is kept on that device only. The broker no longer compares that saved location when it admits a vault, and its protocol version goes from 3 to 4, so update every open vault: until they all run this release, the vault that does not host the broker shows the Notice to update the plugin in every open vault (#667, ADR-0035)
- **`search_vault_smart` finds Smart Connections even when it loads late.** At startup the plugin looked for Smart Connections for 5 seconds and then stopped, so on a large vault, where Smart Connections can take a minute or more to expose its search, the tool answered "not ready" for the whole session until MCP Connector was turned off and on. Every `search_vault_smart` call under the `smart-connections` or `auto` provider now checks again and connects to Smart Connections as soon as it is ready; under `auto` the next call switches from the built-in index to Smart Connections. The startup check also no longer misses a search API that becomes usable while Smart Connections still reports the same installed state. The "not ready" message no longer asks you to wait for something that would never retry: it says every call checks again (#676)
- **The log says which backend each embedding model actually runs on.** `semantic-search: backend resolved` names the machine's default, `webgpu` on a Mac with a GPU, while EmbeddingGemma has run on WASM since 3.2.1, so the log pointed at the wrong execution provider when its vectors were checked. Every model load now also logs `semantic-search: model backend` with `model`, `backend`, `machineBackend` and `thread`, `worker` for a model loaded in an embedding worker and `main` otherwise, so a load that fell back to the main thread shows as one (#665)
- **`search_vault_smart` no longer answers an empty list while the EmbeddingGemma or multilingual-e5 index is being built.** After switching to one of them, search keeps using the previous provider until the new index is ready, and when that provider had no index of its own, every search returned `{"results":[]}` with no error for the hours the build lasts. The "still building" error existed but could not fire, because the built-in provider always reports ready. Now, while the selected index is not ready, a search that the previous index can answer still gets its results; otherwise it gets `index_building` with the new index's progress, `index_build_failed` with the reason when the build stopped, or `index_not_built` pointing at the settings when no build has run. While a build runs, a search no longer reads that half-built index as if it were complete, and it never starts a build. One gap remains: if Obsidian restarts in the middle of a build, the partly written index is treated as ready on the next start. Progress is read from the index being built, not the built-in one. Reported by @marcoaperez on #678

## [3.3.0] — 2026-10-29

### Added

- **Agents can see the folder tree, empty folders included.** `list_vault_folders` lists folders under a directory, optionally recursive, with an `empty` flag; `get_vault_tree` returns the nested hierarchy from the vault root or a subtree, with depth and file-name options. Each tree node carries its full `path` and an `empty` flag, and a call returns at most 200 folder nodes unless `limit` asks for more (up to 1000). File names are capped at 2000 per response, with `filesTruncated` when the cap is hit, and `totalFolders` counts every descendant even when `depth` shortens the tree. Both are read-only, honour Excluded files, and are served in headless mode too. Contributed by @Karol-Szykula in #639.

### Changed

- **`main.js` is about 290 KB smaller.** The search-results view that MCP Apps hosts render was embedded as 424 KB of plain HTML, read on every plugin load although only a host that opens the view uses it. It is now stored compressed (about 137 KB) and unpacked the first time a host asks for it; the page itself is unchanged. The plugin file goes from 2.85 MB to 2.56 MB (#629, ADR-0018)

## [3.2.2] — 2026-10-26

### Fixed

- **Picking EmbeddingGemma or multilingual-e5 in settings starts the model download and the index build.** Choosing the provider only set the banner, which said the index "is being built" while nothing ran until you pressed "Rebuild now". The build now starts as soon as you pick the provider, and search keeps using the previous provider until it is done (#655)
- **The provider banner says what the build is doing, and "Rebuild now" answers.** The banner now reads "Building the … index" with the chunks indexed so far while the build runs, "index is not built yet" with a "Rebuild now" button when nothing is running, and "index build failed" with the error and a Retry button when the build stopped. Pressing "Rebuild now" shows a notice, and a notice says when the new index is ready (#655)

## [3.2.1] — 2026-10-26

### Fixed

- **EmbeddingGemma search results are relevant again.** Two things were wrong. First, on Macs and other machines with a usable GPU the model ran on onnxruntime-web's WebGPU execution provider, which returns vectors that rank notes almost at random: on a 12-note test vault, one query in seven found the expected note, with the 4-bit and the 8-bit weights alike. The same weights on WASM found it in seven out of seven. EmbeddingGemma now always runs on WASM; MiniLM and multilingual-e5 keep the backend they had. Second, the provider read the model through Transformers.js's feature-extraction pipeline, which mean-pools the token states and returns them. EmbeddingGemma's sentence vector has two more steps after that pooling, two Dense projections, and the ONNX export returns the finished vector as a separate `sentence_embedding` output that the pipeline never reads. Without the projections, every note scored between 0.85 and 0.89 against any query, a nonsense query still scored 0.79, and searching a note's exact title did not bring that note up. The provider now reads `sentence_embedding`, and fails with an error if a model does not return it instead of falling back to the old vectors. It also passes the input cap to the tokenizer, so the 512-token limit on WASM actually applies. On WASM a chunk holds up to 512 tokens instead of 2048, and indexing is slower than it was on the GPU. Existing EmbeddingGemma indexes are rebuilt automatically on the first start after the update. MiniLM and multilingual-e5 indexes are left alone (reported on #597, ADR-0034)
- **Downloading the EmbeddingGemma or multilingual-e5 model now shows progress.** The settings progress bar followed only the MiniLM download, so picking a larger model showed a red "index is being built" banner and nothing else for several minutes, with no sign the 200 to 310 MB download was running. The bar now shows whichever model is downloading, by name, with a Retry button if the download fails

## [3.2.0] — 2026-10-24

### Fixed

- **Clients running in Docker or Podman can reach the vault through the broker URL.** The shared broker on port 27200 refused every request whose `Host` was not `127.0.0.1` or `localhost`, so a container calling `host.docker.internal:27200` got `403 untrusted request origin or host` and the client showed the server as unhealthy. The broker now also accepts `host.docker.internal` and `host.containers.internal` on client routes, with the same Origin and token checks. Registration and the health endpoint stay loopback-only. This needs Docker Desktop or Podman Desktop; Docker Engine on Linux is not covered (#640, ADR-0033)

### Changed

- **Installing for Codex or copying the Claude Code config turns off the search-results view for that token.** Neither client can show the MCP Apps view, but both received its payload on every search, about 3.8 KB on a 3-result `search_vault_simple`, more than the result itself (roughly 1k tokens per search). The Codex install preview now has a "Turn off the search-results view" box, ticked by default, and the Claude Code copy buttons turn it off after copying and say so in the notice. Only a token that still inherits the vault-wide setting is changed; one where you chose on or off is left alone, and the switch stays in the token's Tool Loading panel (#626, ADR-0028)
- **Access Control now points out tokens that could load fewer tools.** A token created before 2.5.0 stays on All tools, which sends 64 tool definitions, about 62.9 KB, at the start of every session; Adaptive sends 16, about 13.4 KB, roughly 12k tokens less. A token that has been observed for 14 days and is still on All tools now gets a notice above the token list with the tool count before and after and the tools that would go inactive. "Review and migrate" opens the same confirmation as the Migrate to Adaptive toggle in Tool Loading, and "Not now" hides the notice for that token. Tools a client has already called stay active, and any other tool comes back with `activate_tool` (#625, ADR-0025)
- **`show_file_in_obsidian` no longer takes `createIfMissing`, so it never writes.** The tool is annotated read-only, but `createIfMissing: true` created an empty file. Clients that skip confirmation for read-only tools let that write through without asking, and the "Disable write operations" preset left it reachable. The tool now only opens an existing file; a missing one is a `file_not_found` error that points at `create_vault_file`. A client that still passes `createIfMissing` gets the same error instead of a new file (#631, ADR-0022)

## [3.1.1] — 2026-10-24

### Fixed

- **Reloading the plugin no longer keeps the previous instance in memory, which is what crashed the renderer on Obsidian 1.14 after 3.1.0.** The twelve crash reports behind #597 and #609, read with Electron's own symbol files, hold two signatures. Ten, all on 3.0.3, are V8 stopping on a "null prototype chain root" inside an `AsyncLocalStorage` read: Node 24 keeps the store's frames in a V8 slot that Chromium's task attribution also writes, and 3.1.0 closed this by dropping `AsyncLocalStorage`. The other two, one on 3.0.3 after two hours and one on 3.1.0-alpha.2 after 150 reloads, are V8 running out of JavaScript heap. That one is the plugin's: `@ark/schema`, the runtime of the `arktype` schema library, registers a `$ark` global the first time it is evaluated and never removes it, Obsidian evaluates `main.js` again on every enable, and each reload kept the whole previous evaluation reachable through that global, about 41 MB per reload on a build of 3.1.0 (measured outside Obsidian; 0 to 6 MB with the global removed). The plugin now removes its own registry as the last step of unload, so a reload frees the previous instance; a registry that another plugin's copy of arktype created is left alone. Measured on one Mac with Obsidian 1.15.0 (Electron 43.8.3), toggling the plugin off and on: 420 reloads across three runs, one of them with three MCP clients sending requests every half second, and no crash; the `$ark` global count stayed at one, the JavaScript heap stayed between 115 and 330 MB with no trend, and the renderer's memory went back below its starting value at rest. 3.1.0-alpha.2 had crashed after 150. The README and the 3.1.0 notes described the remaining crash as "a failed V8 check on a background thread": that reading came from a stripped binary and was wrong (#597, #609, ADR-0032)
- **Unloading the plugin releases the embedding models.** The MiniLM pipeline and the EmbeddingGemma and multilingual-e5 pipelines were dropped by reference at unload and when the idle timer fired, but their ONNX sessions, which hold the weights outside the JavaScript heap, were never released. They are now disposed, after any embedding still running on them has finished (ADR-0032)
- **Three smaller things no longer outlive a disabled plugin.** A prompts setup that finished after `onunload` installed its vault listeners on the dead instance; it is torn down instead. The broker registration request went through Node's shared keep-alive agent, and a stop during a reconnection waited for its answer; it now has its own socket and is aborted. A `node --version` probe or an `npx mcp-remote` pre-warm still running at unload is now ended; `brew install node` is left to finish (ADR-0032)

## [3.1.0] — 2026-10-23

### Added

- **Headless mode serves the vault tools from a folder, without Obsidian.** `obsidian-mcp-headless` is a standalone Node 24.11+ server, one file attached to each release. It speaks stdio by default and HTTP with `--http`, and offers semantic search unless you pass `--no-semantic`. It reads the vault's Excluded files and periodic-note settings, and the desktop plugin is unchanged. See [Headless mode](README.md#headless-mode)

### Changed

- **Plugin load evaluates less.** Transformers.js and onnxruntime-web are now loaded the first time semantic search needs them, not while the plugin loads. Measured on a build of 3.0.3: about 13 ms and 5 MB of heap less before `onload`. Nothing changes for semantic search itself

### Fixed

- **Tool results carry the payload once instead of twice.** The 22 tools built on `successJson` sent every result both as the text block and as `structuredContent`. `get_vault_file` with `format=json` on a 60-line note measured 17,368 bytes against about 8,700 for one copy. The text block stays, and `structuredContent` is now opt-in per tool (none opts in), because no tool declares an `outputSchema` and the MCP Apps view reads the `_meta` payload. A client that reads `structuredContent` and ignores the text block would now get no data: nothing in the SDK client or in this repo does, and third-party clients were not tested (#627, ADR-0009 amended)
- **Eighteen tool descriptions are back under the 350-character ceiling, and a test now keeps them there.** ADR-0023 D5 set the limit, and `search_files_by_name` (654), `ensure_block_id`, `get_file_info`, `list_attachments`, `execute_dataview_query`, `execute_template` and twelve more had grown past it. Each keeps the prose that says when to call the tool and the error codes and arguments a caller acts on; the repeated detail was cut. A registry-level test fails when any listed description passes 350 characters. The longest parameter descriptions (`expectedContent`, `overwrite`, `targetPath`, `date`, `allowRootHeadings`) were reworded the same way with no change in meaning. `tools/list` on the full profile drops from 62.8 KB to 60.0 KB (#628)
- **`fetch` now refuses three more spellings of an internal host.** `http://[::ffff:127.0.0.1]/` (and the mapped forms of the 10/8, 172.16/12, 192.168/16 and link-local ranges), `http://localhost./` and any `*.localhost` name passed the host check, so an MCP client could read services bound to loopback. The check now strips the trailing dot, treats `*.localhost` as loopback and runs an IPv4-mapped IPv6 address through the IPv4 rules (#623). Still not covered: a public name that resolves to a private address, and a public URL that redirects to an internal one. Obsidian's `requestUrl` has no redirect option and returns no final URL, so a hop cannot be inspected or refused
- **The plugin no longer touches `AsyncLocalStorage` inside Obsidian.** The folder-exclusion policy was carried through every tool and prompt request in an `AsyncLocalStorage` store, although there is a single vault-wide list and the store only ever held that list. Reads of such a store are the strongest lead on the blank window on Obsidian 1.14 (Electron 43, #597, #609): 3.1.0-alpha.1, which took them off vault events, crashed about once in 100 loads on one Mac against about once in 10 for 3.0.3. Requests now read the vault-wide list directly, the desktop bundle no longer contains `node:async_hooks`, and a test keeps it out. On one Mac with Obsidian 1.14.5 and Electron 43.8.3, 3.0.3 crashed on the first reload and 3.1.0-alpha.2 crashed once in 200. That remaining crash has a different signature, a failed V8 check on a background thread, and is not fixed (ADR-0020 D11 amended)
- **The prompt list follows a change to the excluded-folder list.** `prompts/list` was cached until a prompt file changed, so a prompt under a folder you had just excluded stayed listed, and one under a folder you had just re-included stayed hidden. The cache is now kept per excluded-folder list, which also keeps one client from being served another's list once clients get lists of their own (#624)
- **Background work now applies the vault-wide excluded-folder list.** Semantic indexing and the check that decides whether to announce a changed prompt list read the policy of whichever request happened to be in flight when a vault event fired. They now read the vault-wide list explicitly. Nothing changes today, because there is one list for every client, and the fix keeps it that way once clients get lists of their own. The indexer half was proposed by @Neonsy in #616.
- **A failed write, rename, trash or template read no longer leaks the vault's absolute location into the tool response.** Several newer tools passed the raw Node error message to the MCP client, and that message embeds the absolute host path, exposing the home folder, cloud-sync identifiers and the vault folder name, the same leak closed for `delete_vault_directory` in #88. Known error codes now map to short actionable phrases ("permission denied", "no space left on device"), everything else is scrubbed of absolute paths
- **The multilingual-provider suggestion now samples your notes after Obsidian finishes scanning the vault.** The plugin sampled up to 50 notes while it was still loading, when Obsidian's vault scan could be unfinished and the list of notes empty, so the suggestion to switch to EmbeddingGemma for a mostly non-English vault could silently never appear. The sampling also ran those file reads inside plugin load. It now runs once the workspace layout is ready
- **Deleting a note from the keyboard during an MCP request no longer crashes Obsidian's window on Electron 43.** On Windows, deleting a note with the "Delete current file" command while a tool call was still running blanked the window. The semantic indexer read the folder-exclusion policy through `AsyncLocalStorage` inside the delete event, and Electron 43 crashes on that read. The indexer now reads the vault-wide list, as described in the entry above. Whether this is also the load-time crash in #597 and #609 is not confirmed
- **Semantic search follows renames.** A renamed or moved note kept its old path in the results, and the new path was never indexed. The first index pass after start also drops notes deleted or renamed while Obsidian was closed, and waits until Obsidian has listed the vault
- **A failed first index start no longer turns semantic search off until restart.** After a failed start, for example a model download without network, a later search tries again. The wait before the next try starts at 30 seconds and doubles after each failure, up to 10 minutes, so a note that always fails is not re-attempted on every search
- **Disabling the plugin while semantic search starts or rebuilds no longer leaves it running.** Unloading now waits for the wiring and any running rebuild to stop, so nothing writes to the index afterwards
- **An EmbeddingGemma or Multilingual E5 build that was cut short is finished by the next start.** Disabling the plugin during the build left a half-built index that the next start treated as complete, so the notes the build had not reached stayed unsearchable until you clicked **Rebuild**. A cut-off build is no longer marked ready, and the next start indexes the missing notes and skips the ones already indexed. A build cut off before its first note was indexed still needs **Rebuild**
- **The path scrubber now removes a vault path that contains spaces.** A failed filesystem call on a vault such as `My Vault` left the part of the path after the first space in the error message. Reported by @Neonsy in #618

## [3.0.3] — 2026-10-15

### Added

- **A diagnostic log you can attach to an issue.** The plugin now writes `diagnostic.log` in its own folder, in the shipped build and in development alike: MCP requests with their protocol era and version, rejected protocol versions, server start and stop, a busy port, the shared broker route, semantic search start-up, and tool errors with their stack. Each line is one JSON object. The file rotates at 5 MB and keeps 5 files, about 25 MB. Bearer tokens, tool argument values, note content and absolute paths are removed where known: every line is redacted before it is written, and a tool call records its argument names only. Some failure lines name a vault-relative note path, so review the log before posting it. If the file cannot be written, requests and plugin load carry on and one console warning is emitted per failure episode (ADR-0029)
- **Settings → Diagnostics.** A level selector (DEBUG, INFO, WARN, ERROR; INFO by default, applied at once and kept across restarts), the log path with **Show in folder**, **Copy last 200 lines** and **Clear log**

### Changed

- **The plugin no longer writes to the developer console.** Its messages go to the diagnostic log instead, apart from a single warning when the log cannot be written. Development builds no longer write a log under the OS log directory either

### Fixed

- **A request through the shared broker no longer fails with an empty `400` after an earlier streamed answer.** The broker forwarded each request with Node's global HTTP agent, which keeps sockets alive. The vault's streamed (SSE) answers carry `Connection: keep-alive`, so their socket was pooled although the forwarded request said `close`, and the next forward reused it and was rejected by the vault's parser. Every forward now opens its own connection (#600)

## [3.0.2] — 2026-10-10

### Fixed

- **EmbeddingGemma and Multilingual E5 no longer download the full-precision model on a Mac with WebGPU.** The precision the plugin sets for both was dropped on the WebGPU path, so transformers.js fell back to fp32: 1.23 GB for Gemma and 1.11 GB for E5, against the ~190 MB and ~100 MB the settings promised. Gemma now loads its 4-bit build (about 197 MB) on WebGPU and keeps the 8-bit build (about 309 MB) otherwise, E5 loads its 8-bit build (about 279 MB) on both, and the size labels in the settings match. An index you already built with Gemma or E5 on WebGPU holds slightly different vectors, so click **Rebuild** after updating. This may be the cause of the blank window reported in #597 on a ~3,800-note vault, but that is not confirmed until the reporter tests a build

## [3.0.1] — 2026-10-08

### Fixed

- **A vault with a linked plugin folder no longer stays on "Vault location changed" after updating from 2.11 or 2.12.** 3.0.0 saves the plugin folder under its own name, where 2.x saved the link's target, so a saved route looked like a moved vault and the broker never registered it. The old form is now recognized as the same file and replaced by the current one on the next start. A copied vault still has to be confirmed as moved or made independent

### Documentation

- **README troubleshooting covers the stuck "Vault location changed" case.** A new row names the linked plugin folder as the cause and says what to choose on 3.0.0 and what 3.0.1 does on its own.
- **The Access Control screenshot shows the 3.0 settings.** It replaces the image that still had the old Codex button, and the route ID is masked.

## [3.0.0] — 2026-10-08

> **3.0.0 is a major release: every client now connects through one shared broker inside Obsidian.** Two changes are breaking. Existing Codex entries return `401` until you reinstall them from the new **Codex** menu on a token row, and vault ports moved to 27201-27212. The steps are in [Upgrading from 2.x](README.md#upgrading-from-2x).

### Highlights

- **One broker for every client.** Claude Code, Claude Desktop, Codex, Cursor and the rest use `http://127.0.0.1:27200/v1/<route-id>/mcp`, which survives vault port changes. It runs in Obsidian, so no Node.js process is started outside it. Another open vault takes over if the host closes.
- **Codex is back as a full installer.** A **Codex** menu on each token row copies a snippet or a `codex mcp add` command, or installs into the user config or a project, with a preview, a backup, a lock and a read-back. It refuses another vault's entry and migrates entries from 2.11 and 2.12.
- **Register the vault for one project.** **Project path** in Access Control makes Claude Code copy a local-scope command and lets Codex install into the project's `.codex/config.toml`, never writing a literal token there.
- **Clearer failures.** **Broker connection** names the cause when the broker refuses a vault, and the copy buttons hand out the direct URL until it reconnects.

### Added

- **Claude Code and Codex can register the vault for one project.** Set **Project path** in Access Control to a project's absolute path. **Claude Code** on each token row then copies `cd '<path>' && claude mcp add --scope local …`, which keeps the entry private to that project, and the **Codex** menu can install into the project's `.codex/config.toml`. With the field blank the Claude Code command is unchanged and uses user scope. The path cannot contain a single quote, a line break or the PowerShell wildcards `[`, `]`, `*` and `?`, must name an existing folder for the Codex install, and the Claude Code command needs a POSIX shell or PowerShell 7+ for `&&`
- **Codex installs into the user's or a project's Codex config again.** **Codex** on each token row is a menu: Copy the `config.toml` snippet, copy a `codex mcp add` command, install into the user's Codex config, or install into the project. An install shows a preview of the file, the action, the entry and the token form, and writes only after you confirm, with a backup, a lock, an atomic write and a read-back, as the 2.12 installer did. The Codex home is `CODEX_HOME` when it names an existing folder, otherwise `.codex` in the home folder, `%USERPROFILE%\.codex` on Windows. A project entry always reads the token from `OBSIDIAN_MCP_TOKEN`, a linked `.codex` is refused, and the Notice says Codex loads the file only for a trusted project. See [ADR-0028](docs/architecture/ADR-0028-codex-installer-and-project-scope.md)
- **The Codex installer refuses another vault's entry.** An existing entry under the vault's name whose URL carries another vault's route, or that it cannot attribute to this vault, is refused with a message naming the file and the entry, so two equally named vaults cannot overwrite each other through the installer
- **The Codex installer migrates entries from 2.11 and 2.12.** Entries still under a name the plugin wrote, the plain name, `obsidian_<route-id>` or `obsidian_<vault>_<route-id>`, are rewritten with the plain name, the current address and the row token, including those on `127.0.0.1:27206` or that send the route credential, keeping tool approvals, policy keys and the `tools` and `oauth` tables. Under any other name an entry moves only when its URL names this vault's route on the address being installed, so a renamed entry on `27206` is left alone. An earlier entry next to a current one is refused with both names
- **The Codex install offers All tools to an Adaptive token.** Codex does not refetch the tool list during a session, so the preview offers to switch the row's token from **Adaptive** to **All tools**. The switch is unticked by default and applied only after a successful install
- **`codex mcp add` command.** The Codex menu copies `codex mcp add '<name>' --url '<url>' --bearer-token-env-var OBSIDIAN_MCP_TOKEN`, quoted for POSIX shells and PowerShell. It never carries the token, because the Codex CLI has no flag for a static header

### Changed

- **Breaking: The shared broker moved into Obsidian on port 27200 and now serves every client.** One open vault hosts it in its renderer, every open vault registers a route with it, and another open vault takes over after a short outage when the host closes. The copy buttons on each token row and the Claude Desktop config sync now produce `http://127.0.0.1:27200/v1/<route-id>/mcp`, which survives vault port changes and the port swaps caused by opening vaults in a different order. A vault with a fixed port keeps direct `http://127.0.0.1:<port>/mcp` URLs. The broker forwards each client's own bearer token to the vault, so per-client tokens and tool profiles apply as on a direct port. Codex entries that point at `127.0.0.1:27206` stop working until an install from the **Codex** menu on a token row migrates them. Plain direct configs on `http://127.0.0.1:27200/mcp` keep working, because the broker routes them to the open vault that holds their token. On macOS and Linux a vault's route works only while its `plugins` folder, plugin folder and `data.json` belong to the user and are not writable by others or by a group other than the user's own, checked on every read. A plugin folder linked from elsewhere, as `bun run link` creates, registers too and is checked where it leads. Two open vaults that share one plugin folder stop replacing each other's route after a few attempts. See [ADR-0027](docs/architecture/ADR-0027-shared-broker-for-all-clients.md)
- **Access Control names why the broker cannot reach a vault, and hands out a direct URL meanwhile.** When the broker refuses a vault's registration, **Broker connection** shows **Refused** with the cause and what to change, such as a `data.json` that every user can write or one over 1 MB, and one Notice repeats it. The route keeps retrying, so fixing the file reconnects it without a reload. While the registration is refused, no compatible broker can run on port 27200 or another vault holds the route, the copy buttons and the Claude Desktop config sync give the vault's direct `http://127.0.0.1:<port>/mcp` URL. That URL breaks when the vault's port changes, so copy those configs again once the broker connection shows **Connected**
- **Vault ports moved to 27201-27212.** A vault tries its last port first, then the rest of the range in order. Direct configs copied earlier that name a port from 27201 to 27205 still address a vault port, so copy them again from the token's row. Port 27200 can no longer be set as a fixed port. An existing fixed 27200 keeps working directly, but no vault can host the broker while it runs, and a Notice asks to change it
- **Breaking: Codex uses a per-token entry like other clients.** Each token row has a **Codex** menu whose entries carry that row's token and the vault's broker URL under the same per-vault key as every other client, such as `obsidian_my_vault`, without the route ID that 2.11.0 appended. The broker no longer swaps a Codex credential, so existing Codex entries get `401` until an install from the menu migrates them or a copied snippet replaces them. Replacing a token's secret now breaks a Codex entry for it, as for any client with a pasted token
- **Replace all token secrets moved out of the Advanced resets section.** It is now a regular setting below **Make this copy independent**
- **Codex no longer needs Node.js.** Codex configuration works without a system Node.js installation. Node.js is still needed for the `.mcpb` export and the `mcp-remote` path
- **Make this copy independent always gives the vault a new broker route.** Copy fresh configs from the copy's token rows for the clients that should use it

### Removed

- **The Codex connection checkbox, its token selector, the Codex badge and Reset Codex connection.** The route credential stays as a registration secret only, and the stored `enabled` and `tokenId` settings are ignored
- **The detached Node.js broker process and its executable in application data.** The plugin no longer generates `discoveryBroker.js` or starts a process outside Obsidian. An `obsidian-mcp-connector/broker-v2` directory left by an earlier version is no longer used and can be deleted

## [2.12.1] — 2026-10-04

### Changed

- **The `.mcpb` export uses the configured Server name as its `display_name`** (#585). Claude Desktop builds the tool prefix from that field, so 2.10.0's fixed `Obsidian MCP Connector (<Vault>)` broke prompts, skills and scheduled tasks that referenced tools by an older name such as `mcp__obsidian-trabajo__get_vault_file`. Set **Server name** in Access Control to the name you want and export the bundle again. With no Server name set, the display name is unchanged, and `name` stays per-vault so a re-exported bundle still replaces the installed one.

## [2.12.0] — 2026-10-04

### Added

- **`search_vault_smart` takes `groupByFile`.** With `true`, only the best-scoring chunk of each note is returned, so `limit` counts notes instead of chunks and a broad search no longer spends several slots on one file. The provider is asked for up to four chunks per requested note (capped at 100), so a very concentrated query can return fewer notes than `limit`. The MCP Apps view shows the grouped list too. Off by default. The `query` description now says a full sentence ranks better than a list of keywords.

## [2.11.0] — 2026-10-03

### Added

- **Claude Code `.mcp.json` copy button without the token.** **Claude Code (.mcp.json, no token)** on each token row copies a project-scoped entry whose `Authorization` header is `Bearer ${OBSIDIAN_MCP_TOKEN}`, so the file is safe to commit. Claude Code asks for approval the first time it loads a project `.mcp.json`.
- **Codex can read the token from an environment variable.** A checkbox on the Codex row switches the snippet and the installer from a static `http_headers` block to `bearer_token_env_var = "OBSIDIAN_MCP_TOKEN"`, so the credential is not written to `config.toml`. Off by default, because a Codex started from a GUI may not inherit the variable. A new Codex entry also gets `startup_timeout_sec = 30`; an existing entry keeps the timeout it has.
- **The `.mcpb` manifest declares its platforms and generated content**: `compatibility.platforms` (`darwin`, `win32`), `tools_generated`, `prompts_generated`, `repository`, `homepage` and `license`, optional fields of manifest spec 0.3 (checked against `anthropics/mcpb`).
- **`list_tasks` gains `offset`** for paging, like `list_attachments`. The response now carries `offset`, and `truncated` means more tasks follow the returned page.

### Changed

- **`list_tasks` reads only the files behind the returned page.** `totalTasks` and the `status` filter come from Obsidian's metadata cache, so a vault with thousands of tasks no longer reads every note once `limit` is reached.
- **`list_attachments` builds the vault-wide backlink map only for the folder/vault listing**, not when a single note's attachments are requested. `get_file_info` counts the backlinks of its one file instead of mapping the whole vault.
- **`rename_tag` lists at most 200 files in `details`.** `files_matched` and the replacement totals stay exact, and `detailsTruncated: true` says the list was cut.
- **`delete_note_property` is annotated `idempotentHint`**: removing a key that is already gone succeeds.
- The path comparator, the property-key validation and the link-map readers used by the tools are shared instead of copied per tool. Ordering and behavior are unchanged.

### Fixed

- **Vaults whose name has non-ASCII characters no longer share a client-config key.** The key kept only `[a-z0-9]`, so every vault named in Japanese or Cyrillic became `obsidian`, and "Società" collided with "Societ". Such names now get a 6-character hash appended (`obsidian_societ_1a2b3c`), also in the `.mcpb` name. ASCII-only names are unchanged. A vault with a non-ASCII name gets a new key, so paste a fresh copy and remove the old entry; the Claude Desktop sync writes the new key on its next run.
- **Access Control distinguishes copied-vault setup from token-secret and Codex-only resets.** Updated labels, confirmations and documentation explain which credentials change and how to update clients afterwards, including keeping the original vault's Codex entry when setting up a copy
- **Codex config entries include the vault name and full route UUID.** Existing UUID-only names upgrade after vault location checks, with a confirmed installer rename that preserves settings and policies. Ambiguous or unsupported layouts require a manual edit, and no external config is changed automatically
- **`ensure_block_id` no longer writes into the YAML frontmatter.** A `line` inside the leading `---` block used to attach the id to the closing delimiter and corrupt the note. It is now refused with `invalid_params`, and the file is left untouched.
- **CRLF notes work with the task and block-id tools.** `set_task_status` always answered `not_a_task` on a note with Windows line endings, and `list_tasks` fell back to the raw line (list marker included) as the task text. Both now parse the line without its carriage return and write it back with it. `ensure_block_id` also stops dropping the carriage return from the line it edits and gives the lines it inserts the file's line ending.
- **`list_tasks` and `search_files_by_name` treat `folder: "/"` as the vault root**, as `list_attachments` already did; `list_tasks` used to return nothing for it. `search_files_by_name` now answers `folder_not_found` for a folder that does not exist instead of an empty result.
- **`set_note_property`, `update_note_properties` and `delete_note_property` refuse non-markdown files** with `not_markdown`. Obsidian's `processFrontMatter` does nothing on them, so the tools used to report success for a write that never happened.

## [2.10.1] — 2026-10-03

### Fixed

- **Obsidian community review warnings on 2.10.0** (#573). Removed unnecessary type assertions and unsafe `any` flows in `tokenPolicyStore`, `toolRegistry`, `renameTag` and the Dataview, file-info, note-properties, workspace-state and name-search tools. `discoveryBroker` no longer throws a value TypeScript narrowed to `never`. The `ProtocolErrorCode` switch is now a lookup. `loadSmartSearchAPI` uses `window.setInterval` and `window.setTimeout` (popout-window compatibility), and `mcpbDownload` no longer calls `require()` directly. `execute_template` now removes the empty note left by a failed render through `FileManager.trashFile`, so the cleanup follows the user's deletion preference (the note may land in the trash instead of being deleted outright). The test preload moved to `scripts/`, outside the scanner's lint scope.

### Changed

- **Dependency advisories cleared** (#574). `adm-zip`, `brace-expansion`, `devalue`, `hono`, `moment` and `sharp` are raised to patched versions, and the unused `@anthropic-ai/mcpb` devDependency is gone, which also removes `node-forge` (no patched release exists). None of them ships in `main.js`, so the plugin bytes did not change; `bun audit` now reports no vulnerabilities.
- **Releases build with bun 1.4.2** (#575, was 1.3.12). The built `main.js` is byte-reproducible per bun version, and Obsidian's review reported its source rebuild as not matching the release. The new `main.js` differs only in minified identifier names.

## [2.10.0] — 2026-10-03

### Added

- **`search_vault_smart` gains `excerptLength` and `compact`** (#567, requested in discussion #543). With the rendered view off, a host shows the raw JSON of every hit, which gets long. `excerptLength` truncates each excerpt to that many characters with an ellipsis, and `0` drops it. `compact: true` returns only `filePath` and `score` per hit and wins over `excerptLength`. Both are optional, so the default output is unchanged. The rendered view always receives the full rows.

### Fixed

- **The MCP Apps search-results view now initializes in hosts whose content-security-policy blocks `blob:` scripts** (#538, reported and first fixed by @AS-prog, #539). The view used to turn the embedded SDK into a Blob URL and import it at runtime, which a host policy of `script-src 'self' 'unsafe-inline'` (the default of `pi-mcp-adapter` 2.34.0) refuses, so the view showed "its interface bundle failed to import". The view and the SDK are now compiled into one inline module at build time: no Blob, no runtime import, no `eval`, no extra permission. Hosts must still allow the inline script, as before. A new browser test (`bun run test:mcp-app-browser`, own non-required CI job) serves the page under that policy in Chromium and checks initialization, rows, empty, error, cancel, theme and open-link; the drift guard on the generated page now asserts properties, so it holds on any Bun version.

### Changed

- **Client configs are now named after the vault.** The Claude Desktop, Claude Code and streamable-HTTP copy buttons and the Claude Desktop config sync write the entry as `obsidian_<vault>` (vault "My Vault" becomes `obsidian_my_vault`) instead of the fixed `mcp-tools-istefox`. The `.mcpb` export is named `obsidian-mcp-connector-my-vault` and shows as "Obsidian MCP Connector (My Vault)". Before this, every vault used one key, so adding a second vault to Claude Code, Claude Desktop or any other client replaced the first. Existing entries keep working. Pasting a fresh copy adds a new entry next to the old `mcp-tools-istefox` one, which you can delete. The Claude Desktop sync removes the old key itself on its next write. A re-exported `.mcpb` installs as a new extension, so remove the old "Obsidian MCP Connector" extension afterwards
- **Access control now groups secret rotation by what the user is trying to do.** A copied vault gets one action, **Make this copy independent**, which replaces every token secret, gives the Codex connection a new route and turns off the Claude Desktop sync in the copy, so the copy stops sharing credentials with the original and cannot write into its Claude Desktop entry. As before, no client config file is edited (ADR-0021). The separate steps stay available under **Advanced** as **Replace all token secrets** and **New Codex route**, formerly "Reset vault token secrets" and "Reset connection identity". The per-row **Regenerate** is now **Replace secret**, and every confirm names what stops working and what updates on its own. The old Regenerate confirm said generated bundles stop working, which was wrong, since `.mcpb` bundles resolve the secret by id. Rows that feed the Claude Desktop sync or the Codex connection now carry a badge

## [2.9.0] — 2026-10-03

### Added

- **New tools `get_file_info` and `list_attachments`** (audit 2026-10-02 § 9.1 #5). `get_file_info` answers "what is this file" without reading it: name, extension, `kind` (markdown, canvas, base, text, image, audio, video, pdf, document, archive, binary), MIME type, size, `ctime`/`mtime`, the `obsidian://` URI, how many files link to it and how many links it holds, and for a note the metadata-cache counts (frontmatter keys, headings, tags, links, embeds, list items, open and done tasks). `list_attachments` lists every non-note file (`.md`, `.canvas` and `.base` are notes) vault-wide, under one folder or linked from one note, each with `kind`, `mime`, `size`, `mtime` and the number of files and references pointing at it; `unreferencedOnly` returns the orphaned attachments, `extensions` filters by type, `sortBy` orders by path, size or recency, and `offset`/`limit` page through the result with `totalBytes` for the whole set. Both read-only, metadata cache only.
- **New tool `ensure_block_id`** (audit 2026-10-02 § 9.1 #8): a stable `^block-id` for any block, by 0-indexed `line` or as the first block under a `heading`, returned if it exists and created if not, with the ready-made `[[note#^id]]` link and embed. Placement follows Obsidian's rules: at the end of a paragraph's last line, directly on a list item, on its own line with blank lines around it after a table, fenced code block, quote or callout. A requested `id` is validated (letters, digits, dashes) and refused with `block_id_taken` when another block in the file already uses it; a heading line is refused with `unsupported_block` (link to it with `#Heading`), an empty section with `empty_section`. Idempotent, `dry_run` available, atomic write under the vault write lock.
- **New tool `search_files_by_name`** (audit 2026-10-02 § 9.1 #12): the quick switcher as a tool. Fuzzy, case-insensitive match on file names, frontmatter `aliases` and paths through Obsidian's own `prepareFuzzySearch` and `sortSearchResults`, so the ranking is the one the user sees in Obsidian. Notes by default, attachments on request, optional `folder` scope, up to 100 results with `matchedOn`, the matching alias, Obsidian's `score`, the matched character ranges and an `obsidian://` URI. Resolves a half-remembered title to a path in one call instead of a `list_vault_files` scan.
- **`search_vault_simple` gains `regex`, `caseSensitive` and `scope`** (audit 2026-10-02 § 9.2 #14). `regex: true` reads `query` as a JavaScript regular expression through the same ReDoS guard `search_and_replace` has (nested quantifiers refused with `unsafe_regex`, a pattern that does not compile with `invalid_regex`); each regex hit carries the matched `text` since it varies. `caseSensitive: true` keeps letter case significant. `scope` restricts the search to file paths and folders, the same shape `search_and_replace` takes. Defaults unchanged: a literal, case-insensitive, vault-wide search returns byte for byte what it did before.
- **`rename_heading` gains `dry_run`** (audit 2026-10-02 § 9.2 #5). With `dry_run: true` the tool computes the full plan under the same ambiguity and collision checks and writes nothing, returning the files that would change and, per file, how many links would be rewritten. Default `false`, output unchanged.

### Changed

- **The "Tools available" settings grid now lists every tool.** The checkbox list was a hand-maintained array frozen at the 20 tools of 0.4.0, so the 40 tools added since could only be switched off by editing `data.json`. The grid and the one-click preset are now derived from the tool annotation table, which the test suite already keeps in step with the registry, so a new tool appears in the grid the moment it is registered. The preset is renamed **Disable write operations** and covers every tool without `readOnlyHint` (57 tools listed, 28 in the preset at this release); the three adaptive-loading meta-tools are deliberately not listed, since disabling them would break adaptive mode without removing any vault capability.

### Fixed

- **The discovery-broker start-up test no longer fails on a slow Windows runner.** It gave Node 1 s to bind the port; it now waits up to 5 s and stops as soon as the child process exits.

## [2.8.0] — 2026-10-03

### Added

- **New tool `get_workspace_state`** (audit 2026-10-02 § 9.1 #1): what is open in Obsidian right now. Every tab with its location (`main`, `popout`, and the two sidebars when `includeSidebars` is set), view type, title, file, editor mode, pin state, active flag and whether Obsidian has deferred loading it, plus the active file and the recently opened files. Read-only, no I/O. A tab on a note inside an excluded folder (ADR-0020) is simply absent, and the leaves the tool reads through are a read-only facade that cannot open, move or close anything.
- **New tools `list_tasks` and `set_task_status`** (audit 2026-10-02 § 9.1 #2): markdown checkboxes as first-class objects. `list_tasks` reads `ListItemCache` across the vault, one folder or one file, filters by `open`/`done`, and returns path, 0-indexed line, status, raw marker, text and the parent line for nested tasks. `set_task_status` flips exactly the character inside `[ ]` through `vault.process`, keeps indentation, list marker and text byte for byte, takes a custom marker for `done` (`/`, `-`, `>`, ...) and an `expectedText` precondition that fails with `stale_precondition` when the line moved. New error codes `not_a_task`, `line_out_of_range`, `write_failed`.
- **New tools `get_note_properties` and `update_note_properties`** (audit 2026-10-02 § 9.1 #3): the whole frontmatter in one read, and several keys set and removed in one atomic `processFrontMatter` write (one file version, one undo step) instead of a `set_note_property` call per key. `set` takes a key-to-value object (`null` removes), `remove` a key list; the response lists what was written, what was removed, what was already absent, and the resulting block.
- **New tool `rename_tag`** (audit 2026-10-02 § 9.1 #4): renames a tag across the vault, a folder or a file. Inline occurrences are located through Obsidian's metadata cache and checked against the text at that position, so `#tag` inside code blocks, URLs or longer words is never touched; the `tags` and `tag` frontmatter properties (list or comma string) are rewritten through `processFrontMatter`. Nested tags follow by default (`#project/x` to `#work/x`), matching is case-insensitive like Obsidian's. Dry run by default; each file is written atomically under the vault write lock and a failed write is reported as `partial_failure` with the files that did change.
- **New tools `update_canvas_node` and `delete_canvas_node`** (audit 2026-10-02 § 9.1 #5): the canvas surface can now edit as well as add. `update_canvas_node` changes content (`text`, `file`/`subpath`, `url`, `label`, each only on the node type that owns it), `color`, position and size of one node, leaving id, type, edges and unknown fields untouched. `delete_canvas_node` removes a node and every edge attached to it, so a canvas never holds a dangling edge. Both are atomic writes under the vault write lock.
- **`update_active_file`, `delete_vault_file` and `delete_active_file` accept an optional `expectedContent`** write precondition, the same mechanism `create_vault_file` has had since 2.4.0 (ADR-0022, addendum). When the file no longer matches, the call refuses with a `stale_precondition` error naming the read tool to re-check with, instead of overwriting or deleting a change the caller has not seen. These were the last three tools that could remove or replace a whole file with no guard at all.
- **`delete_vault_directory` gains `dry_run` and `trash`.** `dry_run: true` deletes nothing and returns the count of files and sub-directories the call would remove with a sample of their paths, so a recursive delete can be previewed first. `trash: true` routes the delete through the vault's "Deleted files" setting (`fileManager.trashFile`, recoverable) instead of the permanent `adapter.rmdir`; the default is unchanged.
- **`show_file_in_obsidian` gains `createIfMissing`** (default `false`). See the behaviour change below.
- **Client-facing tool metadata for Claude Code and MCP Apps hosts.** `tool_catalog`, `activate_tool` and `activate_tools` carry `_meta["anthropic/alwaysLoad"]: true`, so Claude Code's tool search (on by default) never defers the plugin's own loading mechanism; `get_vault_file` and the two search tools carry `_meta["anthropic/maxResultSizeChars"]` (500,000 and 200,000), so a large note or result page stays inline instead of being written to a file. `search_vault_simple` and `search_vault_smart` gain a `title` ("Search vault", "Semantic search"), the label MCP Apps hosts put on the results frame where they previously showed the raw tool name. The server instructions were rewritten to lead with what the tools are for and when to search for them, in under 512 characters, and now reach both protocol eras (SDK 2.3.0 spreads them into `server/discover` too).
- **The MCP Apps search-results view can be switched off** (discussion #543, ADR-0018 addendum). Some hosts render the `ui://` view fully expanded and uncollapsible, so one search buries the conversation. A new toggle under **Settings → MCP Connector → MCP Tools → Rendered search results (MCP Apps)** turns it off vault-wide, and each token's **Tool Loading** panel can override that choice either way (Inherit / On / Off). With the view off for a caller, `search_vault_simple` and `search_vault_smart` are listed without their `_meta.ui` pointer and return the text result only, on both protocol eras. The `ui://` resource stays served and the extension capability stays declared, so nothing in the `initialize` reply moves. Default on: a vault that never touches the setting behaves exactly as before.

### Fixed

- **`execute_template` now renders against the note it creates, not against the template** (#541). With `targetPath` and `createFile: true`, the empty note is created first and handed to Templater as `target_file`, the way Templater's own "Create new note from template" does, so `tp.file.title`, `tp.file.folder`, `tp.file.path`, `tp.config.target_file` and `tp.hooks.on_all_templates_executed` callbacks all describe the new note. Before, a template starting with `# <% tp.file.title %>` produced the template's name as the H1 of every note created through MCP, and location-dependent hooks silently did nothing or acted on the template. The render is bracketed by Templater's own task bookkeeping (`start_templater_task` / `end_templater_task`, present since Templater 2.0.0) so hooks fire for this run; a render failure now removes the empty note it had created. Thanks to the reporter for the precise diagnosis.

### Changed

- **Smaller bundle: `main.js` goes from 3.19 MB to 2.80 MB.** `rxjs` is gone; its one use, the 5-second Smart Connections detection poll at startup, now runs on plain timers with the same reporting rules (first tick, every flip of `installed`, stop at the first usable API). `turndown` is bundled as its browser build, so `@mixmark-io/domino`, the server-side DOM parser turndown only reaches for when no `DOMParser` exists, is no longer shipped; Obsidian's renderer has one. No behaviour change. A handful of dead exports and two unused root dependencies (`caniuse-lite`, `hono`, which still arrives through the MCP SDK) went with them.
- **Client configuration caught up with the clients.** The **Claude Code** button on a token row now copies the `claude mcp add --transport http --scope user …` command instead of a JSON block, because the files the README pointed at (`~/.claude.json`, `settings.json`) are not where Claude Code's docs say to put a server; the README shows the command and a committable `.mcp.json` with `${OBSIDIAN_MCP_TOKEN}` expansion. A new **Cline** button emits `"type": "streamableHttp"`, the spelling Cline's reader expects (the generic `streamable-http` payload left it on legacy SSE). The Codex installer's key sets are re-verified against `openai/codex` (2026-09-29): an existing entry carrying `env_vars` or `http_headers_helper` is now replaced (both belong to the old transport), and one carrying `startup_readiness` or `tool_input_schema_max_bytes` keeps them; before, any of the four made the installer refuse with "copy the snippet". The README's Codex section also states what Codex does not do: refetch the catalog on `tools/list_changed`, or list prompts.
- **One error envelope for every tool.** A failed call now always returns `isError: true` with a JSON text body `{ error, errorCode, ...context }`, where `errorCode` is a stable `snake_case` word (`file_not_found`, `not_a_file`, `no_active_file`, `stale_precondition`, `tool_inactive`, …) and `error` is the human-readable message. Until now a third of the tools returned a bare text message with no code, and `rename_heading` used its own body (`message` instead of `error`, kebab-case codes). The messages themselves are unchanged, so a client that read the text still sees the same words inside `error`; a client that matched on the exact text of a bare message, or on `rename_heading`'s `heading-not-found` / `ambiguous-heading` / `heading-collision` / `partial-failure` / `source-write-failed` / `file-not-found`, must switch to the snake_case `errorCode`. The dispatcher's own refusals (inactive tool, allowlist, hidden folders, validation failure, a handler throwing) carry codes too. The full vocabulary is in `docs/error-codes.md`.
- **One `data.json` read per request instead of three or four.** The settings store now serves reads from a short-lived in-memory snapshot (250 ms) that every write through the store refreshes, so the token list, the caller's tool policy and the folder-exclusion policy a single MCP request needs are read and parsed once. Writes still start from disk under the settings mutex, so nothing can be lost to a stale snapshot; an edit made outside the plugin (by hand, or by Obsidian Sync) is picked up within the window. The four settings panels that wrote `data.json` directly now write through the store, so their changes are visible to the next request immediately. The tool registry also derives each tool's name and boolean-argument set once instead of on every `tools/list` and `tools/call`; behaviour on the wire is unchanged, including the refusal of an argument key the tool does not declare.
- **`execute_template`'s `createFile` is a real boolean** instead of the `"true"` / `"false"` string union, the last tool argument still declared that way. Clients that send the strings keep working: the registry coerces them before validation, as it already did for every other boolean argument. The tool also returns `file_exists` instead of a generic `template_execution_failed` when `targetPath` already exists, and its `path` field is the note's final path (identical to `targetPath` unless the template moved the note with `tp.file.move()`, in which case `requestedPath` carries the original).
- **MCP SDK upgraded: `@modelcontextprotocol/server` 2.0.0 → 2.3.0, `@modelcontextprotocol/node` 2.0.0 → 2.1.1, `@modelcontextprotocol/ext-apps` 1.7.5 → 2.0.3.** The embedded MCP Apps view bundle is regenerated from ext-apps 2.0.3; its wire protocol is unchanged, so 1.x hosts keep rendering it. Two SDK behaviour changes reach clients on the 2026-07-28 era: a POST that carries the 2026 body envelope but omits the `MCP-Protocol-Version` header is now answered `400` / `-32020` by the SDK instead of being served (the header is mandatory on that era; spec-compliant clients already send it), and a `subscriptions/listen` that asks only for notification types this server does not honour (for example `resourcesListChanged`, declared `false`) is acknowledged and then ended with a `complete` result instead of being held open with nothing to deliver. The 2025 era, the body-size cap and the per-request server/transport construction are untouched.
- **`show_file_in_obsidian` no longer creates a missing file as a side effect.** Obsidian's `openLinkText` silently created the target when it did not exist, so a tool annotated read-only was writing to the vault. A missing file is now a `file_not_found` error; pass `createIfMissing: true` to get the old behaviour on purpose.
- **Enabling `requireWritePreconditions` now also governs `update_active_file`, `delete_vault_file` and `delete_active_file`**: with the toggle on, a call without `expectedContent` is refused. A vault that already had the toggle on sees these three tools start refusing until the caller passes `expectedContent`. Vaults with the toggle off (the default) see no change.
- **`delete_vault_file` refuses a path that resolves to a folder** (`not_a_file` error) and points at `delete_vault_directory`, instead of handing a folder to `trashFile`.
- **`rename_vault_file` now runs its existence checks and the rename under the vault write lock**, closing a check-then-act race with concurrent MCP writers.

## [2.7.0] — 2026-09-14

### Added

- **`get_vault_file`, `get_active_file`, `get_or_create_daily_note`, `search_vault_simple` and `search_vault_smart` now return an `obsidian://open` URI** for each note they find, so a note reached through MCP can be linked from outside Obsidian — Mail, Slack, Things, Jira, anywhere a URI scheme link works. The three note-identifying tools also take an optional `heading` argument: when it names a heading in the note, the URI navigates straight to it; a heading that does not match returns a `heading_not_found` error rather than silently falling back to a plain file URI. The two search tools carry a file-level URI per row, without heading targeting — a semantic search result's `heading` can be `null` or ambiguous by construction. Closes #533. See [ADR-0026](docs/architecture/ADR-0026-obsidian-uri-on-note-tools.md).

### Changed

- **`get_vault_file`'s and `get_active_file`'s default (non-JSON) text result now carries a second, trailing content block** — `{type: "text", text: "URI: obsidian://..."}` — instead of a single block. The leading block (the note's own content) is unchanged and byte-identical; a client reading only `content[0]` sees no difference.

### Fixed

- **Hardened the shared Codex discovery broker and its config installer** against a set of behavior regressions and gaps found while reviewing the broker's initial hardening pass. A same-vault reconnect no longer gets misclassified as a copied-vault identity conflict; the client runtime's recovery loop now backs off exponentially (capped at 30s) instead of retrying at a fixed 1s forever; three `updateSettings` call sites that merged against a stale snapshot now merge against the fresh one. The Codex config installer's replace path now segments the owned root table per key instead of substituting it wholesale, so policy keys (`enabled_tools`, `startup_timeout_sec`, `scopes`, `auth`, ...) survive a replace instead of being silently discarded; its TOML scanner no longer misclassifies a multi-line array continuation line as a table header; and its rollback-on-verify-mismatch was dropped, since with an atomic rename a mismatch can only mean a concurrent editor already replaced the file, never a corrupted write of our own. (#532, #534, #535)

## [2.6.0] — 2026-09-08

### Added

- **An existing MCP token can now migrate to the `adaptive` tool-loading profile from the Access Control settings panel**, closing the gap ADR-0023 left open for tokens created before adaptive loading existed. A per-token toggle, disabled with a "Ready in N days" countdown until the token has 14 days of observed usage (`MIGRATION_OBSERVATION_DAYS`), shows an exact preview of which tools would deactivate before any write happens. Confirming seeds `Promoted tools` from what the client has actually called, switches the profile, and shows a Notice naming the token, the deactivated count and the `activate_tool` recovery path. A 2026-era client connected when the migration happens gets a live `tools/list` update; the legacy stateless transport relies on the Notice alone, structurally. Turning the toggle off reverts to `all` immediately, no confirmation needed, and discards nothing — `everCalled` history survives the round trip. See [ADR-0025](docs/architecture/ADR-0025-migrate-existing-tokens-to-adaptive.md).

## [2.5.2] — 2026-09-07

### Fixed

- **`find_broken_links` and `get_outgoing_links` no longer report a false negative on a cross-file link that carries a heading or block subpath (`[[Note#Heading]]`, `[[Note#^block]]`).** The #522 fix treated any link starting with `#` as resolved without checking the anchor existed, and separately passed a cross-file link's full linktext — subpath included — into `getFirstLinkpathDest` unvalidated. Both are now resolved and the subpath validated through Obsidian's own `resolveSubpath`, via a new shared `resolveLinkTarget()` service. Fixes #525.
- **Heading/block anchor resolution for `patch_active_file`, `patch_vault_file`, `append_to_periodic_note`, `get_vault_file_partial` and `get_note_outline` no longer silently writes to the wrong section on a nested `heading::path` target.** The five tools previously used three independently hand-rolled matchers that had drifted apart; one of them accepted a stale metadata-cache hit whenever the leaf heading text still matched, even if that heading had since moved under a different parent — so a nested write could land under the wrong ancestor with no error. All five now share one resolver (`anchorTargets.ts`): matching is case-insensitive everywhere in scope except `rename_heading` (unchanged, case-sensitive by contract), an ambiguous target is always a hard error, nested paths honor real ancestry, and a metadata-cache hit is trusted only when it agrees with a fresh scan of the file's current content. `get_note_outline`'s `anchor` field is now the literal heading text instead of a slug that never matched Obsidian's own link resolution. See [ADR-0024](docs/architecture/ADR-0024-converge-anchor-matchers.md).

## [2.5.1] — 2026-09-07

### Fixed

- **`find_broken_links` and `get_outgoing_links` no longer flag a same-document heading link (`[[#Heading]]`) as broken.** Both tools resolved a link's target through `getFirstLinkpathDest`, which returns no match for a linkpath with an empty file portion — the shape `[[#Heading]]` produces — even though Obsidian itself resolves that as "this document". A note with several internal `[[#Heading]]` navigation links reported each one as a broken link. Reported by @rneilsen. (#522)

## [2.5.0] — 2026-09-06

### Changed

- **Reduced the MCP tool surface's token cost**, both the fixed cost every session pays for
  `tools/list` and the per-call cost of read-heavy tools. Measured against the Labs vault: the full
  `tools/list` (profile `all`) is ~10.7k estimated tokens, down slightly from the pre-optimization
  baseline (three unrelated tools shipped on `main` between the two measurements, so the tool
  counts aren't directly comparable, but the byte-level reduction holds regardless); the `adaptive`
  profile a new client starts on is ~3.5k (-6%); `tool_catalog` is ~1.7k, similarly down. A tool id
  never seen before now
  defaults to the `adaptive` profile instead of `all` — existing tokens are unaffected, only newly
  created ones. `search_vault_simple` now caps matches to 5 per file (`moreMatches: true` marks a
  truncated file) and no longer returns the unused `match.start`/`match.end` character offsets;
  Dataview `Link` values in results are flattened to their plain path string. Measured against the
  same Labs vault call as before, this cuts a `search_vault_simple("the", limit 3)` response from
  12.3 KB to 3.9 KB (text only, -68%) and from 15.5 KB to 8.8 KB (with the MCP Apps `_meta` payload
  attached, -43%). A schema-generation
  bug that wrapped some boolean parameters (including `search_and_replace`'s `dry_run`) in an
  unnecessary `anyOf` is fixed. The MCP Apps `_meta` search-results payload is now sent only to
  clients that declare `io.modelcontextprotocol/ui` support on the modern (2026-07-28) protocol
  era; the legacy, stateless era keeps sending it unconditionally, as before, since it has no
  per-request capability signal to gate on. The server now also sends a non-empty `instructions`
  string on the legacy `initialize` handshake, centralizing the vault-relative-path,
  0-indexed-line, and `errorCode` conventions that were previously repeated across individual tool
  descriptions — this is why shortening those descriptions is a net token win rather than a wash.
  Full design: [ADR-0023](docs/architecture/ADR-0023-token-usage-optimization.md).

## [2.4.0] — 2026-08-27

### Added

- **`create_vault_file` can now be stopped from overwriting an existing note with a partial rewrite.** It gains an optional `expectedContent`: the whole current content of the file, as the assistant last read it. When it no longer matches, the write is refused instead of quietly replacing the file — the failure mode reported was an assistant sending only the addition it meant to make (a backlink, a date) as the *entire* new content, turning an 18KB note into a four-line stub with no warning. Nothing changes for a call that omits it, or for a path that does not exist yet. `create_vault_binary_file` gains the equivalent guard as a plain `overwrite: true` confirmation instead — binary bytes have no meaningful diff to compare, so the risk there is a wrong path, not stale content. Both are also covered by the existing **Settings → MCP Connector → MCP Tools** "Require a write precondition" switch: with it on, overwriting an existing file through either tool now requires the guard, same as it already required `expectedContent` on `patch_vault_file`'s `replace` — if you already enabled that switch, this is a behavior change for these two tools. Reasoning, including the whole-file comparison's known limitation with a concurrent unrelated edit, is in `docs/architecture/ADR-0022-write-preconditions-create-tools.md`. Reported by @aardvarkpaul. (#517)

### Fixed

- **`create_vault_binary_file` could race itself.** Unlike every other vault-writing tool, it never acquired the vault write lock, so two concurrent calls against the same new path could both pass the exists-check and one write silently overwrite the other. Fixed alongside the guard above.

## [2.3.2] — 2026-08-24

### Security

- **`search_vault`'s Dataview query mode could read files inside a folder you'd hidden.** The `2.2.0` folder-exclusion feature (Settings → MCP Connector → Hidden folders) disables three tools outright because they reach vault content in ways no path filter can cover: `execute_obsidian_command`, `execute_dataview_query`, `execute_template`. `search_vault`'s `dataview` query mode (the tool's default) uses the exact same route around the filter but was missing from that list, so it stayed active and returned results from hidden folders. `search_vault`'s JsonLogic mode was never affected. Reported by a community member testing the folder-exclusion feature; fixed the same day by adding `search_vault` to the disabled set. If you rely on hidden folders and use `search_vault`, update as soon as convenient.

## [2.3.1] — 2026-08-23

### Fixed

- **Cleaned up TypeScript patterns the community plugin review flagged in `2.3.0`'s new Codex broker code.** Unnecessary escaped quotes and non-null assertions, bare `setTimeout`/`clearTimeout` instead of `window.setTimeout`/`window.clearTimeout` (needed for correct behavior in an Obsidian popout window), and unsafe `JSON.parse` results typed as `unknown` with a proper narrowing check. One of these is a genuine (if narrow) correctness fix: a lock-cleanup step could throw and mask the real error a caller was trying to report; it now logs the cleanup failure instead of hiding the original error behind it. No user-visible behavior change otherwise.

## [2.3.0] — 2026-08-23

### Added

- **OpenAI Codex can now connect to your vault as an MCP client**, alongside Claude Desktop and any generic HTTP MCP client. Codex does not manage one MCP process per task the way Claude does, so this adds an opt-in shared local discovery broker: a single Node.js process that every enabled vault registers with, and that Codex talks to on one stable local port. The broker forwards each authorized request to the right vault's own MCP server using its current port and token, so rotating a token or restarting Obsidian never requires touching Codex's own configuration. Settings provides two explicit actions, copying a ready-to-paste `config.toml` entry or previewing and approving a one-time installation into the located Codex configuration; the installer never runs automatically, and it backs up, writes atomically, and rolls back on a failed verification. Codex support stays disabled until you enable it for a vault. Full design and the accepted local-process trust trade-offs: [ADR-0021](docs/architecture/ADR-0021-shared-local-discovery-broker.md). (#500, contributed by @Neonsy)

## [2.2.2] — 2026-08-22

### Fixed

- **Patched 13 dependency vulnerabilities**, including `hono` (bundled into the transport server, so this reaches every user), `@hono/node-server`, and transitive vulnerabilities in `brace-expansion`, `adm-zip`, and `sharp` (image/zip handling pulled in by the semantic-search dependency chain). None of these had a known exploit path specific to this plugin's usage; patched proactively rather than in response to an incident.
- **Cleaned up several TypeScript patterns the community plugin review flagged**: redundant type assertions, two spots returning an untyped value from a `Proxy` handler, and a file that used the bare `setTimeout`/`clearTimeout` instead of `window.setTimeout`/`window.clearTimeout` (needed for correct behavior in an Obsidian popout window). No behavior change.

## [2.2.1] — 2026-08-22

### Fixed

- **The community plugin listing's automated review flagged the plugin description.** It named "Obsidian" in a description shown inside Obsidian's own plugin browser, which the reviewer correctly calls redundant. Reworded, no functional change.

## [2.2.0] — 2026-08-22

### Added

- **You can now hide entire folders from every MCP tool at once, not just from search.** Before this, excluding a folder from `search_vault_smart`'s results still left it fully readable through `get_vault_file`, `list_vault_files`, `search_vault_simple`, and everything else — a filter on search hits was never an access control, and a Discussion pointed that out directly: therapy notes and financial details deserve better than "the assistant probably won't search for them." A new **Settings → MCP Connector → Hidden folders** list now reaches the whole tool surface at once, including tools written after this shipped: a hidden folder's files are unreachable for reads, writes, listings, the link graph, tag counts and prompt discovery, and behave exactly as if they did not exist — never a distinguishable "access denied", since a denial that reads differently from "not found" would itself confirm the folder is there. Three tools that reach vault content by a path this cannot filter — `execute_obsidian_command`, `execute_dataview_query`, `execute_template` — are disabled outright while any folder is hidden, and say so. A consent dialog on the first folder you add spells out what this protects and, just as importantly, what it does not: it is not encryption, it does not un-send anything already sent, and an older plugin build keeps the list but does not enforce it. Matching is exact and case-sensitive, and a folder name that matches nothing gets its own dashed warning in settings rather than silently protecting nothing. Full design: [ADR-0020](docs/architecture/ADR-0020-omc-040-vault-folder-exclusion.md). (#499, reported via Discussion #493)

### Changed

- **`find_broken_links` and `find_orphaned_notes` now tolerate a leading slash in `exclude_folders`.** Both tools stripped a *trailing* slash before matching but left a leading one alone, so `exclude_folders: ["/templates"]` silently matched nothing — no real vault path begins with `/` — and the folder was scanned as if it had never been named. They now share the same folder-normalisation the hidden-folders feature above uses, so a leading slash, a stray backslash, or a doubled slash is cleaned up the same way. `["templates"]` and `["/templates"]` now behave identically.

## [2.1.1] — 2026-08-17

### Fixed

- **A prompt you have just created could stay invisible to your client for the rest of the session.** Add a note to `Prompts/`, ask the client for the list of prompts a moment later, and the new one could be missing — and stay missing, no matter how many times you asked, until you restarted Obsidian or happened to edit some other prompt note. The cause is a timing gap that lasted a fraction of a second and then became permanent. Obsidian tells the plugin that a file exists as soon as it appears, but it reads what is inside the file a little afterwards; a prompt is only a prompt once its frontmatter has been read. If your client asked for the list in that short gap, the answer it got was correct at that instant and wrong a moment later, and the plugin kept serving it, because it only knew to look again when a file was created, renamed, deleted or edited, and "finished reading a file" is none of those. The same gap could also announce that the list had changed and then hand back the old list, or lose the announcement entirely, which is why a missing prompt and a broken notification looked identical. The plugin now also listens for the moment a file becomes readable, which closes all of that. One more case goes with it, reachable without creating anything at all: a client that asks for the list while Obsidian is still opening the vault could be left with a short list, or an empty one, for as long as it stayed connected. (#483)

## [2.1.0] — 2026-08-17

### Added

- **The assistant can now be stopped from overwriting an edit you made while it was thinking.** When it replaces a section of a note, it can state what it believes is currently there; if you have since typed in that section, or Obsidian Sync landed a change from another device, the replacement is refused instead of quietly discarding your words. The refusal explains itself, including that the usual cause is exactly this and not a fault. Nothing else changes: adding to a note is never blocked, since nothing is being overwritten, and an assistant that says nothing about what it expects keeps working exactly as before. There is also a new switch in **Settings → MCP Connector → MCP Tools**, off by default, that turns the check into a requirement — with it on, a replacement that does not say what it expects to overwrite is refused outright. Leave it off unless you want that, because a client that does not send the information will start seeing refusals for that one operation. The reasoning, including why the default will change in a future major version, is in `docs/architecture/ADR-0019-write-preconditions-across-mcp-calls.md`. Reported by @Madulone. (#445)

### Changed

- **The releases page no longer carries a Claude Desktop `.mcpb` file, because the one it carried was not the one you want.** There are two ways a bundle can be made, and they are not interchangeable. The one you get by clicking **.mcpb** on your token's row in Obsidian has your vault's location and one specific token written inside it, which is why it installs with nothing to fill in, keeps working when you change the port or regenerate the secret, and stops working on purpose when you revoke that token. The one that was attached to each release could not contain any of that, because it was built by a machine that has never seen your vault: it asked you to paste a token and a port by hand, and it reached your vault through `mcp-remote`, a helper downloaded from the internet at every start. The helper itself is not the complaint, and it would be unfair to imply otherwise: that is still how the manual Claude Desktop setup works, it is still offered in the settings and documented in the README as the legacy path, and there is nothing to fix if it works for you. The complaint is that a bundle built by CI cannot carry the two things that make the exported one worth having, so it has to ask you for them instead. On Windows `mcp-remote` has a separate problem of its own, which is why those users are pointed at the Python bridge. Around twenty people per release were downloading it, and nothing in the documentation ever sent them there. Releases up to and including 2.0.1 keep their attachment, since published releases cannot be edited. From now on the release page carries the plugin files and a line telling you where the extension actually comes from. If you installed the downloaded version and it has been working, nothing breaks today, but exporting a fresh one from the token row gives you the supported path.

## [2.0.1] — 2026-08-17

### Fixed

- **The Windows Python bridge no longer corrupts accented and non-Latin characters.** If you use `scripts/obsidian_mcp_bridge.py` — the documented Windows path — every file name, folder name and piece of content containing a character outside plain ASCII was mangled in both directions. A note at `Personer/Person - Søren Møller-Nielsen.md` was looked up as `Personer/Person - SÃ¸ren MÃ¸ller-Nielsen.md` and reported as not found, and an alias written through the bridge landed in the note corrupted the same way. Sending an already-corrupted string corrupted it again. The cause was one step at the very edge of the process: Claude Desktop writes UTF-8 down the pipe, but Python opens `sys.stdin` and `sys.stdout` using the encoding your Windows locale prefers, which is usually not UTF-8, so the bytes were decoded as the wrong character set before anything else looked at them. That is also why it affected everything at once rather than one tool. The bridge now forces both streams to UTF-8 before it reads its first line. Nothing to configure, and nothing changes on macOS or Linux, where the default was already UTF-8. If you had set `PYTHONUTF8=1` or `PYTHONIOENCODING=utf-8` in your client config to work around this, you can leave it or remove it; the bridge no longer depends on it. Root-caused by @smollern against a Danish vault, including the fix, in discussion #406.

## [2.0.0] — 2026-08-17

### Added

- **Search results now arrive as a list you can read, in clients that support MCP Apps.** `search_vault_smart` and `search_vault_simple` used to hand the client a block of JSON, which the model then had to describe back to you in prose. Both tools now also publish a small page the client can render in place: one row per hit, with the note's path, the matching excerpt, and, for the semantic search, its similarity score and the heading the passage sits under. Clicking a row asks the client to open that note in Obsidian. Whether it does is up to the client: Claude Desktop currently declines to follow an `obsidian://` link from inside a tool result, and in that case the row reveals the note's vault-relative path so you can find it yourself. Nothing about the text result changed, byte for byte, so a client that knows nothing about MCP Apps sees exactly what it saw before, with no stray output and nothing to configure. If a search returns nothing, the page says so and names the vault it searched. (#427)
- **The connector now also speaks MCP revision `2026-07-28`, alongside the revision it already spoke.** This is additive and there is nothing to change: every client you have configured keeps negotiating exactly as before, on the same endpoint, with the same credentials. A client that speaks the newer revision finds it by asking; one that does not, never sees it. What it buys you is the newer revision's own features as clients start shipping them, without a second server, a second port or a second token. (#407)
- **The transport settings now report how many requests each of your tokens has served, and on which protocol revision.** Alongside the vault-wide total there is a per-token line, so a client that stopped working is visible as a token whose count stopped moving. Counts recorded before this release belong to no particular token and stay in the vault-wide total, which is why that total can exceed the sum of the per-token lines rather than matching it.

### Changed

- **The connector no longer claims it will tell you when your prompt library changes on connections that cannot carry such a message, and now genuinely does tell you on connections that can.** Both protocol revisions used to advertise this capability and neither honoured it, so a client could reasonably wait for a notification that was never going to arrive. The transport is request-and-response only on the older revision: there is no channel for the connector to speak on outside a request you made, so that revision now advertises the capability as unavailable, which is a truthful answer where the previous one was not. On the newer `2026-07-28` revision the channel exists, and the notification is now sent for real: add, delete or rename a note under `Prompts/`, or change a prompt's description or its parameters, and a client listening on that revision is told to re-read the list. Editing a prompt's body without touching its name, description or parameters sends nothing, because nothing a client can see has changed. **This retraction is the reason this release is 2.0.0 rather than 1.1.0.** In practice no shipping client relied on the old claim, and none of your existing configurations need to change.

### Fixed

- **Six tool arguments that ask for a yes-or-no answer rejected a real `true` or `false`.** They were declared as the strings `"true"` and `"false"`, and the repair that turns a string into a boolean only ever ran in the other direction, so a client sending a genuine JSON boolean, which is the obvious thing to send, got a validation error instead. All six now accept both forms. The affected ones were `search_and_replace`'s `dry_run`, `delete_vault_directory`'s `recursive`, `get_outgoing_links`' `includeNested` and `includeEmbeds`, and `includeUnresolved` on both `get_outgoing_links` and `get_backlinks`. Each argument's default is unchanged. Reported by @smollern in discussion #406, who found it on `dry_run`; reading the code turned one field into six, including the one that deletes a directory. (#444)
- **`search_vault_smart` returned nothing at all, silently, whenever Smart Connections was installed and the provider was left on `auto`.** `auto` is the default, and the choice between providers was made during startup, before the Smart Connections binding existed, so the check for it always came back negative and `auto` could never pick it however quickly it loaded. Every search then came back as an empty result, with no error to explain it. The choice is now re-made once the binding lands, and no settings toggle is needed to unstick it. Reported by @ottopichlhoefer. (#430)
- **A client is now told when another client's activity widens the tool list, instead of serving a stale one until it happened to ask again.** Tool promotion counts describe the vault rather than the client that called a tool, so one client crossing the threshold widens the list for every client on an adaptive profile. Only the client that made the call was told. On the `2026-07-28` revision the connector now announces the change to every client listening for it. Clients on the older revision are unaffected, since that revision has no channel to announce it on. (#419)
- **A rejected protocol version now comes back with a message explaining itself.** The connector correctly refused a version it does not serve, but answered with an empty body, so the client had a status code and nothing else to report. The refusal now carries a JSON-RPC error naming the problem, and every error response echoes the id of the request that caused it, so a client can match an answer to its question. (#437)

## [1.0.1] — 2026-08-05

### Fixed

- **The Claude Desktop extension now works with "Use Built-in Node.js for MCP" left on.** With that setting enabled — it is on by default — the extension installed, showed as running, and then answered nothing: every connection sat silent for exactly 60 seconds and Claude Desktop gave up with `Request timed out`. Claude Desktop does not run the bundle as `node server/index.js` in that mode; it loads it through a host script of its own, and the bundled connector only started itself when it was launched the first way. So the process came up, read nothing, and waited to be shut down. It now recognises both ways of being launched. If you had turned the setting off to work around this, you can turn it back on after re-exporting the `.mcpb` from the token's row and reinstalling it once. One thing that does not change: on that path Claude Desktop does not record the connector's own log lines in `mcp-server-Obsidian MCP Connector.log`, so if you are asked for them, run the extension's `server/index.js` by hand or turn the setting off for the duration of the test. (#412)
- **A failing request in the `.mcpb` bundle could outlast the minute Claude Desktop waits, so the client cancelled before the connector could say what went wrong.** Each step of a request — reading the vault's `data.json`, waiting for the server's port, posting the request — had its own time limit, but the request as a whole had none. On the path where a connection fails and everything is retried once, those limits added up to about 94 seconds against a 60-second ceiling. A whole request is now capped at 45 seconds whichever path it takes, each step gets only what is left of that, and one guaranteed answer is written even if the work behind it never finishes, so a failure arrives as a message naming its cause instead of as a silent timeout. Two related weaknesses went with it: reading `data.json` no longer blocks everything else while it happens, which matters on vaults kept in iCloud Drive where one read can stall long enough to freeze the connector's own timers, and the HTTP call now goes through Node's `http` module rather than `fetch`, because cancelling a `fetch` did not reliably stop the underlying request.
- **Every request and every failure in the `.mcpb` bundle is now logged.** The `OBSIDIAN_MCP_DEBUG` switch that used to gate the tracing could never be turned on in an installed bundle — the generated manifest carries no environment block — so the one diagnostic a reporter could send was silent by construction. The switch is gone and the lines it gated are always written. Payloads are still never logged. The startup line also reports the Node runtime and path in use, which the client's own log does not name.

## [1.0.0] — 2026-08-04

### Added

- **Prompts can embed other notes.** Write `![[note]]` in a prompt body and the note's content is inlined before the prompt reaches the model, so a "weekly review" prompt arrives already carrying the notes it refers to instead of costing a tool call per note afterwards. `![[note|alias]]`, `![[note#Heading]]` and `![[note#^blockid]]` work too, the section form taking everything down to the next heading of the same or a higher level. Expansion runs after your parameters are filled in, so `![[{{note}}]]` lets the client choose which note to embed; the reverse does not happen, and a `{{placeholder}}` inside an embedded note is left alone, because an embedded note is data rather than a template and must not be able to consume the prompt's arguments. Nothing is dropped silently: an embed that cannot be resolved — missing target, not a markdown file, unknown heading or block, nested one level deep, or over budget — keeps its `![[…]]` token and gains an HTML comment naming the reason, so a prompt never quietly loses a section. One render inlines at most 32 KB across at most 20 embeds, spent in document order, and an embed that would exceed the budget is skipped whole rather than cut off mid-sentence. Embeds inside an embedded note are not followed. A prompt with no embeds comes back byte for byte unchanged. (#347)
- **Per-client tool profiles: the vault now holds a list of bearer tokens, one per MCP client, each with its own tool surface.** `Tool loading`'s profile was a single global value, so putting claude.ai on the 13-tool Core set put Claude Code on it too, and rotating the one bearer token broke every configured client at once. **Access control** now shows a list of up to 10 tokens, each with a label, its own profile, its own promoted tools and an optional allowlist; the token presented on a request selects the surface served to it, which is the only client identity a stateless transport carries on every request. `activate_tool` and `activate_tools` promote for the calling client only, so one client's exploration no longer widens everyone's tool list, and `persist: true` writes into that token's own promoted list. Call counters stay vault-wide, because how often a tool is used describes the vault rather than the client that called it, so every adaptive token crosses the promotion threshold together. Tools switched off under **Tools available** stay invisible to every token, unchanged. Upgrading is automatic and needs nothing from you: the token you already have becomes the first entry, labelled *Default*, with the same string byte-for-byte, and your current profile and promoted list become its policy, so every configured client, generated bundle and Windows bridge config keeps working. (#348)
- **New per-token option, "Limit to specific tools".** Off by default, and while it is off a token behaves exactly as in 0.28.2. Turned on, the checklist is a hard ceiling rather than a starting point: a tool outside it is never advertised to that client, cannot be called, and activation refuses it with a message naming the token's limit instead of the usual "activate it and retry", which would otherwise be a dead-end loop. An empty list is legal and means the three meta-tools only. The profile itself is deliberately not a ceiling — Core exists so `activate_tool` can widen it — so this is the setting to use when a boundary must hold. `tool_catalog`, `activate_tool` and `activate_tools` stay reachable for every token, and `tool_catalog` reports an excluded tool as `unavailable` rather than as activatable. (#348)

### Changed

- **Adding, renaming, regenerating or revoking a token no longer restarts the in-process HTTP server.** Rotating the token used to tear the transport down and bind it again, which could land it on a different port when no fixed port was set. The token list is read from `data.json` per request instead, so a change takes effect on the next request with nothing to invalidate, in-flight requests finish and the port cannot drift. Revocation is now selective in the way the feature exists for: revoking claude.ai's token leaves every other client connected. Both actions remain unrecoverable — the string is stored nowhere else, and the settings UI asks for confirmation naming the token before either one. (#348)
- **`.mcpb` bundles are exported per token.** Each row in the token list has its own **.mcpb** button, and that is now the only place a bundle is exported from — the generated bundle carries that token's id, and an export is refused outright if the id is blank or unknown rather than shipping a bundle that resolves something else. The shim resolves the secret from the vault by id at connect time, so an installed extension survives a regenerate with no re-export; if the token is revoked it fails with an error asking for a fresh export, and never falls back to another token, which would turn a revocation into a grant of someone else's access. Bundles generated before this release carry no id and keep resolving whichever token is first — which also means revoking the first token re-points them at the next one rather than cutting them off, so re-export any bundle you generated before 1.0.0. (#348)
- **Client setup moved onto the token rows; *Quick setup for clients* is gone.** That section copied config snippets and exported a `.mcpb` for whichever token happened to be first, duplicating controls the token rows already had and needing a paragraph of small print to explain what "first" meant. Copying a snippet and exporting a bundle now happen only from a token's own row, so every credential leaves the plugin carrying an explicit token id. What is left of that part of settings is **Claude Desktop integration**: Node.js detection and the `mcp-remote` cache, neither of which belongs to a token. The `.mcpb` buttons are now disabled while Node.js is missing, which previously only applied to the removed one. (#348)
- **The `.mcpb` shim and the Windows bridge report their own failures with a JSON-RPC code outside the range MCP reserves.** Both used `-32000`. MCP revision `2026-07-28` splits that range: `-32000` to `-32019` is a legacy sub-range new implementations should not use and whose codes carry no agreed meaning, while `-32020` to `-32099` belongs to the specification. Every error these two raise is local to the proxy — the vault file could not be read, nothing is listening on the port, the response body came back unparseable — so they now use `-33000`, below the reserved range entirely, where it cannot collide with a protocol-defined code now or later. The error *messages* are unchanged, which is what you actually see; only the numeric code moved, and both proxies use the same one so the same failure never looks like two different problems. (#407)
- **Keeping `claude_desktop_config.json` in sync is now a property of one token, and fixes a wrong write.** The old vault-level toggle always wrote the *first* token's secret, so regenerating any other token overwrote Claude Desktop's config with a credential that client had never been given — and announced it as a successful sync. The toggle now lives on the token row, at most one token owns the file, and a rotation only rewrites it when that token is the owner. Revoking the owner removes the plugin's entry from the file instead of pointing it at a surviving token; other `mcpServers` entries are untouched. If you had the toggle on before upgrading, the token it was already writing keeps ownership, and nothing changes for you. (#348)

### Fixed

- **A prompt no longer disappears from the library after you open and save it in Obsidian.** The `mcp-tools-prompt` tag was matched literally, but Obsidian's metadata cache reports frontmatter tags in their `#`-prefixed form, and the cached value flips to `#mcp-tools-prompt` once the note goes through the editor while the file on disk still reads `mcp-tools-prompt`. From that moment the note stopped counting as a prompt: `prompts/list` came back empty and invoking it answered `Prompt not found`, with nothing in the file to explain why. Both spellings are now accepted, so editing your own prompt no longer un-registers it.

## [0.28.2] — 2026-07-28

### Changed

- **Migrated to the MCP TypeScript SDK v2 packages.** The `@modelcontextprotocol/sdk` monolith (1.29.0) is replaced by the scoped v2 packages `@modelcontextprotocol/server` and `@modelcontextprotocol/node`. The protocol on the wire is unchanged: v2 speaks the 2025 era by default, so every existing client configuration keeps working exactly as before, and adopting the new `2026-07-28` protocol revision stays a separate opt-in tracked in #407. Internally `StreamableHTTPServerTransport` becomes `NodeStreamableHTTPServerTransport`, request handlers register by method string instead of schema constant, and `McpError` / `ErrorCode` become `ProtocolError` / `ProtocolErrorCode`. One user-visible consequence: `ProtocolError` no longer prepends `MCP error -<code>: ` to its message, which removes at the source the cosmetic double-prefix (`MCP error -32602: MCP error -32602: …`) that #74 had to work around — tool error text now reaches the client verbatim. (#407, PR #408)

## [0.28.1] — 2026-07-22

### Added

- **`get_vault_file` / `get_vault_file_partial`: size guard, line anchors, and a `lines` mode.** Large files returned as text had no ceiling, so a big note could blow past a client's context budget in one call with no way to fetch it in pieces by position. Text output past a configurable ceiling (`mcpTools.maxTextOutputKB`, default 100 KB, adjustable in Settings → MCP Connector) is now truncated with a `text_truncated` JSON hint pointing at `get_vault_file_partial`, applied to both the plain-text branch and `format=json`'s `content` field (so `get_vault_files`' json branch is capped too). `search_vault_smart` and `search_vault_simple` results now carry a 0-indexed `line` field (`null` under Smart Connections, which doesn't expose a character offset into the source file), and `get_vault_file_partial` gained a `lines` mode for a raw, inclusive `[startLine, endLine]` range, clamping instead of erroring when `endLine` runs past EOF. (#342)
- **`search_vault_smart`: index-build progress signal and a `retryAfterSeconds` hint.** #349 added a structured `index_building` error, but only for the DLC provider-switch path; the native MiniLM provider's `isReady()` was hardcoded `true`, so the first `search_vault_smart` call kicking off lazy indexing on a fresh vault returned an empty result with no signal that a build was in progress. A real build-in-progress flag now gates the native path too (deliberately not derived from `filesIndexed/filesTotal` reaching 100%, since a vault containing any zero-chunk note would never reach 100% by that metric and every later search would wrongly report "still building" forever). Both the native and DLC `index_building` errors now carry a bounded `retryAfterSeconds` estimate from elapsed build time and files-indexed percent (`null` rather than a fabricated number when there's no rate data yet), and an optional `notifications/progress` SSE push mirrors the existing `activate_tool` mechanism when the client's request carries `_meta.progressToken`. (#344)

## [0.28.0] — 2026-07-20

### Added

- **New tool: `create_vault_binary_file`.** `create_vault_file` only accepted string content, so an MCP client had no way to write an image, audio file, or other binary asset into the vault; generated images had to be handed to the user as a chat download and placed in the vault manually. The new tool mirrors `create_vault_file`'s create-or-overwrite semantics and auto-created parent directories, but takes base64-encoded content and calls `vault.createBinary` / `vault.modifyBinary`. The HTTP transport's request body cap limits a single write to roughly 750 KB of binary after base64 overhead; the tool's schema documents this so clients can avoid oversized attempts. (#400)

### Fixed

- **Concurrent MCP writes to the same file could silently lose an update.** Every content-writing tool (`append_to_vault_file`, `patch_vault_file`, `append_to_periodic_note`, `search_and_replace`, `rename_heading`, the canvas tools) did a non-atomic `vault.read()` then `vault.modify()`. Because the stateless HTTP transport handles requests concurrently, two writes could interleave: both read the same "before," and the last writer silently discarded the other's change. Every write now goes through Obsidian's atomic `Vault.process()` instead of a split read/modify pair, and a new process-wide write mutex (`vaultWriteLock.ts`, same pattern as the existing `data.json` settings lock) serializes the multi-step operations `Vault.process()` alone can't cover, such as an exists-check followed by a create. Frontmatter tools were already safe via `processFrontMatter` and are unchanged. (#351)
- **`Fixed port` setting now persists.** Setting a value in Settings → MCP Connector → Access Control → *Fixed port* and clicking **Save** silently failed since 0.24.0: the input is `<input type="number">` so Svelte's `bind:value` coerces to `number | null`, but the save handler called `.trim()` on it before the try/catch, which threw a `TypeError` that escaped the handler entirely — no Notice, no `port` written to `data.json`, no transport restart. The port binding is now typed `number | null` end-to-end, the string coercion is gone, and the parse/validate step lives inside the try/catch so any residual failure surfaces a Notice. Parsing is extracted to a pure `parsePortInput()` helper in `services/portInput.ts` (15 unit tests covering null, boundary, out-of-range, non-integer, plus an explicit regression note for the string-coercion escape hatch). Fixes #358.
- **"Pre-warm now" no longer fails with `spawn EINVAL` on Windows.** The button resolves npx to `npx.cmd` on Windows, but the previous version called it via `execFile()` with no `shell` option. Node's CVE-2024-27980 mitigation refuses to exec a `.cmd`/`.bat` file directly without `shell: true`, so every Windows click threw `EINVAL` instead of pre-warming the cache. The runner now sets `shell: true` when the resolved npx path ends in `.cmd`/`.bat` (a no-op on macOS/Linux), and the child's `PATH` prefix now uses the platform delimiter (`node:path`'s `delimiter`) instead of a hardcoded `:`, which previously produced a broken PATH entry on Windows too. Fixes the pre-warm half of #398.

## [0.27.13] — 2026-07-17

### Changed

- **The release workflow now creates the GitHub release only after the artifact attestation exists.** This matches the community-verified recipe for attested plugin artifacts: attest first, then create the release with its assets in a single step, publish last. No plugin code changes.

## [0.27.12] — 2026-07-17

### Fixed

- **Every release's `main.js` now carries a unique digest.** The generated-file banner now embeds the plugin version. Releases 0.27.8 through 0.27.11 shipped a byte-identical bundle, so all their attestations piled onto one digest and the community-store review matched the wrong tag's attestation, rejecting valid releases. With the version in the banner, each release maps to exactly one attestation.

## [0.27.11] — 2026-07-17

### Changed

- **No code changes.** New submission to the community store, same reason as 0.27.10.

## [0.27.10] — 2026-07-17

### Changed

- **No code changes.** This release exists to request a fresh community-store automated review. The attestation-check failures reported on 0.27.8 and 0.27.9 were false positives: the released artifacts verify cleanly with `gh attestation verify`, and the review system's own build verification reproduced `main.js` byte-for-byte from source.

## [0.27.9] — 2026-07-17

### Changed

- **Releases now publish only after every asset is attached, with release immutability enabled.** The release workflow used to create the GitHub release as public before the build even ran, then attach `main.js`, `manifest.json`, and the `.mcpb` afterward, leaving a window where the published release had no assets yet. Releases are now created as a draft, get the build, the artifact attestation, and all assets attached first, and only then get published, with this repository's release-immutability setting turned on. This makes the release's build-provenance attestation verifiable end to end by third parties, instead of racing the asset upload.

## [0.27.8] — 2026-07-17

### Fixed

- **`patch_vault_file` no longer reports success when nothing was actually written.** Two gaps let this happen: `createTargetIfMissing: false` was computed but never checked by the frontmatter branch, so it had no effect there; and there was no file-type guard, so a frontmatter or heading patch against a non-markdown file (e.g. `.json`) silently no-op'd inside `app.fileManager.processFrontMatter` while still returning "File patched successfully." Frontmatter/heading targets on non-markdown files now return an explicit error, `createTargetIfMissing: false` now works for frontmatter too, and every success response now says so only when the file's content actually changed.

## [0.27.7] — 2026-07-16

### Fixed

- **`get_vault_file` works again.** Since 0.27.2 the tool declared an output schema, and MCP clients reject every response of a schema-declaring tool that lacks structured content, so every plain read failed with `-32600: Tool get_vault_file has an output schema but did not return structured content` (0.27.4 had only fixed the `format=json` case). The tool returns text, images, audio, or a JSON hint depending on the file, so no single schema fits: the declaration is gone. `format=json` responses still include the structured payload, and a regression test now blocks any tool from declaring an output schema unless every one of its responses carries matching structured content.

## [0.27.6] — 2026-07-16

### Changed

- **The `.mcpb` connector shim source moved out of the plugin source tree** (`src/` → `scripts/`) and no longer carries any lint-suppression comments. The shim is a standalone Node.js program shipped inside the `.mcpb`, not plugin code that runs inside Obsidian, and the repository layout now reflects that. This resolves the blocking errors reported by the community plugin review scan on 0.27.5; the shipped shim's behavior is unchanged.
- **Internal fallbacks no longer assume the vault's config folder is named `.obsidian`.** The `.mcpb` generator now requires the vault's actual configured folder name, and the semantic-search storage path fallback reads it from the vault settings too.

## [0.27.5] — 2026-07-16

### Fixed

- **The plugin's settings tab now shows up in Obsidian's Settings search (1.13.0+).** Implemented `getSettingDefinitions()` on the settings tab; the existing UI is unchanged, and older Obsidian versions keep using the previous rendering path.
- **The `.mcpb` connector shim no longer assumes the vault's config folder is named `.obsidian`.** It now reads the vault's actual configured folder name at generation time, fixing the connector for anyone who renamed it.

## [0.27.4] — 2026-07-16

### Fixed

- **`get_vault_file`'s `format=json` response now includes `structuredContent`, matching its declared output schema.** The output schema for this response shape was added in 0.27.2, but the handler only ever wrote the JSON into `content[0].text` and never populated `structuredContent`, so MCP clients validating structured output against the declared schema saw the field missing. The handler now goes through the same shared response builder as `get_vault_files`, keeping both consistent.

## [0.27.3] — 2026-07-15

### Fixed

- **The `.mcpb` connector could hang for a full 60 seconds with no error at all, specific to Claude Desktop's "Use Built-in Node.js for MCP" setting on macOS.** That setting routes the connector through Claude Desktop's Electron `UtilityProcess` sandbox, which does not reliably cancel an in-flight network request even when the connector's own timeout fires. The connector's per-request timeout now has an independent backstop that does not depend on that cancellation working, so a hang always ends in the connector's own descriptive error well under Claude Desktop's 60-second limit. If you hit this, disabling "Use Built-in Node.js for MCP" in Claude Desktop's Extensions settings and restarting the app also resolves it immediately, see the new Troubleshooting entry in the README.

## [0.27.2] — 2026-07-15

### Added

- **The `.mcpb` shim now sends the standard `MCP-Protocol-Version` header, and the server validates it.** The shim echoes the version negotiated during `initialize` on every later request, matching the spec and the existing Windows Python bridge's behavior. The Obsidian-side server now validates this header itself instead of relying only on the MCP SDK's internal check, rejecting an unsupported version with a clear 400 response.
- **`get_vault_file` now declares an output schema for its JSON response.** Clients that support typed tool results (structured output, programmatic tool calling) get a precise shape for the `format=json` path instead of an untyped object.
- **The shim can report progress while waiting for Obsidian to finish starting up.** If a client asks for progress updates on a request (via the standard `_meta.progressToken` field), the shim now sends periodic progress notifications while it retries the connection, letting clients extend their own timeout instead of giving up early. This is opt-in and has no effect on clients that don't request it, which includes Claude Desktop today.

## [0.27.1] — 2026-07-15

### Fixed

- **The `.mcpb` connector could disconnect on a cold Obsidian start instead of reporting a clear error.** The 0.27.0 shim's per-request retry window (30 s) and request timeout (60 s) could together take close to a minute to answer, the same default request timeout Claude Desktop's own MCP client uses. When Obsidian's vault window was still opening at the moment Claude Desktop connected, Claude's client gave up first and showed a generic disconnect instead of the shim's own descriptive error. The retry window is now 20 s and the request timeout 25 s, well under Claude's 60-second ceiling in every case, including the worst-case retry-then-retry path. See the addendum in `docs/architecture/ADR-0013-mcpb-pure-node-shim.md`.

## [0.27.0] — 2026-07-15

### Fixed

- **The Claude Desktop `.mcpb` extension no longer depends on `npx`/`mcp-remote` at runtime.** The generated shim used to spawn `npx -y mcp-remote ...` as a child process. Claude Desktop launches the shim with its own bundled Node, but the restricted GUI environment it inherits has no `npx` on `PATH`, so the child spawn failed instantly (`ENOENT`) and Claude reported "Server transport closed unexpectedly" with no diagnosable cause. The shim is now a self-contained stdio↔HTTP proxy using only Node built-ins (`fetch`, `node:fs`, `node:net`), no child process, no third-party code, no PATH dependency. It also now resolves the server's port and token fresh on every request (not just at startup) and retries for up to 30 seconds on connection failure, so it recovers transparently from an Obsidian restart, a port change, or a token rotation mid-session without reinstalling the extension. See `docs/architecture/ADR-0013-mcpb-pure-node-shim.md`.

## [0.26.2] — 2026-07-15

### Fixed

- **The Claude Desktop `.mcpb` extension now resolves its server path independently of the process's working directory.** The generated manifest's `mcp_config.args` pointed at a bare relative path (`"server/index.js"`). That resolves against whatever working directory Claude Desktop spawns `node` with, a likely cause of the connector getting stuck. `args` now uses the `${__dirname}` template variable documented by the DXT/MCPB spec, which Claude Desktop substitutes with the extension's own install directory at spawn time.

## [0.26.1] — 2026-07-15

### Fixed

- **The Claude Desktop `.mcpb` extension now waits for the server instead of failing immediately when Obsidian's window isn't open yet.** The bundle's `server/index.js` shim used to spawn `mcp-remote` right away against the last known port, so it failed instantly whenever Obsidian's main process was alive but its window (and therefore the plugin's HTTP server) hadn't started yet, a common state after closing the window without quitting the app. The shim now polls `data.json` and probes the port for up to 30 seconds before spawning `mcp-remote`, re-reading `data.json` on every attempt since the port can still be mid-fallback.

## [0.26.0] — 2026-07-15

### Changed

- **The Claude Desktop `.mcpb` extension now resolves its port and token at connect time instead of baking them in.** The old bundle embedded the HTTP port and bearer token as a literal `mcp-remote` command in `manifest.json`, captured once at export. If the plugin later fell back to a different port (no Fixed Port set, multi-vault startup races) or the token changed, the installed extension kept using the stale values with no visible error until someone re-exported and reinstalled it. The bundle's `server/index.js` shim now runs on every reconnect and reads the current port and token from the plugin's own `data.json`, via a new `mcpTransport.livePort` field written back after every successful startup, alongside the existing `bearerToken`. Only the vault path is baked into the bundle now, and it no longer embeds a live bearer token.

## [0.25.0] — 2026-07-14

Hardening pass on parallel tool calls, from the 2026-07-14 audit: the registry now distinguishes why a tool is hidden, inactive tools tell clients how to recover, and the Windows bridge handles SSE and concurrency.

### Added

- **Recoverable error for inactive tools.** Calling a tool that adaptive loading has deactivated used to fail with the same "Unknown tool" error as a nonexistent one, which broke parallel activate-and-call batches. The call now returns an isError result with the exact recovery step (`Tool 'X' exists but is inactive. Call activate_tools({"names":["X"]}) first, then retry this call.`), and a call that did not execute no longer counts toward frequency-based promotion. (#354)
- **Bridge SSE parsing and parallel requests.** The Windows stdio bridge could not parse the `text/event-stream` responses the server sends for activation calls since 0.22.0, so every activation through it failed with `-32000 non-JSON response`; it also processed requests one at a time behind a 30 s timeout, so parallel calls queued in cascade. It now parses SSE bodies, forwards `tools/list_changed` notifications to the client, and runs each request in its own thread. Still a single stdlib file with nothing to install. (#355)

### Fixed

- **User-disabled tools can no longer be re-enabled by MCP clients.** The registry kept one shared enabled set, so `activate_tool`/`activate_tools` could silently re-enable a tool the user disabled in the tool-toggle settings. The registry now splits disable states by concern (adaptive vs user); activation clears only the adaptive flag, answers `not_allowed` for user-disabled tools, and `tool_catalog` no longer offers them. (#353)

---

## [0.24.0] — 2026-07-11

Two new Access Control settings for multi-vault setups: a configurable server identity and an optional fixed port.

### Added

- **Configurable `serverInfo.name`.** MCP clients that aggregate multiple servers into one list (VS Code, Continue.dev) show this handshake field verbatim instead of the client-side config label, so multiple vaults used to show up as indistinguishable "mcp-connector" entries. A new "Server name" field under Settings → MCP Connector → Access Control lets you set it directly, defaulting to "Obsidian - <vault name>" when left blank. (#329)
- **Fixed port per vault.** With two or more vaults open, the port each one gets depends on startup order, so it can flip between sessions and a client config pinned to a URL ends up pointing at the wrong vault. A new "Fixed port" field lets you pin a vault to one port; if that port is already in use, the server does not start and says so, with no silent fallback to the automatic range. Leave it blank to keep the existing automatic 27200-27205 behavior. (#337)

---

## [0.23.2] — 2026-07-11

Second cleanup pass on the community-plugin automated review. No feature changes.

### Fixed

- **Shared logger fully typed for the scanner.** Node builtins sit behind locally-declared signatures, clearing the remaining `no-unsafe-*` warnings (the scanner type-checks without `@types/node`, so the previous devDependency fix had no effect there).
- **Backend probe and test bootstrap.** The navigator probe reads the global through a form both type environments accept, the test-runner `window` bootstrap moves to plain JS outside the TypeScript tree, and an unused import is gone.

---

## [0.23.1] — 2026-07-11

Cleanup release addressing the community-plugin automated review of 0.23.0. No feature changes.

### Fixed

- **Timer calls use `window.setTimeout`/`window.clearTimeout`** for popout-window compatibility.
- **Dependency advisories closed.** `tmp` moves to ^0.2.7 and `protobufjs` to ^7.6.5; `bun audit` reports no vulnerabilities.

### Changed

- **Typed boundaries for bundled libraries.** A local typed surface wraps Obsidian's bundled moment and `obsidian-daily-notes-interface`, and `packages/shared` declares `@types/node`, so the scanner's type-aware rules see typed values in every environment. Nine files drop redundant type assertions. No runtime behavior changes.

---

## [0.23.0] — 2026-07-11

Full-codebase audit release: seven bug fixes, measured hot-path speedups, and a segmented embedding store that cuts the write volume per edit to about 1/16 of the previous layout.

### Changed

- **Segmented embedding store.** The semantic-search index now persists as 16 segment pairs sharded by file path instead of one bin+index pair. Editing a note rewrites only its segment (about 2MB instead of 31MB at 20k chunks; steady-state flush measured 5.0ms to 0.9ms). The old layout migrates in place on the first load after the update: vectors are preserved, nothing re-embeds.
- **Tool-call counters batch their writes.** Adaptive-tool-loading counters accumulate in memory and persist on a 2-second debounce: one write per window instead of a full data.json read and write per tool call, which was the largest fixed cost on the request path (measured about 210x faster). "Reset counters" in settings also clears the unpersisted batch.
- **Faster heading renames and bulk replace.** `rename_heading` precomputes code-fence state once per document instead of once per line (295ms to 0.8ms on a 5,000-line note), and `search_and_replace` reads files in concurrent batches of 8 like `search_vault_simple` already did.
- **`prompts/list` is cached.** The prompt list re-scans the vault only after a create, delete, rename, or edit under `Prompts/`.
- **`patch_active_file` shares `patch_vault_file`'s implementation.** Success and error messages now match `patch_vault_file` exactly (success text is "File patched successfully" instead of "OK"), and block resolution gains the same metadataCache-miss regex fallback.

### Fixed

- **Semantic search died for the whole session after one failed model load.** The native provider cached the rejected load promise forever and served rejected embeds from the query cache. Both retry now.
- **`patch_active_file` could corrupt fenced code blocks on heading replace.** The section-end scan treated a `##` line inside a code fence as the section boundary. The fence-aware fix from #137 had landed only in `patch_vault_file`; the two tools now share it.
- **Search excerpts were wrong for long sections.** Every sliding window of an oversized section carried the section's start offset, so excerpts past the first window showed the section head instead of their own content.
- **Stale search results after editing the end of the previous section.** The chunk reuse key now covers the overlap-prefixed text the embedding was computed from. Unchanged files keep their vectors; the first edit of a file re-embeds that file once.
- **Oversized chunked requests now get HTTP 413.** A body over 1MiB without a Content-Length header used to produce a misleading JSON-RPC parse error and the socket kept receiving.
- **The v1 store migration is crash-safe.** The migration removes sources only after the copy commits; an interrupted migration retries instead of silently re-embedding the vault.
- **The Smart Connections detection poll stops on plugin unload.** Disabling the plugin inside the 5-second window no longer leaves a timer running against the unloaded instance.

---

## [0.22.0] — 2026-07-04

Makes progressive tool loading (`activate_tool`, the Core and Adaptive profiles) work through real MCP clients, and adds two ways to load your working set without runtime activation.

### Added

- **`activate_tools` batch tool.** Activates several inactive tools in one call and refreshes the client tool list once, instead of one refresh per `activate_tool`. Use it when a task needs more than one inactive tool. Always active in every profile.
- **Manual promote picker in settings.** MCP Connector settings now let you add tools to the promoted set directly, in both the Core and Adaptive profiles, so a working set is active at connect time and no mid-session activation is needed.

### Fixed

- **`activate_tool` was uncallable in the Core profile.** It was filtered out of every profile except Adaptive, a circular dead end: an inactive tool cannot activate other tools. It is now always active in every profile.
- **Tool promotions never reached the client.** The `tools/list_changed` notification went to the blocked GET SSE stream and was dropped, so a promoted tool stayed invisible until a reconnect. The `activate_tool` and `activate_tools` response now carries the notification on its own POST stream, so a client that re-lists sees the promotion right away.
- **The Core profile dropped promoted tools on reconnect.** `getActiveToolNames` read the promoted list only for Adaptive, so a `persist=true` promotion was active in the session but lost on the next connect. Core now honors promoted tools too; auto-promotion by frequency stays Adaptive-only.

---

## [0.21.6] — 2026-06-27

Fixes a bug where the semantic search live indexer embedded non-markdown files. Adding a PDF or other attachment to the vault no longer triggers embedding, so the CPU spike and the junk chunks in search results are gone.

### Fixed

- **Live indexer embedded PDFs and other attachments.** The live indexer processed every file created or modified in the vault, while the full rebuild only walks markdown files. When you added a PDF or attachment, the indexer read it as UTF-8, chunked it, and embedded it. That spiked CPU in the Obsidian renderer (heavy with native providers like EmbeddingGemma 300M) and left unreadable binary chunks in the index that `search_vault_smart` queries. The live event path now indexes the same set as the rebuild: `.md` files only. (#324, fixes #323)

---

## [0.21.0] — 2026-06-20

Added a "Download .mcpb" button in the Quick setup for clients section of the plugin settings. Clicking it generates a Claude Desktop extension bundle and opens a save dialog. Drag the downloaded file onto Claude Desktop. Claude Desktop asks for the bearer token on first install and stores it in the system keychain, not in a plaintext config file.

### Added

- **Claude Desktop extension (.mcpb)**: new button in plugin settings generates and downloads a `.mcpb` bundle for Claude Desktop. The bundle uses `mcp-remote` as a stdio→HTTP bridge. No token is embedded, and no Node.js runtime is bundled. Node.js is still required (same prerequisite as the manual flow).
- `scripts/build-mcpb.ts`: CI script that produces `obsidian-mcp-connector.mcpb` at release time using the official `@anthropic-ai/mcpb` CLI.
- GitHub Releases now include `obsidian-mcp-connector.mcpb` alongside `main.js`.

### Changed

- README Quick Setup: `.mcpb` download is the recommended Claude Desktop setup path; the manual JSON config is documented as the advanced alternative.

---

## [0.20.0] — 2026-06-14

Adds structured output to every tool. MCP clients that support `structuredContent` now receive a typed object alongside the existing text. Clients that read only the text see no change.

### Added

- **`structuredContent` on every tool result.** `successJson` now emits the object form as `structuredContent` next to the existing `content[].text` JSON string, so structured-aware clients (Claude Desktop, Claude Code) get a typed object without parsing the text blob. Plain objects pass through as-is; arrays and primitives are wrapped as `{ result: value }`. The text payload stays byte-identical, so existing clients keep working unchanged. All 48 tools gain this from a single change in the shared response builder, with no dependency, registry, or transport changes. (PR #297)

## [0.19.0] — 2026-06-13

Adds canvas support. Three tools read and build Obsidian Canvas files as structured graphs instead of opaque text.

### Added

- **Canvas tools: `get_canvas`, `add_canvas_node`, `connect_canvas_nodes`.** `get_canvas` reads a `.canvas` file as structured nodes and edges, capping long text-node content with a `textTruncated` flag to bound token cost. `add_canvas_node` appends a text, file, or link node with automatic placement to the right of the existing layout, creates the canvas and its parent folders when the path does not exist, and validates that a file node's embed target resolves in the vault. `connect_canvas_nodes` adds an edge between two existing nodes by id, defaulting the sides to right and left. Writes preserve every existing field on a node or edge, including styling and unmodeled spec fields, so a canvas built or edited in Obsidian round-trips through a tool write with clean diffs and no data loss. Tool count rises to 48. Read and write paths go through the vault API only, with no internal Obsidian API. (PR #295)

## [0.18.0] — 2026-06-13

An internal architecture release. Three refactor cycles split the plugin's entry point, introduced a typed settings store, and centralized vault file resolution. No user-facing changes: tool inputs, outputs, and behavior are identical, verified by the full test suite passing with no test edits.

### Internal

- **`main.ts` reduced from 786 to 141 lines.** Registry composition moved out of the transport layer into a dedicated composition root (`composeToolRegistry.ts`), semantic-search wiring moved to `services/productionWiring.ts` with a testable stale-store probe, and command-permission checking moved to a `checkCommandPermission` service. The transport is now policy-free. (PR #290, #291, #292)
- **Typed, race-free settings store.** A `SettingsStore` in shared owns `data.json` slice access: `updateSlice` short-circuits on identity, `loadSlice` persists only when a value changed, and `readSlice` reads without taking the lock. It replaces scattered load/cast/spread/save sites, and the settings mutex moved alongside it. (PR #287, #288, #289)
- **Centralized vault file resolution.** A shared `resolveTFile` helper replaces the `getAbstractFileByPath` plus `instanceof TFile` guard that was duplicated across 11 tool handlers. Each call site keeps its existing error output. (PR #293)

## [0.17.0] — 2026-06-13

A performance and hardening release. Twelve merged changes covering tool-call token cost, the semantic-search indexing pipeline, MCP tool metadata, and a legacy-code removal. No breaking changes to tool inputs.

### Added

- **MCP tool annotations on every tool.** All 45 tools now carry `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` (MCP spec 2025-03-26). Clients that honour them, including Claude Desktop and Claude Code, can skip confirmation prompts on read-only calls and gate them on destructive ones. 24 tools are read-only; writers that overwrite or remove content (`delete_*`, `rename_*`, `search_and_replace`, `create_vault_file`, the template and command tools) are marked destructive. (PR #276)
- **`limit` parameter on eight list and scan tools** (`list_tags`, `get_backlinks`, `get_outgoing_links`, `find_orphaned_notes`, `get_files_by_tag`, `list_vault_files`, `find_broken_links`, `list_obsidian_commands`). Default 200, clamped to [1, 1000]. When the result is capped the payload gains `truncated: true` and a full `total`, so a large vault no longer returns an unbounded array. (PR #274)
- **`unloadModelWhenIdle` setting now works.** The toggle existed but was never wired to the embedder, so the model always unloaded after 60s idle. It now controls the behaviour and defaults to keeping the model warm, since sporadic agent queries cost more from cold reloads than they save in RAM. (PR #278)

### Changed

- **Tool result payloads are compact JSON.** LLMs consume these results, so the 2-space indentation was pure token cost. Removing it cuts a typical payload by roughly 40%: `list_tags` on a 166-tag vault went from 9,332 to 5,004 bytes. (PR #274)
- **Embedding indexing batches its pipeline calls.** Indexing used to embed one chunk per call. The transformer providers and the indexer now send up to 8 texts per call (4 for EmbeddingGemma, whose 2K context pads to the longest text) and deduplicate chunks by content hash, which speeds up full rebuilds. (PR #279)
- **The first search of a session no longer rescans the whole vault.** A per-file mtime sidecar lets the indexer skip files that have not changed since the last run. The manual "Rebuild index" button still forces a full pass. (PR #280)
- **Embedding stores load lazily.** Plugin startup read and materialized every store, including inactive ones, just to check their size. A small `embeddings.meta.json` sidecar answers the readiness check without touching the vector data, which loads on first use. (PR #281)
- **Faster vector search and registry dispatch.** Semantic scoring uses a dot product over the already-normalized vectors with bounded top-k selection instead of full cosine plus a full sort, and `tools/list` plus tool dispatch are memoized and name-keyed instead of rescanned per request. (PR #275, #283, #284)
- **`search_vault_simple` no longer copies each file to lowercase per query**, scanning with a case-insensitive regex over batched reads instead. (PR #282)
- **`tool_catalog` trims inactive tool descriptions to their first sentence** to keep the discovery payload small. (PR #274)

### Fixed

- **Type checking now covers the test suite.** `tsc` checked only top-level sources, so test files were never type-checked outside the editor. The configuration now includes them, and the latent errors it surfaced are fixed. (PR #285)

### Removed

- **0.3.x migration wizard.** The `migration` feature, a leftover-state filesystem probe on every plugin load plus a migration modal, around 2,000 lines, is gone, along with the orphaned `plugin-local-rest-api` type definitions unused since the Local REST API dependency was removed in 0.13.0. Anyone upgrading from 0.3.x or earlier should install a 0.15.x release first to run the assisted migration, then update. (PR #277)

## [0.16.0] — 2026-06-11

### Changed

- **`tools/list` token cost reduced by 26%.** `normalizeInputSchema` now runs a `dedupeUnionDescriptions` pass that strips duplicate member descriptions introduced by ArkType's union `.describe()` propagation: each `anyOf` branch received the same string as the parent, so a 5-way enum paid for its description six times. The pass hoists a shared description to the parent and removes it from members; when the parent already has the text, member copies are deleted. Alongside the fix, descriptions for 9 high-token tools were trimmed, removing internal API names, ADR cross-references, stale Local REST API mentions, and redundant preambles. Combined effect: tools/list 11 418 → 8 422 tokens (−26% measured at 0.15.6 tool count). Schema semantics unchanged; existing tool calls unaffected. (PR #272)

## [0.15.6] — 2026-06-11

### Changed

- **Dependency vulnerability advisories: 3 → 0.** Root overrides force `path-to-regexp` ^8.4.2 and `qs` ^6.15.2, the patched releases of the two transitives that `@modelcontextprotocol/sdk` 1.29.0 still pins inside vulnerable ranges. Removed the orphaned `svelte@5.18.0` patch (no longer applied after the svelte bump; redundant since the bundler forces the browser export condition). (PR #267)

## [0.15.5] — 2026-06-11

### Fixed

- **Scanner warnings in test bootstrap resolved.** `test-setup.ts` no longer uses `globalThis` (replaced with `global`/`window`), no longer casts to `TFile`/`TFolder` (type-aliased mock/API boundary), and `moment` is now declared in devDependencies. (PR #264)

### Changed

- **Dependency vulnerability advisories: 34 → 3.** Removed orphaned `@typescript-eslint/*` 5.29.0 devDependencies (no eslint config exists in the repo); bumped `svelte` to ^5.56.3, `svelte-preprocess` to ^6.0.5, `archiver` to ^8.0.0 (zip script migrated to the new `ZipArchive` API). The 3 remaining advisories come via `@modelcontextprotocol/sdk` 1.29.0 (latest, no upstream fix yet). (PR #265)

## [0.15.4] — 2026-06-11

### Changed

- **README documents adaptive tool loading.** New section covering the three profiles (All/Core/Adaptive), the `tool_catalog` and `activate_tool` meta-tools with current semantics (immediate activation, `persist` parameter, Obsidian notice, `activate_tool` excluded from Core), frequency promotion, and the typical adaptive flow. Stale tool counts fixed and missing footnote added. (PR #262)

## [0.15.3] — 2026-06-11

### Fixed

- **Plugin review scanner warnings resolved in plugin source.** `Moment` type now derives from Obsidian's bundled `moment` export instead of importing the restricted `moment` package; four remaining `as TFile` casts replaced with `instanceof TFile` guards (`renameHeading`, `getOrCreateDailyNote`); unused `_` destructuring binding removed (`patchVaultFile`). Remaining scanner items are bundled third-party code or documented intrinsic capabilities — see `AUDIT.md`. (PR #260)

## [0.15.2] — 2026-06-11

### Fixed

- **`activate_tool` activation is now immediate on both persist paths.** With `persist=true` the tool was written to `data.json` but not enabled in the live registry, and the response told the user to reconnect — which had no effect, since the registry is built once at plugin load. Both paths now enable the tool in the registry immediately; `persist` only controls whether the promotion also survives plugin reloads. Response and schema wording corrected accordingly ("until the plugin reloads" instead of "this session"). Dedicated test file added for the handler. (AUDIT.md Phase 4 Finding 2)
- **Adaptive tool loading state writes serialize through the settings mutex.** Counter increments and promotions could be lost when two tool calls raced each other or another feature's settings write. (AUDIT.md Phase 4 Finding 1)

### Changed

- **Codebase audit cleanup.** Removed unused dependencies (`express`, `radash`, `semver`), moved `fs-extra` to devDependencies, deleted dead exports from `shared/index.ts`, consolidated duplicate `PluginLike`/`RegistryLike` type definitions, extracted shared MCP response builders (`errorText`/`errorJson`/`successText`/`successJson`). No behavior changes; response payloads byte-identical. Full report in `AUDIT.md`. (PRs #252–#257)

## [0.15.1] — 2026-06-09

### Fixed

- **`activate_tool` trust model: three improvements.** Core profile users no longer see `activate_tool` in the active tool set (`tool_catalog` remains always active). Adaptive and All profiles are unchanged. When `activate_tool` promotes a tool, Obsidian now shows a Notice: `MCP Connector: "<tool_name>" promoted to active`. Added `persist` boolean parameter (default `false`): with `persist=false` the tool is enabled immediately in the current session only with no `data.json` write; with `persist=true` the promotion is saved and survives reconnects (previous behavior). (PR #248, #249, #250, closes #247)

## [0.15.0] — 2026-06-09

### Changed

- **Semantic search honours `Files & Links → Excluded files`.** The embedding indexer now skips files the user has excluded via Obsidian's exclusion setting (`MetadataCache.isUserIgnored`), matching the behaviour already established by `get_recent_files`. The filter applies in **both** the full rebuild path and the live vault-event listener, so a file in an excluded folder neither enters the index on a rebuild nor re-enters it when edited. Existing chunks indexed before a folder was excluded are left in place (no destructive purge on a settings change) and filtered out of `search_vault_smart` results at query time; physical cleanup happens on the next manual Rebuild. No new setting or UI. (RFC #238, option A + D3, PR #244 by @marcoaperez)

### Fixed

- **Type-safe frontmatter and cache iterator casts.** `processFrontMatter` callback parameters and `MetadataCache.frontmatter` accesses are now cast to `Record<string, unknown>` at the point of use; `Map.keys().next().value` in the embedder LRU cache is annotated as `string | undefined`; `JSON.parse` return in the test mock is cast to `unknown`. Reduces Obsidian plugin review scanner warning count with no behaviour change.

## [0.14.2] — 2026-06-09

### Fixed

- **Obsidian plugin review scanner: zero Errors.** Resolved two blocker Errors that were preventing store review: removed bare `eslint-disable` directives flagged as policy violations; replaced them with typed casts (`as unknown as { on: ... }`) so the vault event subscription compiles cleanly. Reduced Warning count: replaced all bare `setTimeout`/`setInterval`/`clearTimeout`/`clearInterval` calls with `window.*` equivalents across `main.ts`, `fetch.ts`, `embedder.ts`, and `indexer.ts` for popout-window compatibility; replaced 20+ `as TFile` casts with `instanceof TFile` guards across the tools layer; narrowed `any`-typed frontmatter values and regex callback results with explicit casts. No behaviour changes.

## [0.14.1] — 2026-06-08

### Fixed

- **Removed `fs` module import from node detection.** `existsSync` was used as a path pre-filter before spawning candidate binaries. The spawning loops already handle `ENOENT` via a catch block, so the check was redundant. Dropping the import eliminates the Direct Filesystem Access warning in the Obsidian plugin store scanner. The `pathExists` option in `detectNode`/`detectBrew` is kept for test injection. (commit a53d107)

## [0.14.0] — 2026-06-08

### Added

- **Adaptive tool loading: profile selector, `tool_catalog`, and `activate_tool`.** The plugin exposes all 43 tools by default (no change from prior behavior). A new profile selector in settings lets you reduce the per-session token cost. Three profiles: **All** (default, unchanged), **Core** (13 essential tools always active), **Adaptive** (Core plus frequency-promoted tools). Two meta-tools are always active regardless of profile: `tool_catalog` returns the full inventory with active/inactive/promoted status and call count; `activate_tool` promotes an inactive tool to `data.json` and emits `notifications/tools/list_changed`. In Adaptive mode, tools called 3 or more times auto-promote on the next connect. (PR #239, closes #235)

## [0.13.1] — 2026-06-03

### Fixed

- **`search_vault_smart` excerpt quality improved.** The `excerpt` field no longer duplicates the `heading` (which is already a separate result key). Maximum length raised from 200 to 500 characters. Truncation now breaks at a word boundary and appends `...` instead of cutting mid-character. (PR #236, proposed by @folotp)

## [0.13.0] — 2026-06-01

### Added

- **`execute_template` falls back to the core Templates plugin when Templater is absent.** Vaults that use Obsidian's built-in Templates plugin instead of the Templater community plugin now get `{{title}}`, `{{date}}`, and `{{time}}` substitution out of the box, using the formats configured in Templates settings. The `arguments` map is Templater-specific and is ignored on this path (a `warning` field is included in the response). When neither engine is available the error reads "No template engine found." (PR #233)

### Changed

- **`execute_template` now returns structured JSON error codes** matching the pattern used by `execute_dataview_query`. MCP clients and LLM agents can branch on `errorCode` without parsing text: `templater_not_installed`, `template_not_found`, `template_execution_failed`, `core_templates_execution_failed`. (PR #232)
- **`search_vault` is now fully in-process.** The DQL path delegates to the Dataview plugin API directly (`app.plugins.plugins.dataview.api.query`) — same engine as `execute_dataview_query`. The JsonLogic path iterates the vault via `MetadataCache` with `json-logic-js`. No Local REST API plugin required. **Breaking:** the DQL response format changes from the Local REST API envelope to the native Dataview result shape (`{type, headers, values}` for TABLE, etc.). (PR #227)
- **Removed 0.3.x binary compat shim** (`POST /templates/execute` route). Users still on the pre-0.4.0 standalone binary should upgrade to the current plugin version.

### Security

- **Removed `obsidian-local-rest-api` dependency, eliminating all associated CVEs** (`node-forge` GHSA-554w-wpv2-vw27 / GHSA-5gfm-wpxj-wjgq / GHSA-65ch-62r8-g69g / GHSA-2328-f5f3-gj25 / GHSA-q67f-28xg-22rw / GHSA-5m6q-g25r-mvwx / GHSA-ppp5-5v6c-4jwp, `uuid` GHSA-w5hq-g745-h8pq, `on-headers` GHSA-76c9-3jph-rj3q, `minimatch` multiple ranges). (PR #227)

### Fixed

- **Cleaned up stale `obsidian-daily-notes-interface` type declarations.** Added a `declare module` augmentation in `src/types.ts` for the weekly, monthly, quarterly, and yearly functions that the library exports at runtime but omits from its `.d.ts`. Removed the local `PeriodicNotesLibRuntime` cast from `periodicNotesDetector.ts`. (PR #231)

## [0.12.0] — 2026-05-31

### Added

- **EmbeddingGemma 300M unlocks full 2K-token context on WebGPU.** Previously capped at 512 tokens on all backends due to a SafeInt overflow in `onnxruntime-web@1.26.0` WASM (upstream: microsoft/onnxruntime#28726). The WebGPU execution provider bypasses the WASM integer math path entirely, so EmbeddingGemma now uses its full 2048-token window on Apple Silicon and any platform with a WebGPU adapter. The WASM path stays at 512. The chunker is now provider-driven: `makeChunkerForProvider` reads `provider.getMaxInputTokens()` at embed time so chunk size tracks the active backend automatically. (PR #208)

### Changed

- **FORMAT_VERSION 3 → 4.** Chunk boundaries shift when the provider-driven chunker replaces the hardcoded 512-token cap, invalidating stored `contentHash` values for v3 indexes. Index migration is now silent: the previous `IndexWipeMigrationModal` blocked indefinitely during Obsidian's "Loading plugins..." splash; the wipe now runs immediately and a Notice appears after `onLayoutReady`. (PR #208)
- **Rebuild deferred to `onLayoutReady`.** `vault.getMarkdownFiles()` returns an empty snapshot during `onload()` while Obsidian's vault scan is still in flight; triggering a rebuild there silently produced a 0-chunk store. All post-migration rebuild triggers now defer to `onLayoutReady`. (PR #208)

### Fixed

- **Live DLC index updates now persist to disk.** `LiveIndexerImpl` mutated the in-memory store on each vault event but never called `store.flush()`, losing all changes on restart. A debounced 5-second flush now runs after each processed file; bursts coalesce into one write, and `stop()` / `flush()` always drain any pending flush before returning. (PR #219)
- **DLC indexers now stay subscribed to vault events.** `startRebuildFor` previously created a `LiveIndexer`, ran `rebuildAll()`, and dropped the reference — vault events between rebuilds were silently lost. DLC indexers are now persistent across the plugin lifecycle, auto-subscribed at plugin load for the active provider when its store has content, and stopped cleanly on plugin unload. (PR #219)

## [0.11.2] — 2026-05-31

### Fixed

- CI lockfile mismatch after `packages/test-site` removal. (PR #215)

## [0.11.1] — 2026-05-31

### Changed

- **Indexer rebuild is now linear instead of quadratic.** `processOnePath` previously
  walked the entire embedding store on every file processed during a full re-index
  (O(N×M) over vault size). A secondary `Map<filePath, Set<chunkId>>` index now
  makes per-file lookup O(chunks-in-file). `delete(filePath)` gets the same speedup.
  Large vaults with many files will see noticeably faster rebuild times. (PR #211)

### Removed

- Unused imports and a dead export removed across six source files (no behavior change). (PR #210)

## [0.11.0] — 2026-05-30

### Added

- **WebGPU acceleration for DLC embedding providers.** EmbeddingGemma 300M and
  MultilinguaE5-base now run on the WebGPU execution provider (Apple Silicon Metal,
  and any platform with a WebGPU adapter) when `navigator.gpu.requestAdapter()`
  returns a non-null adapter. The probe runs once at startup and is cached; the
  correct ONNX environment is selected atomically before the first pipeline call.
  WebGPU inference bypasses the WASM runtime entirely, which also sidesteps the
  SafeInt overflow in `onnxruntime-web@1.26.0` WASM for 768-dim models.
  On machines without WebGPU, providers fall back to CPU with `dtype: "q8"` to
  avoid WASM OOM (previously MultilinguaE5-base fp32 triggered `std::bad_alloc`).
  (PR #205, PR #206, ADR-0007)

- **Transformers.js v4 upgrade.** Replaces `@xenova/transformers@2.17.2` with
  `@huggingface/transformers@4.2.0` and pins `onnxruntime-web` to
  `1.26.0-dev.20260416-b7804b056c` (first build with ONNX IR v10 support).
  EmbeddingGemma 300M and MultilinguaE5-base previously failed silently on
  0.10.x because the bundled `onnxruntime-web` capped at IR v8. (ADR-0007, PR #205)

### Changed

- **FORMAT_VERSION 2 → 3.** Indexes built with the Xenova runtime are incompatible
  with the HuggingFace v4 runtime. Upgrading triggers an `IndexWipeMigrationModal`
  that prompts before wiping stale indexes. "Rebuild now" immediately starts the
  download and rebuild for the active provider, with no manual Settings navigation required.
  Escape and overlay-dismiss dismiss the modal without hanging startup.

### Fixed

- **`import.meta` patterns in the bundle (B1).** `Object(import.meta).url` and
  `typeof import.meta` (emitted by `@huggingface/transformers` v4) were not caught
  by Bun's `define` token-replacement and caused `SyntaxError: Cannot use
  'import.meta' outside a module` on plugin load. A post-build step in
  `bun.config.ts` replaces both patterns and asserts at least one occurrence each;
  the build fails loudly if upstream changes the emit.

- **OrtRun SafeInt overflow on large vaults (B2).** Whitespace-based chunking
  underestimates BPE token count for code, URLs, camelCase, and non-ASCII text.
  Chunks within the word limit could exceed `max_position_embeddings` in real
  tokens and trigger an integer overflow in OrtRun. Fixed by passing
  `truncation: true` with explicit `max_length` at every pipeline call site
  (Gemma 2048, E5 512, MiniLM 256).

- **"Rebuild now" only wiped, never rebuilt (B3).** The `IndexWipeMigrationModal`
  wiped the stale index but did not trigger the actual rebuild. Users had to
  navigate to Settings manually. Fixed by auto-calling `startRebuildFor` (DLC
  providers) or `startIndexerIfNeeded` (native MiniLM) immediately after wipe.

- **DLC indexer started unnecessarily for native MiniLM provider.**
  `startIndexerIfNeeded()` ran for all non-Smart-Connections providers, including
  DLC providers that manage their own indexer. Guarded with `!usingDlcProvider`.

- **Settings UI showed 0 chunks for DLC providers.** `refreshStatus()` always read
  from `state.store` (hardwired to the native MiniLM store). Now reads
  `registry.storeFor(key, 768).size()` for EmbeddingGemma and MultilinguaE5.

## [0.10.0] — 2026-05-27

### Added

- **MCP Prompts — vault-native prompt library.** Every `.md` file in the vault's
  `Prompts/` folder tagged `#mcp-tools-prompt` is now automatically exposed as an
  MCP prompt. No configuration required — edit prompts directly in Obsidian.
  Discovery uses in-process `getMarkdownFiles()` + metadata cache (zero HTTP calls).
  Prompt arguments are declared with `<% tp.mcpTools.prompt("name", "desc") %>` syntax
  and injected via `{{name}}` Mustache placeholders at invocation time.
  A `VaultWatcher` keeps the list live as files are created, renamed, or deleted.
  Templater is not required — argument declarations are stripped from the rendered
  output; all other Templater expressions pass through verbatim. (ADR-0006, PR #197)

  MCP client integration:
  - **Claude Desktop**: prompts appear under "Attach from MCP" → `mcp-tools-istefox`.
  - **Claude Code**: slash commands `/mcp__mcp-tools-istefox__<prompt-name>`.
  - **Other clients**: any MCP client that supports `prompts/list` + `prompts/get`.

## [0.9.0] — 2026-05-27

### Added

- **Multilingual embedding providers with download-on-demand (DLC).** Introduces a
  pluggable `EmbeddingProvider` interface and three new ONNX providers available
  on demand: **Gemma 300M** (768d, recommended for non-Latin vaults),
  **Multilingual-E5-Base** (768d, alternative multilingual model), and a
  **native MiniLM-L6-v2** adapter (existing model, now exposed through the
  unified interface). Providers are downloaded from Hugging Face on first use
  and swapped live without restart. A per-provider binary store tracks each
  model's index independently. (ADR-0005, PR #194)

  Key mechanics:
  - **Auto-suggest**: on startup, `search_vault_smart` samples the vault for
    non-ASCII character ratio; vaults above 30% automatically surface a
    recommendation banner to switch to `embedding-gemma-300m`.
  - **Live swap**: selecting a new provider in settings triggers a background
    rebuild; the previous provider continues to serve queries until the new
    index is ready.
  - **DLC progress UI**: settings panel shows download progress, current
    provider, and index status per model.
  - **Crash-safe migration**: v1 flat store (`embeddings.bin`) is migrated to
    the per-provider directory layout using a `.migrating` sentinel that
    prevents partial migration state on crash.

- **`scope` parameter for `find_broken_links`.** Optional `scope: string[]`
  limits the scan to vault-relative path prefixes — mirrors `search_and_replace`.
  Addresses payload overflow on large vaults (~1860 links / 612K chars on 1050
  files). Omitting `scope` preserves vault-wide behaviour. (#193, PR #195)

### Changed

- **Chunker enhancements.** Frontmatter is now emitted as a dedicated
  `#frontmatter` chunk for independent embedding; H3 sub-sections split before
  the sliding-window fallback; sentence-level overlap wrapper at embed time
  (stored text is unchanged); CRLF-safe heading detection.
- **`search_vault_smart`** wired to the new provider factory — queries route to
  whichever provider is active (native MiniLM, Gemma, E5, or Smart Connections).

### Fixed

- **Port tests no longer fail when Obsidian is running.** `bindWithFallback`
  tests used the production `PORT_RANGE` (27200+); if the plugin was live, all
  three tests failed. Rewritten to use OS-assigned ephemeral ports.

## [0.8.2] — 2026-05-27

### Fixed

- **`search_vault_smart` broken with Smart Connections v4.** SC v4 removed `window.SmartSearch`; the v2 fallback in `loadSmartSearchAPI` blindly assigned `plugin.env` (which has no `search()` in SC v4) as the API, causing `installed: true` with an uncallable search function. The stream then closed immediately, permanently blocking access to `smart_sources`. Fixed by guarding the v2 fallback with `typeof candidate.search === "function"` — if `env` has no callable `search()`, polling continues until the v3 path (`smart_sources`) becomes ready. Also tightened the `takeWhile` predicate to `typeof dep.api?.search !== "function"` for defence-in-depth. (#186)

## [0.8.1] — 2026-05-27

### Fixed

- **Migration detector false positive on absolute npx path.** The legacy-install detector used strict string equality (`command === "npx"`), causing any absolute path to the npx binary (e.g. `/opt/homebrew/bin/npx`) to be falsely classified as a leftover 0.3.x config entry. Changed to `path.basename(command) === "npx"` so any absolute path whose basename is `npx` is correctly recognised as the current 0.4.x shape. Also corrected the lingering-legacy notice text, which referenced a settings section that does not exist. (#188)

## [0.8.0] — 2026-05-26

### Added

- **Vault Intelligence tools (5, Module E).** `find_broken_links`,
  `find_orphaned_notes`, `search_and_replace`, `get_note_outline`, and
  `list_bookmarks` add vault graph maintenance, bulk editing with a safe
  dry-run gate, heading navigation, and access to native Obsidian bookmarks.
  All tools use Obsidian's metadata cache (no direct file system access).
  Tool count 38 → 43. (ADR-0004)

## [0.7.0] — 2026-05-26

### Added

- **`execute_dataview_query` — in-process Dataview DQL tool.** New tool that
  runs a DQL query directly against the Dataview plugin API
  (`app.plugins.plugins.dataview.api.query(query, sourcePath)`) and returns
  the native typed result — `{type:"table", headers, values}` /
  `{type:"list", values}` / `{type:"task", values}` / `{type:"calendar", values}`.
  In-process: no Local REST API required. Three-state plugin detection
  surfaces a distinct `errorCode` per cause: `dataview_not_installed`
  (permanent), `dataview_not_ready` (transient — the plugin is loaded but
  the index hasn't finished building yet, Dataview fires
  `dataview:index-ready` when done), and `dataview_query_failed` (the DQL
  was parsed/evaluated by Dataview and rejected — Dataview's error string
  surfaces verbatim). DQL validation is delegated to Dataview entirely;
  ArkType only validates the boundary string shapes. Coexists with
  `search_vault` (which keeps its LRA-coupled DQL + JsonLogic path
  unchanged for backward compatibility) — the new tool's `.describe()`
  guides agents to prefer it for new DQL workflows. Large results are not
  truncated at the tool level; `.describe()` recommends in-DQL `LIMIT`.
  Tool count 37 → 38. **The LRA-coupled count stays at 1** —
  `search_vault` is the only remaining LRA-coupled tool. (ADR-0003, #166)

### Fixed

- **`execute_dataview_query` — hardened against runtime exceptions.** Wrapped
  `plugin.api.query()` and `JSON.stringify(result.value)` in try/catch so
  internal Dataview throws (broken index, torn-down plugin) and non-serialisable
  results (circular `Link`/`DateTime`/`TFile` objects) return a structured
  `{ isError: true, errorCode: "dataview_query_failed" }` instead of an
  unhandled rejection. `String()` coercion on `result.error` guards against
  the real plugin returning an `Error` object instead of a plain string. (#174)

- **`set_note_property` — arrays sent as JSON-encoded strings are now coerced
  to native YAML lists.** LLM clients (including Claude) sometimes serialize
  array values as JSON-encoded strings (`'["a","b","c"]'`) instead of native
  JSON arrays when constructing tool calls. The handler now detects and unwraps
  homogeneous `string[]` or `number[]` values before passing them to
  `processFrontMatter`, so `tags: '["a","b","c"]'` no longer appears in
  frontmatter — you get the proper YAML list instead. Mixed-type arrays and
  plain bracket strings are left unchanged. (#176)

## [0.6.0] — 2026-05-24

### Added

- **Atomic frontmatter property tools (4).** `get_note_property`,
  `set_note_property`, `delete_note_property`, and `list_property_values`
  give single-key access to note frontmatter without the whole-block
  read-modify-write of `patch_vault_file targetType:"frontmatter"`.
  Writes go through Obsidian's atomic `processFrontMatter`;
  reads/enumeration use the metadata cache (no file I/O).
  `set_note_property` auto-inits a missing block and treats `value:null`
  as delete; `list_property_values` is scale-safe
  (`limit`/`truncated`/`totalDistinct`). Tool count 30 → 34. (ADR-0001)
- **Periodic notes tools (3).** `get_or_create_daily_note(date?)`,
  `get_or_create_periodic_note(period, date?)`, and
  `append_to_periodic_note(period?='daily', content, date?, underHeading?)`
  give one-call access to daily / weekly / monthly / quarterly / yearly
  notes without the agent having to know the user's folder layout or
  date format. When the Daily Notes core plugin or the community
  Periodic Notes plugin is enabled, creation delegates to the plugin's
  API (via `obsidian-daily-notes-interface`) so the configured template
  + `{{date}}` / `{{title}}` interpolations run; otherwise the note is
  created as an empty file at the ISO path under the vault root.
  `append_to_periodic_note` reuses the `patch_vault_file` heading walker
  for `underHeading`, with strict `errorCode: "heading_not_found"` and
  **no rollback** of an auto-created file (the file's existence is the
  right end state — add the heading via `patch_vault_file` and retry).
  Structured writes compose: get the resolved path, then
  `set_note_property` or `patch_vault_file` — there is no dedicated
  `patch_periodic_note` (ADR-0002 Alternatives #7–#8, raised in #160).
  Path / existence / creation centralised in
  `services/periodicNotesDetector.ts` (`resolvePeriodicNote(app, period,
  date?) → {path, exists, create()}`) so future periodic-aware tools
  reuse the same seam. Per-period ISO date validation
  (`errorCode: "invalid_date_for_period"` on shape or value mismatch).
  `obsidian-daily-notes-interface` promoted from transitive (via LRA)
  to direct dependency of `packages/obsidian-plugin`. Tool count
  34 → 37. (ADR-0002, #160)

### Removed

- **Dead 0.3.x HTTP handlers in `main.ts`.** `handleTemplateExecution`
  and `handleSearchRequest` were Express-style request handlers from
  the pre-0.4.x line; they survived the in-process HTTP-embedded pivot
  as private methods with no call site (verified: no reference, binding,
  or reflection dispatch). Removed (~180 LOC) along with the now-orphan
  imports. No behaviour change — template execution and smart search
  run through the in-process MCP path (`executeTemplate` /
  `templatesCompat`, `search_vault_smart`).

### Fixed

- **`rename_heading`: wikilink alias tokenizer split on the last `|`
  instead of the first.** `rewriteBacklinker` parsed
  `[[note#A|B|C]]` as heading `A|B` / alias `C` rather than heading
  `A` / alias `B|C`, so a backlinker reference with a piped alias
  could be skipped on rename (lost link integrity). Obsidian's
  wikilink grammar treats the first `|` as the alias separator;
  `lastIndexOf("|")` → `indexOf("|")` aligns the tokenizer with it.
  A heading whose text literally contains `|` is unaddressable by
  wikilink and is only reachable via a markdown link (handled
  correctly already — the md-link branch keeps the post-`#` fragment
  literal). The prior edge-case-#7 test asserted the buggy behaviour;
  it is corrected and joined by fixtures for `[[note#A|B|C]]`, a
  `|`-named heading skipped via wikilink, and a `|`-named heading
  rewritten via markdown link. (#158)

### Continuous integration

- Drop the retired `feat/http-embedded` branch from `ci.yml`
  push/pull-request triggers (deleted from origin 2026-05-16 at
  0-ahead). Prevents an accidental future recreation of that branch
  name from reactivating CI on an unprotected ref. Stale references
  in `CLAUDE.md` (Stack-table CI row, Testing & CI section) are
  removed in the same change; historical mentions (discharge note,
  ruleset history) are preserved. (#154)

### Documentation

- `.gitignore` `main.js` block condensed from 5 lines to 2; the full
  outage context already lives in `CLAUDE.md` Gotchas. (#155)
- `CLAUDE.md` Stack-table `Toolchain pinning` row now explicitly says
  the `1.3.12` pin applies to `release.yml` only — `ci.yml`
  deliberately runs on `bun-version: latest` (deferred divergence
  documented in #150). (#155)

## [0.5.0] — 2026-05-18

### Added

- **`rename_heading` tool** — renames a heading in a vault file and
  rewrites every backlinking reference (wikilinks, markdown links, and
  subheading-path links) across the vault so links keep resolving.
  Multi-match is disambiguated with an optional `from.level`; an
  ambiguous match, a name collision with an existing heading, or a
  mid-walk write failure each fail loud with a specific `errorCode`
  and a recoverable file list.

## [0.4.10] — 2026-05-18

### Added

- **Heading patching now works on notes with no H1.** `patch_vault_file`
  and `patch_active_file` heading targets succeed on the common
  Obsidian pattern of a frontmatter `title:` with the body starting at
  `##` — a file with no `#` heading at all has an unambiguous root and
  is accepted automatically. A new optional `allowRootHeadings`
  parameter opts in to the same for the ambiguous case where an H1
  exists elsewhere in the note (default off; the existing fail-loud
  guard is unchanged for that case without it).

### Fixed

- **Heading `replace` no longer destroys content around fenced code
  (data integrity).** Replacing a heading section whose body contained
  a fenced code block with `##` lines inside silently truncated at the
  first in-fence `##`, leaving the rest of the block (and the section
  tail) orphaned in the file while reporting success. The section
  boundary now treats lines inside ` ``` ` / `~~~` fences as opaque,
  for both `patch_vault_file` and `patch_active_file`.
- **`get_vault_file_partial` frontmatter mode gives an actionable
  error.** When a frontmatter block is present but Obsidian's metadata
  cache could not parse it (commonly an unquoted scalar whose value
  contains `": "`), the tool reported a misleading "File has no
  frontmatter"; it now names the likely cause and the fix.

## [0.4.9] — 2026-05-17

### Security

- **`fetch` now refuses non-`http(s)` and internal targets.** The
  `url` argument is validated before any request: `file:`, `data:`,
  `blob:` and other non-HTTP(S) schemes are rejected (closes a local
  file-read vector), and requests to `localhost`, `*.local`,
  loopback/link-local and RFC-1918 private ranges are refused (SSRF).
  **Behavioural change:** fetching a local dev server or an internal
  host via this tool no longer works. DNS-rebinding is out of scope.
- **No-shell process execution.** The Node/npx detection and the
  `mcp-remote` pre-warm paths replaced the shell-string command form
  with an `execFile` + argv-array invocation, so a binary path
  containing shell metacharacters can no longer inject.
- **Request body cap (1 MiB)** on the local HTTP MCP server — an
  oversized declared `Content-Length` is rejected with `413` before
  the body is buffered (renderer OOM guard).
- **Tool-error logs no longer include tool arguments.** On a tool
  failure only the tool name is logged; `arguments` (which can carry
  note content, paths, queries) are no longer written to the on-disk
  diagnostic log.
- **Command id is trimmed** before the permission decision, so stray
  whitespace cannot defeat an exact-id allowlist entry.

### Fixed

- **Silent embedding-store corruption (data integrity).** An
  interrupted flush could leave a new vector file paired with a stale
  index that loaded without warning and sliced vectors at wrong
  offsets. A write-sentinel now detects an interrupted write on the
  next load and rebuilds cleanly; a defence-in-depth bounds check
  skips any out-of-range record instead of producing a
  wrong-dimension vector.
- **Transient read errors no longer drop a note's embeddings.** A
  file lock or I/O hiccup during indexing was treated as a deletion
  and permanently removed that note's vectors; it is now distinguished
  from a genuine deletion (note still in the vault → kept and retried).
- **Cross-feature settings loss.** Concurrent settings writes from
  different features (e.g. a permission decision while the settings UI
  saves, or token rotation) could silently overwrite each other's
  slice of `data.json`. All persistence now serializes through one
  shared lock.
- **HTTP server releases its port on disable/restart.** With an open
  `mcp-remote` stream `server.close()` never resolved, so the port
  "walked" on the next start and the client lost its connection;
  connections are now drained on close.
- **Concurrent `execute_template` calls no longer corrupt each
  other** — template execution (which temporarily patches a shared
  Templater function) is now serialized.
- **`create_vault_file` / `append_to_vault_file`** return a clean
  error instead of an uncaught failure when the target path is a
  folder.
- **BRAT install regression on 0.4.7 / 0.4.8 fixed.** The
  `obsidian-plugin-*.zip` convenience asset, dropped at 0.4.7, is
  restored to the 0.4.x release artifacts (issue
  [#124](https://github.com/istefox/obsidian-mcp-connector/issues/124));
  the existing 0.4.7/0.4.8 releases were back-filled.
- Minor: the embedder model cache is cleared on unload; prompt
  frontmatter `tags` are validated as a string array.

### Changed

- `fetch` clamps `maxLength` to 500 000 characters and applies a 30 s
  request timeout (previously unbounded / could hang indefinitely).

## [0.4.8] — 2026-05-16

### Fixed

- **Reproducible build (Obsidian automated "Build verification")** —
  `onnxruntime-web/dist/ort-web.node.js` resolves its directory from
  `__dirname`/`__filename`; with the `target:"node"` bundle Bun baked
  the build machine's absolute path
  (`/home/runner/work/.../onnxruntime-web/...`) into `main.js`, so a
  rebuild from source on any other machine no longer matched the
  released artifact and the community-store automated review reported
  *"the main.js built from source does not match the release artifact"*.
  Neutralised `__dirname`/`__filename` in the bundler `define` block
  (same proven approach as the `import.meta.url` fix in #100; the
  resolved value is dead — onnxruntime-web runs as WASM, CDN-pinned,
  `allowLocalModels=false`, `onnxruntime-node` shimmed).
- **Pinned the build toolchain** — `bun-version` in the release
  workflow and `mise.toml` were `latest` (non-deterministic across
  builds). Pinned both to `1.3.12` so CI releases are reproducible,
  per the store reviewer's recommendation.

## [0.4.7] — 2026-05-16

### Added

- **`get_vault_file_partial` tool** — partial-read access to a vault
  file via four modes operating on Obsidian's already-cached metadata
  (`MetadataCache`) and `vault.cachedRead`. No Local REST API
  required. Useful for context-window economics on large notes
  (e.g. spot-check a frontmatter field on a 30 KB file without
  loading the body).

  Originated as RFC [#77](https://github.com/istefox/obsidian-mcp-connector/issues/77)
  from @folotp (2026-05-04 upstream), originally triaged as a LRA
  passthrough wrapper. Re-anchored in-process per bilateral lockin
  between @istefox and @folotp on 2026-05-13 (issue #77
  [comment 4440557399](https://github.com/istefox/obsidian-mcp-connector/issues/77#issuecomment-4440557399) /
  [4440927656](https://github.com/istefox/obsidian-mcp-connector/issues/77#issuecomment-4440927656) /
  [4440988763](https://github.com/istefox/obsidian-mcp-connector/issues/77#issuecomment-4440988763)),
  aligning the tool with the 0.4.x "LRA-optional" stance — bumping
  the "works without LRA" count from 27 to **28** of 29 tools.

  Schema: `{ filename, mode, target?, targetDelimiter? }` (Option A
  verbatim from the RFC).

  - **`mode: "frontmatter"`** — returns a single frontmatter field
    value (scalar / array / nested object), serialised as JSON.
    Zero file I/O (cache-only). Requires `target`.
  - **`mode: "document-map"`** — returns the file outline:
    `{ path, frontmatter: [keys], headings: [{heading, level, line}],
    blocks: [ids] }`. Zero file I/O (cache-only). `target` ignored.
  - **`mode: "heading"`** — returns the markdown section under the
    target heading, from the heading line (inclusive) to before the
    next same-or-higher-level heading (exclusive) or EOF. Nested
    paths via `targetDelimiter` (default `"::"`, e.g.
    `"Parent::Child::Grandchild"`). Ambiguous targets
    (multiple matches at the same depth) fail loud with `isError:
    true`. Requires `target`.
  - **`mode: "block"`** — returns the markdown range of the block
    reference identified by `target` (with or without the leading
    `^`). Requires `target`.

  All four modes fail loud with `isError: true` and a descriptive
  message on missing target, missing field/heading/block, ambiguous
  heading, frontmatter-less file (frontmatter mode), or
  filename-not-resolved. Schema validates the `mode` to the four-value
  union at arktype layer; out-of-range modes never reach the handler.

  Authorisation gate matches `list_tags` / `get_files_by_tag` /
  `get_recent_files` — no per-tool allowlist, no plugin dependency,
  read-only. Out of scope (deferred if surfaced): folder-scoped
  filtering, regex-match on heading text, case-insensitive heading
  match, multi-target batch.

  Pinned by 24 cases in `getVaultFilePartial.test.ts` following the
  priority order adopted in the #77 close-out (PRIMARY depth for
  `frontmatter` + `document-map` since they are the zero-I/O
  cache-only paths consumers reach for most heavily; SECONDARY
  positive + missing + ambiguous coverage for `heading` + `block`).
  Mock surface untouched — the existing `setMockMetadata()` helper
  covers headings, blocks, and frontmatter shapes shipped from PR #87.

- **`get_recent_files` tool** — returns the most recently modified
  markdown files in the vault, ordered by `mtime` descending with a
  `path` ascending tiebreaker on equal `mtime` (so repeat calls return
  deterministic order on bulk-import / sync-event ties). Useful
  agent-recency context (proposed by @istefox in
  [#69 upstream comment](https://github.com/jacksteamdev/obsidian-mcp-tools/pull/69#issuecomment-4371427847)
  as a "smallest-wins-first" candidate; confirmed as NEXT after the
  PR #93 merge in
  [#93 close-out](https://github.com/istefox/obsidian-mcp-connector/pull/93#issuecomment-4418358887);
  shipped in PR #94; review follow-ups (LOW1/LOW2/LOW3 from
  [#94 close-out](https://github.com/istefox/obsidian-mcp-connector/pull/94))
  landed in the same `[Unreleased]` block).

  Schema: `{ limit?: number }`. `limit` is an arktype-validated integer
  in `[1, 100]` (default 20). Out-of-range values, zero, negatives, and
  non-integers are rejected at schema-validation time — fail-loud, no
  silent clamping, matching the validation bias of the rest of the
  tool surface.

  Response shape:
  ```json
  {
    "totalFiles": 250,
    "files": [
      { "path": "Notes/today.md", "mtime": 1715432100000, "ctime": 1715000000000, "size": 1234 }
    ]
  }
  ```
  Timestamps are Unix epoch milliseconds (raw `TFile.stat.mtime` /
  `TFile.stat.ctime`); `size` is the file's byte length. `totalFiles`
  counts the full visible (post-exclusion) markdown set before the
  recency slice, matching the contract of `get_files_by_tag` so callers
  can detect whether `limit` truncated the result.

  Honours Obsidian's `Files & Links → Excluded files` configuration via
  the runtime `MetadataCache.isUserIgnored(path)` accessor. The cast
  through `unknown` mirrors the pattern used by `list_tags` for
  `metadataCache.getTags` (both methods exist at runtime but are not
  surfaced by the bundled `obsidian.d.ts`). If the accessor is
  unavailable (future Obsidian rename / removal), the handler degrades
  gracefully to "no exclusion applied" and emits a one-shot
  `logger.warn` so the regression is observable in the plugin log
  instead of silently surfacing user-ignored entries. Markdown-only
  via `vault.getMarkdownFiles()`; non-markdown files are not surfaced.

  Authorization gate matches `list_tags` / `get_files_by_tag` — no
  per-tool allowlist, no plugin dependency, read-only. Out of scope
  (deferred for a follow-up if user demand surfaces): folder-scoped
  filtering, sort key parameter, non-markdown surface.

  Pinned by 12 cases in `getRecentFiles.test.ts` (schema name,
  empty-vault response, mtime ordering, equal-mtime path-ascending
  tiebreaker, default limit of 20, explicit limit, limit > totalFiles
  graceful path, full per-entry shape including `size`, non-markdown
  filter, graceful degradation when `isUserIgnored` is absent,
  `isUserIgnored` exclusion when present, and arktype boundary
  validation covering 0 / -5 / 5.5 / 101 rejects and 1 / 100 boundary
  accepts). Mock surface in `test-setup.ts` extended additively with
  `setMockIgnored(path)` + `metadataCache.isUserIgnored` (same pattern
  that landed `setMockFileStat()` in #93 — reusable for any follow-up
  tool that filters against the user-ignored set).

## [0.4.6] — 2026-05-11

### Added

- **`rename_vault_file` tool** — renames or moves a vault file via
  `app.fileManager.renameFile`, preserving link integrity across the
  vault (wikilinks, markdown links, embeds, and frontmatter aliases
  pointing at the source path are rewritten atomically by Obsidian).
  Schema: `{ from, to }`, both required, both vault-root relative.
  Response on success: `{ ok: true, path: <to> }`. Closes the gap
  whereby an MCP client could only emulate rename via
  `read + create + delete`, which destroys every backlink to the file
  on every move.

  Error semantics, all surfaced as `isError: true` with a descriptive
  message:
  - `from` does not resolve → "Source file not found: …"
  - `to` already exists → "Destination already exists: …" (no overwrite)
  - destination parent directory does not exist → "Destination parent
    directory does not exist: …" (fail-loud, NOT auto-created — mirrors
    the unresolved-target bias of `patch_*_file` from #6 / #58)
  - `from === to` → "Source and destination are identical: …"
  - underlying `renameFile` rejection → echoed verbatim as
    "Failed to rename: …"

  Authorization gate matches `delete_vault_file` / `create_vault_file`
  (no per-tool allowlist). Out of scope: folder rename and heading
  rename (the latter tracked separately in #68).

  Pinned by 8 cases in `renameVaultFile.test.ts` (schema name, root
  rename + JSON response shape, cross-directory move, all five error
  branches). Mock surface in `test-setup.ts` extended additively with
  `app.fileManager.renameFile` (migrates content, metadata cache,
  stats, and active-file pointer).

  Proposed and triage-accepted by @istefox in
  [#67](https://github.com/istefox/obsidian-mcp-connector/issues/67).

- **`get_server_info` now surfaces the in-process listen address.**
  Adds a `localTransport: { protocol, host, port, path }` field to the
  response when the HTTP server is bound, omitted otherwise. Doubles
  as the third confirmed-positive chain-id discriminator from the soak
  preflight protocol — callers can programmatically assert they are
  routed through the HTTP-embedded server rather than the legacy stdio
  binary. Reported by @folotp via #78. (#91)

- **Recurring `Notice` while legacy 0.3.x state persists post-skip.**
  Once the first-load migration modal has been dismissed
  (`migrationDecision.skippedAt` set), the plugin re-checks legacy
  signals on every subsequent load and surfaces a non-modal `Notice`
  if `hasLegacyBinary` / `hasLegacyClaudeConfigEntry` /
  `hasLegacySettingsKeys` are still true. Three-state action map
  branches the pointer (verify-binary-gone / edit-client-config /
  settings-cleanup) so the nudge is always actionable. Decision logic
  isolated as a pure `decideMigrationAction(signals, hasSkippedAt)`
  function (`noop | notice | modal`) — the first-load modal flow is
  unchanged. (#78, #91)

### Fixed

- **`search_vault`: unhardcoded Local REST API URL.** `searchVault.ts`
  previously hit LRA on a hardcoded `https://127.0.0.1:27124`, the
  only fork tool out of 26 still doing so post-pivot to HTTP-embedded.
  New `McpToolsPlugin.getLocalRestApiUrl()` mirrors the existing
  `getLocalRestApiKey()` shape and reads `bindingHost` + `port` from
  live LRA settings, with a clean fallback to the documented default
  when the LRA plugin cannot be queried (test environment, plugin not
  yet loaded). If a user reconfigures LRA's listen port in Obsidian,
  `search_vault` follows automatically — no plugin restart, no env
  var. (#79, #90)

- **`delete_vault_directory`: ENOTEMPTY error no longer leaks the
  absolute host filesystem path.** The catch block previously bubbled
  the raw Node `fs.rmdir` error message, which embeds the full
  absolute path Node was given and exposes `$HOME`, cloud-sync
  identifiers, and the local vault folder name to the MCP client. The
  fix maps known fs errno codes (`ENOTEMPTY` / `ENOENT` / `EACCES` /
  `EPERM`) to vault-relative messages with the same shape as the
  existing sibling error paths in the same handler. The ENOTEMPTY
  branch additionally hints at the way out
  (`use recursive: "true" to delete it together with its contents`)
  instead of echoing Node's raw error string — caller-actionable
  without prior context. Mock realism update (`test-setup.ts`):
  `adapter.rmdir` now sets `.code` errno on the thrown `Error` and
  embeds a synthetic absolute path, mirroring real Node behaviour;
  this closes the testing gap that let the leak slip past 0.4.5's
  pre-cut tests. Reported by @folotp during the 0.4.5 round-6 verify
  on #86. (#88, #92)

- **`delete_vault_file` / `delete_active_file` now honour the vault's
  "Deleted files" setting instead of permanently unlinking.** Both
  handlers called `app.vault.delete(file)`, a hard unlink that bypasses
  Obsidian's configured deletion strategy (system trash / `.trash/` /
  permanent). Files deleted via MCP were unrecoverable even when the
  vault was set to move deletions to `.trash` — a data-loss risk in
  agentic bulk-delete workflows where many files are removed without
  individual confirmation. Both now route through
  `app.fileManager.trashFile(file)`, which applies the vault preference
  automatically (no manual `trashOption` inspection). `delete_vault_directory`
  is intentionally out of scope — it documents its trash-bypass
  explicitly. Reported by @folotp on a 0.4.6 soak. (#96)

- **`search_vault_smart` now honours the `smart-connections` provider
  setting instead of always invoking the native pipeline.** Two root
  causes: (1) the production wiring never bound the resolved Smart
  Connections API onto the plugin instance, so
  `SmartConnectionsProvider.isReady()` (which reads `plugin.smartSearch`)
  always returned `false` — the tool reported "Semantic search is not
  ready" even with Smart Connections fully loaded and explicitly
  selected; (2) the handler kicked the native Transformers.js indexer
  unconditionally on every call, triggering a HuggingFace embedding
  model download (`ensurePipeline` → `from_pretrained`) even when Smart
  Connections was the selected backend. Fixes: `main.ts` binds
  `this.smartSearch` from the existing `loadSmartSearchAPI` reactive
  loader (same best-effort pattern as the Local REST API binding); the
  `search_vault_smart` handler skips the native indexer kick when Smart
  Connections is the active backend (`smart-connections`, or `auto`
  with Smart Connections available). The "not ready" error is now
  provider-aware — under Smart Connections it names the Smart
  Connections plugin rather than the irrelevant native embedding model.
  Reported by @folotp on a 0.4.6 soak. (#99)

- **"Pre-warm now" no longer dumps a fatal-looking stack trace to the
  console when it actually succeeded.** `mcp-remote` has no `--help`
  flag — probing it throws `ERR_INVALID_URL` on Node 20+/24. The
  pre-warm already recovers correctly (the package is cached by the
  time the probe fails, so it is treated as success), but it echoed the
  raw child-process `Fatal error: TypeError: Invalid URL … at new URL …
  ERR_INVALID_URL` slice into `logger.debug` — and in the shipped build
  `logger` *is* `console`, so a successful pre-warm looked like a crash
  in the user's dev console. Both the catch/recovery branch and the
  success-path stderr log now detect the expected benign probe shape
  and emit a clean one-line confirmation instead of the raw trace.
  Genuinely unexpected stderr (e.g. npm deprecation warnings) is still
  logged verbatim for diagnostics. Reported by @folotp on a 0.4.6 soak.
  (#98)

- **Windows: plugin no longer crashes on load (`fileURLToPath` of a
  baked build-machine path).** `@xenova/transformers/src/env.js` calls
  `fileURLToPath(import.meta.url)` eagerly at module-init. `bun.config.ts`
  neutralised `import.meta.filename` but not `import.meta.url`, so Bun
  baked the **build machine's** absolute path into `main.js` — on the
  GitHub Actions Linux runner, `file:///home/runner/...`. At load on
  Windows, `getPathFromURLWin32` rejects that drive-less POSIX path with
  `TypeError: File URL path must be absolute`, taking down the whole
  plugin before any of our code runs. macOS/Linux were unaffected (a
  POSIX path is still a valid file-URL path there). Fixed by adding
  `import.meta.url` to the `define` block, mirroring the existing
  `import.meta.filename` neutralisation. The placeholder carries a drive
  letter (`file:///C:/…`) on purpose: a drive-less `file:///…` URL
  throws on Windows for the *same* reason as the bug, whereas
  `fileURLToPath` accepts `file:///C:/…` on every platform. The value is
  dead in our build (`env.allowLocalModels = false`, ONNX wasm pinned to
  a CDN) — only the eager call needed to stop throwing. Reported by
  @nathancrum. (#100)

### Changed

- **Migration walkthrough adds an explicit
  "verify-legacy-binary-gone" step** with cross-platform check
  commands (macOS/Linux `ls`, Windows PowerShell `Test-Path`), paired
  with the recurring in-product `Notice` as a backstop. Closes the
  gap that surfaced in the 2026-05-04 post-#83 retrospective where a
  stale legacy binary could silently re-route MCP traffic through the
  unmaintained 0.3.x stdio chain without the user noticing. (#78, #91)

## [0.4.5] — 2026-05-06

### Added

- **`create_vault_directory` tool** — creates a directory at a
  vault-relative path, recursively creating any missing intermediate
  ancestors (`mkdirp` semantics). Idempotent: succeeds silently if the
  directory already exists. Rejects empty paths and refuses to overwrite
  an existing file with the same path. Closes the gap whereby an MCP
  client could create files but not the directories needed to organise
  them. (#86)

- **`delete_vault_directory` tool** — deletes a vault directory via
  `app.vault.adapter.rmdir`. Defaults to non-recursive (fails on a
  non-empty directory); pass `recursive: "true"` to delete the directory
  along with every file and sub-directory it contains. Bottoms out in
  the filesystem adapter, so deleted content does NOT route through the
  Obsidian trash — the call is irreversible from MCP. Closes the gap
  whereby empty directories accumulated as filesystem debris after
  `delete_vault_file` cleared their contents. (#86)

### Fixed

- **`create_vault_file` / `append_to_vault_file` / `execute_template`:
  ENOENT on missing parent directory.** All three handlers called
  `app.vault.create(path, content)` directly without ensuring the
  ancestor chain existed, so any path containing a not-yet-created
  subdirectory failed at the filesystem layer with
  `ENOENT: no such file or directory`. The legacy LRA chain (0.3.x)
  side-stepped this with a single-level `createFolder` shim in
  `_vaultPut`; the in-process 0.4.x handlers regressed by not porting
  it. New shared helper `services/ensureFolderExists.ts` walks every
  ancestor segment root-first, calls `app.vault.createFolder` on the
  first missing one, and tolerates the "already exists" race — extending
  parity with LRA into proper multi-level mkdirp. Reported by @folotp
  in #86 with a worked diff and ENOENT repro; the fix covers the
  three call sites instead of just the two flagged in the report.

### Changed

- **`minAppVersion` raised from `0.15.0` to `1.7.2`.** The new
  directory tools depend on `app.vault.createFolder` (`@since 1.4.0`)
  and `app.vault.adapter.rmdir(path, recursive)` (`@since 1.7.2`). All
  active Obsidian installs are well past 1.7.2 in practice, so this is
  a manifest update rather than a portability blocker — flagging here
  for changelog completeness. BRAT installs gated below 1.7.2 will
  refuse to update; users on those versions should update Obsidian
  before pulling 0.4.5.

## [0.4.4] — 2026-05-05

### Added

- **`list_tags` tool** — lists all tags used across the vault with their
  aggregated usage counts. Backed directly by
  `app.metadataCache.getTags()`, so it includes both inline `#tags` and
  frontmatter tags, deduplicated per file, with no plugin dependency
  (Dataview is not required). Optional `sort` argument:
  `"count"` (default, descending) or `"name"` (alphabetical). Output
  shape:

  ```json
  {
    "totalTags": 3,
    "tags": [
      { "tag": "#project", "count": 23 },
      { "tag": "#daily", "count": 19 },
      { "tag": "#idea", "count": 1 }
    ]
  }
  ```

  Useful for agents discovering content categories before deciding what
  to read or query. Always read-only.

  Pinned by 7 cases in `listTags.test.ts` (schema name, empty vault,
  default count-desc sort, name-asc sort, explicit count sort, nested
  tag paths preserved verbatim).

  Mock surface extended in `test-setup.ts`: `setMockTags()` helper +
  `metadataCache.getTags()` mock; reusable by future tag-related tools
  without further bootstrap.

- **`get_files_by_tag` tool** — sibling of `list_tags`. Takes a tag
  (with or without leading `#`, case-insensitive) and returns every
  vault file containing it, with per-file occurrence count for
  relevance ranking. Counts inline and frontmatter occurrences as
  separate hits (a `getAllTags()`-based dedupe would have collapsed
  `count` to a binary present/absent and lost the search-relevance
  signal). Optional `includeNested` (default `"true"`) makes
  `tag="#project"` match `#project`, `#project/active`,
  `#project/archived`, etc., mirroring Obsidian's tag pane. Empty or
  `#`-only input is rejected with `isError: true`. Sort: count desc,
  path-asc tiebreaker. Output shape:

  ```json
  {
    "tag": "#project",
    "includeNested": true,
    "totalFiles": 2,
    "files": [
      { "path": "notes/active-roadmap.md", "count": 5 },
      { "path": "archive/old-plan.md", "count": 1 }
    ]
  }
  ```

  Pinned by 13 cases in `getFilesByTag.test.ts` (schema name, empty
  vault, inline match, with/without `#`, frontmatter array form,
  inline+frontmatter combined, nested with `includeNested:true`,
  exact-only with `includeNested:false`, case-insensitive match,
  count-desc + path-asc tiebreaker, empty-tag rejected, `#`-only
  rejected, non-markdown files ignored).

- **`get_outgoing_links` tool** — first member of the new "Links"
  section. Returns every link emanating from the given file across
  three layers: body links (`[[wikilink]]`, `[md](path)`), body
  embeds (`![[…]]`), and frontmatter links (e.g. `parent: [[Other]]`).
  Each entry carries `link`, `original`, optional `displayText`,
  `source: "body" | "frontmatter"`, `embed: boolean`,
  `resolved: boolean`, and `targetPath: string | null`. Resolution
  uses the documented public `metadataCache.getFirstLinkpathDest()`
  so callers don't need a round-trip to a separate tool to resolve
  linkpaths into vault paths. Optional `includeEmbeds` (default
  `"true"`) and `includeUnresolved` (default `"true"`). Source file
  not found returns `isError: true`. Order: body → embeds →
  frontmatter, no sort (document position is semantic).

  Pinned by 13 cases in `getOutgoingLinks.test.ts` (schema name,
  source-not-found error, empty file, body links resolved, body
  links unresolved with `targetPath:null`, exclude-unresolved, embeds
  by default, exclude-embeds, frontmatter links resolved, displayText
  preservation, order preservation, all-flags-off minimal subset,
  unresolved frontmatter link).

- **`get_backlinks` tool** — completes the bootstrap of the "Links"
  section. Returns every file that links to the given target, with
  per-source link count. Aggregates resolved backlinks via reverse
  iteration of `metadataCache.resolvedLinks`; opt-in
  `includeUnresolved` (default `"false"`) extends with broken-link
  sources matched by full path, by path without `.md`, or by basename.
  Resolved + unresolved counts from the same source aggregate into a
  single per-source count. Does NOT error if the target file doesn't
  currently exist on disk — backlinks routinely outlive their target
  after delete or rename, and surfacing them is the use case (audit /
  recovery / fix-up). Sort: count desc, path-asc tiebreaker. The
  schema description points callers wanting per-link context
  (`displayText`, raw syntax) at `get_outgoing_links` from each
  source — `resolvedLinks` aggregates per-file so it can't carry
  that detail.

  Pinned by 12 cases in `getBacklinks.test.ts` (schema name, no
  backlinks, single, multiple sources, ignores zero-count, self-link,
  target file missing on disk → no error, default excludes
  unresolved, includeUnresolved basename match, includeUnresolved
  exact-path match, resolved+unresolved aggregation from same source,
  count-desc + path-asc tiebreaker).

- **Mock surface extended in `test-setup.ts`** — supports the three
  new tools and any future link/graph queries:
  - `MockVaultState.metadataCache` per-file: + `tags` / `links` /
    `embeds` / `frontmatterLinks` arrays
  - `MockVaultState`: + `resolvedLinks` / `unresolvedLinks` maps
    (live references; `resetMockVault()` mutates in place to keep
    `mockApp().metadataCache` bindings valid across tests)
  - `setMockMetadata`: extended with `tags` / `links` / `embeds` /
    `frontmatterLinks`
  - new helpers: `setMockResolvedLinks`, `setMockUnresolvedLinks`
  - `mockApp().metadataCache`: + `resolvedLinks` getter,
    `unresolvedLinks` getter, `getFirstLinkpathDest` mock (exact path
    → `+.md` → basename)
  - `mock.module("obsidian")`: + `getAllTags` exported helper
    (kept for future consumers)

## [0.4.3] — 2026-05-05

### Fixed

- **`patch_vault_file targetType:"block"` silently destroyed the
  surrounding fenced code block** when the block id resolved inside a
  code fence on the cache-miss + regex-fallback path (#84, sibling
  regression to #81, surfaced by @folotp's round-042 soak on the actual
  HTTP-embedded chain with xxd-pinned bytes). The 0.4.2 fix gated the
  table branch correctly but missed the fenced-code branch on this
  specific shape: `findBlockReferenceInContent` walks backward from the
  `^block-id` line stopping at blank lines, which captures the **opening
  fence delimiter** as `startLine`. The 0.4.2 caller checked
  `isInsideTableOrFencedCode(lines, blockPos.startLine)` — and the
  helper's fence-counting loop iterates `lines[0..lineIdx-1]` strictly,
  so the fence AT `lineIdx` itself wasn't counted (`inFence=false`) and
  the line itself wasn't checked for being a fence delimiter. Net:
  helper returned false, gate failed, splice replaced the opening fence
  + content + `^block-id` line inline, orphaning the closing fence.
  🔴 Severity HIGH — vault-safety, same shape as #81. Two compounding
  fixes:
  - **Boundary case** in `isInsideTableOrFencedCode`: a line that itself
    is a fence delimiter (`.trim().startsWith("```")`) now returns true
    — splicing through a delimiter always orphans the matching one.
    Symmetric to the existing `isSeparator(target) → return true` check
    in the table case (`patchHelpers.ts:202`).
  - **New `isBlockRangeStructurallyUnsafe` wrapper**: block branch of
    `applyPatch` now checks every line in `[startLine, endLine]` via the
    new exported helper, not just `startLine`. Defense-in-depth against
    future cache-resolution shapes where the resolved block spans a
    fence boundary in a different layout than the regex-fallback's
    output.
  - Both `applyPatch` implementations (`services/patchHelpers.ts`
    canonical + `tools/patchActiveFile.ts` duplicate) updated
    symmetrically.
  - **Test-fixture realism gap closed**: the existing 0.4.2 fenced-code
    test (`patchVaultFile.test.ts:460-486`) bypassed the bug by mocking
    the cache to return the in-fence content line directly, never
    exercising the regex-fallback path that production hits on cache
    miss. New test on folotp's #84 fixture byte-exact **without
    `setMockMetadata`** forces the regex fallback to run, surfacing the
    fence-opener-as-startLine shape that this patch fixes.

  Tests: 9 new cases across `patchHelpers.test.ts` (3 fence-delimiter-
  line boundary cases on `isInsideTableOrFencedCode` + 5 cases on the
  new `isBlockRangeStructurallyUnsafe` describe), 3 in
  `patchVaultFile.test.ts` (#84 byte-exact regex-fallback + append-op
  symmetric + paragraph-before-fence control as regression sentinel),
  1 mirror in `patchActiveFile.test.ts` (cache-only with mocked
  `startLine` at opening fence). Plugin suite: 656/656 green
  (delta +13 vs 0.4.2 baseline).

### Known limits (not regressions, not fixed in this patch)

Folotp's round-042 bonus sentinel results on `#83`'s boundary scanner
pinned two future-fix candidates that are documented per-line
`^`-anchored regex behavior on the **heading** side, not block-side
regressions:

- `## ` at column 1 inside a fenced code block fakes a section heading.
- `## ` at column 1 inside a multi-line `<!-- HTML comment -->` fakes a
  section heading.

Folotp's explicit framing: "future-fix pins for the boundary scanner
if/when fence-awareness or HTML-comment-awareness is added on the
heading side (parallel to the new block-side
`isInsideTableOrFencedCode` helper)". Not silent data destruction; not
blocking. Tracked as candidates for a future 0.4.x feature batch
post-store-accept.

## [0.4.2] — 2026-05-04

### Fixed

- **`patch_vault_file` and `patch_active_file` accepted level-2-or-deeper
  root-orphan headings silently** when `createTargetIfMissing: false`
  (#80, reported by @folotp during the 0.4.0-beta.3 round-3 retest after
  the chain mis-identification was corrected via `jacksteamdev/obsidian-mcp-tools#83`).
  The 0.3.9 (#16) `detectOrphanRootHeading` reject — enforced implicitly
  on the 0.3.x line via Local REST API's indexer — did not get ported
  into the in-process `applyPatch` on the 0.4.0 rewrite, so a `replace`
  call against a `## RootHeading` with no `# ParentH1` succeeded silently
  (file body modified, no error). Severity MEDIUM (no data loss; breaking
  vs. the 0.3.x behavior that callers rely on). Fix gates the heading
  branch with a new exported helper `hasParentH1(lines, headingLine)` and
  returns `isError: true` with the legacy chain's message wording
  (`"Heading X is a level-N heading at the root of the file with no
  level-1 (#) parent. ..."`). Bypass via `createTargetIfMissing: true`
  preserved.

- **`patch_vault_file` and `patch_active_file` silently destroyed the
  surrounding markdown table or fenced code block** when a `block` target
  resolved to a line inside a table cell or code fence (#81, surfaced in
  the same retest). The 0.3.x legacy chain rejected this with HTTP 400
  `invalid-target` via `markdown-patch`'s indexer; the in-process port
  had no equivalent gate, so a `replace` against `^cell-id` inside a
  `| ... |` row would splice out the entire surrounding table with no
  error. 🔴 Severity HIGH — vault-safety. Fix introduces a new exported
  helper `isInsideTableOrFencedCode(lines, lineIdx)` that detects both
  fenced code (counted from open ` ``` ` markers) and markdown tables
  (target row plus a `|---|...|` separator above or below, separated
  only by other table rows), and gates the block branch before the
  splice. Symmetric across `append` / `prepend` / `replace` — gate runs
  before op dispatch.

  Both fixes covered by 33 new tests across `patchHelpers.test.ts` (21
  unit cases on the two helpers including separator-self, alignment-colon
  separators, false-positive guards on stray pipes / fenced-code-already-closed)
  and the two end-to-end test files (8 `patchVaultFile` cases + 4
  `patchActiveFile` mirrors), reproducing folotp's R1 and R2 fixtures
  byte-exact and asserting file-content preservation on reject. Both
  `applyPatch` implementations (`services/patchHelpers.ts` canonical +
  `tools/patchActiveFile.ts` duplicate) carry the gates; consolidation
  of the two call sites remains a separate refactor.

### Documentation

- **CLAUDE.md adds a "Soak preflight: chain identification" section**
  documenting the three discriminators folotp surfaced on
  `jacksteamdev/obsidian-mcp-tools#83` for distinguishing the legacy
  0.3.x stdio chain from the 0.4.x in-process HTTP-embedded chain:
  process inventory (`ps aux | grep -E 'mcp-server|mcp-remote'`),
  `get_server_info` shape (`apiExtensions[]` present → legacy, absent
  → HTTP-embedded), and tool namespace prefix
  (`mcp__obsidian-mcp-tools__*` legacy vs. `mcp__mcp-tools-istefox__*`
  HTTP-embedded). First-line check for any future soak round so chain-
  mismatch is caught at the report shape, not three rounds in.

## [0.4.1] — 2026-05-04

### Fixed

- **`patch_*_file` heading `replace` consumed the leading blank-line
  separator between the patched section heading and the new body**
  (#76, reported by @folotp during the 0.4.0-beta.3 round-3 soak).
  The post-beta.1 batch had added the trailing-separator re-emission
  (between the body and the next sibling heading) but missed the
  symmetric leading separator between the heading line and the body.
  Result: `## A\n<replacement>\n\n## B` instead of the expected
  `## A\n\n<replacement>\n\n## B`. Cosmetic only — Linter normalises
  on UI save — but for MCP-only edit sequences without an
  intermediate UI save, sections collide visually in raw view and
  downstream tools that parse by heading boundaries see a different
  shape than what Linter would produce. Fix re-emits the leading
  blank symmetric to the trailing one when the body does not already
  start with one. Idempotent: caller-supplied leading newlines are
  respected (no double-emission).

  Pinned by 6 new cases across `patchVaultFile.test.ts` and
  `patchActiveFile.test.ts` (heading replace with input leading
  blank, without input leading blank — Linter-correct normalisation,
  caller-supplied leading newline — no double-emit, plus parallel
  cases on `patchActiveFile`). Both `applyPatch` implementations
  (`services/patchHelpers.ts` and `tools/patchActiveFile.ts`) carry
  the fix; consolidation of the two call sites remains a separate
  refactor.

## [0.4.0] — 2026-05-04

The HTTP-embedded pivot. The plugin now hosts the MCP server in-process inside Obsidian and exposes Streamable HTTP on `127.0.0.1:27200`. **No native binary shipped from this repository** — closes the supply-chain attack surface that prompted upstream's official unmaintained declaration on 2026-04-24.

End-to-end smoke validated in vault TEST + Claude Desktop: 20/20 tools registered, native semantic search (MiniLM-L6-v2) returns cosine matches in the low-ms range, `npx mcp-remote` bridge connects Claude Desktop to the in-process server.

This entry consolidates the four alpha pre-releases and the beta. The full per-tag detail (with the running iteration of test counts and known-limitation deltas) is preserved on the GitHub Releases page; the alpha and beta tags themselves are kept in the repository.

### Added — HTTP transport (Phase 1)

- **Streamable HTTP transport** (MCP spec 2025-06-18) on `127.0.0.1:27200` (fallback 27201-27205). Bind is loopback only; no external network exposure.
- **Middleware chain**: method/path allow-list (POST/GET on `/mcp` and `/mcp/*`), Origin validation against loopback regex (anti-DNS-rebinding per spec), Bearer token auth with `crypto.timingSafeEqual` (UTF-8 byte-length safe).
- **Bearer token** generated at first load, persisted in `data.json` at `mcpTransport.bearerToken`. Rotatable from Settings → MCP Connector → Access Control.
- **`ToolRegistry` ported in-process** from `packages/mcp-server` to the plugin, with the same ArkType-based registration and error formatting.
- **Plugin lifecycle integration**: `onload` starts the HTTP server and MCP service; `onunload` tears down cleanly. Start failure surfaces as an Obsidian Notice and logs via the shared logger; the rest of the plugin loads anyway.

### Added — Tool surface (Phase 2)

- **All 19 0.3.x tools migrated** to the in-process server (vault read/write/patch/delete/list, search variants, template execution, web fetch, command list/execute). Plus `get_server_info` for health checks. **20 tools total.**
- **Per-request transport**: `StreamableHTTPServerTransport` is built fresh per HTTP request (stateless mode forbids reuse across requests; the MCP SDK enforces this in `webStandardStreamableHttp.js`). The `ToolRegistry` stays a singleton so per-request cost is on the order of milliseconds.

### Added — Native semantic search (Phase 3)

- **`search_vault_smart` no longer requires Smart Connections.** A new native provider runs entirely on-device via `@xenova/transformers` 2.17.2 + `Xenova/all-MiniLM-L6-v2` (384-dim embeddings, ~25 MB). Cosine flat scan with vectorized typed-array math. Folder include/exclude filters apply before scoring.
- **Provider tri-state setting**: `auto` (default — Smart Connections if installed, otherwise native), `native` (always Transformers.js), `smart-connections` (always SC; errors actionably if absent).
- **Live indexer** (default): subscribes to `vault.on('modify'|'create'|'delete')`, debounces per-file edits (2s), re-chunks, reuses vectors for unchanged chunks (chunk-delta), drops records on file delete.
- **Low-power indexer** (opt-in): 5-minute interval scan against `getMarkdownFiles().mtime`, single batched `store.flush()` per cycle.
- **Embedding store** at `<pluginDir>/embeddings.bin` (sequential Float32) + `embeddings.index.json`. Format version 1; mismatch triggers a clean re-index with a warning.
- **Lazy start**: the indexer is constructed at plugin onload but not auto-started — it kicks in on the first `search_vault_smart` call so plugin boot stays fast and the ~25 MB MiniLM download only happens for users who actually use semantic search.
- **Settings UI** (`SemanticSettingsSection.svelte`): tri-state radio + indexing-mode radio + unload-when-idle toggle + indexed-chunk count + Rebuild button.
- **Model download progress** (`ModelDownloadProgress.svelte`): progress card during the first-run download (subscribes to a `ModelDownloader` state machine — idle → downloading → ready / error with retry).
- **Embedder optimizations**: LRU query cache (size 32), unload-when-idle timer (60s default), shared in-flight `Promise<PipelineFn>` dedupes concurrent first-call.
- **Chunker**: heading-section (H1/H2) split with 512/64-token sliding window fallback for over-long sections; frontmatter concatenated to the first chunk; sections under 20 tokens skipped; SHA-256 content hashing (16 hex chars) for chunk-delta detection.
- **Electron-WASM compatibility**: `bun.config.ts` redirects `onnxruntime-node` resolves to a shim that re-exports `onnxruntime-web` (the WASM backend Electron renderer inherits as `process?.release?.name === 'node'`); `embedder.ts` configures `onnxruntime-web` env on first call (`wasmPaths` pointed at jsdelivr CDN for `onnxruntime-web@1.14.0` to work around Bun CJS losing `import.meta.url` for `.wasm` siblings; `numThreads = 1` because the renderer lacks COOP/COEP for SharedArrayBuffer; `allowLocalModels = false`; `useBrowserCache = true`).

### Added — Migration UX + client config (Phase 4)

- **First-load migration modal** (Svelte) shown at `app.workspace.onLayoutReady` when the detector finds at least one of: legacy `installLocation` / `platformOverride` keys in `data.json`, an orphan `mcp-server` binary at the previous install location (`INSTALL_PATH[platform]`), or a Claude Desktop config entry pointing at the binary (under either the new `mcp-tools-istefox` key or the legacy upstream `obsidian-mcp-tools` key). Three opt-in steps: rewrite Claude Desktop config (with `.backup`), delete the legacy binary, prune legacy keys. Each step independent; failure in one does not skip the others. `migration.skippedAt` persisted on dismiss / completion so the modal does not re-open on every plugin load.
- **`updateClaudeDesktopConfig`** rewrites the entry to the 0.4.0 shape (`{ command: "npx", args: ["-y", "mcp-remote", ..., "--header", "Authorization: Bearer …"] }`), backs up to `<configPath>.backup`, removes the legacy `obsidian-mcp-tools` key, refuses to overwrite malformed JSON.
- **Three "Copy config" buttons** under "Quick setup for clients": Claude Desktop (`npx mcp-remote` bridge), Claude Code (`{ type: "http", … }`), and a generic streamable-http payload for Cursor / Cline / Continue / Windsurf / VS Code.
- **Auto-wiring**: the first time the Settings tab is opened after the HTTP server starts on a new port, all three config snippets are regenerated with the live port.

### Added — Permission system (Phase 5)

- **Per-command allowlist** for `execute_obsidian_command`. The first call to any command ID shows an in-Obsidian modal listing the command label; the user confirms or denies. Confirmed IDs are persisted in `data.json` (`allowedCommands[]`); future calls skip the modal. The Settings tab shows the confirmed list with individual revoke buttons. Command IDs are trimmed before the permission decision.

### Changed

- **Plugin renamed**: `obsidian-mcp-tools` → `mcp-tools-istefox` (id), "MCP Connector" (display name). The upstream `jacksteamdev/obsidian-mcp-tools` id is reserved for the upstream project.
- **Package renamed**: `@obsidian-mcp-tools/mcp-server` is gone; the in-process bundle replaces it.
- **`minAppVersion` raised to `1.7.2`** (first Obsidian release with the `adapter.rmdir(path, recursive)` API used by directory tools added in 0.4.5).

### Removed

- **`mcp-server` package** — the external binary is gone. All tool handlers live in `packages/obsidian-plugin`.
- **`install.sh` / `install.ps1`** — no binary to install.
- **`mcp-server` npm publish step** from CI.

## [0.3.12] — 2026-04-28

### Changed

- Final 0.3.x maintenance release. Upstream declared the project officially unmaintained on 2026-04-24. The 0.3.x line is archived at `archive/main-0.3.12`. New development continues on the 0.4.x in-process branch.

## [0.3.0]–[0.3.11]

See the [archive branch](https://github.com/istefox/obsidian-mcp-connector/tree/archive/main-0.3.12) for the full 0.3.x history.

## [0.1.1]–[0.2.27]

Upstream changelog: [jacksteamdev/obsidian-mcp-tools](https://github.com/jacksteamdev/obsidian-mcp-tools/blob/main/CHANGELOG.md).

[Unreleased]: https://github.com/istefox/obsidian-mcp-connector/compare/0.12.0...HEAD
[0.12.0]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.12.0
[0.11.2]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.11.2
[0.11.1]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.11.1
[0.11.0]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.11.0
[0.10.0]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.10.0
[0.9.0]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.9.0
[0.8.2]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.8.2
[0.8.1]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.8.1
[0.8.0]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.8.0
[0.7.0]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.7.0
[0.6.0]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.6.0
[0.5.0]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.5.0
[0.4.10]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.4.10
[0.4.9]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.4.9
[0.4.8]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.4.8
[0.4.7]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.4.7
[0.4.6]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.4.6
[0.4.5]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.4.5
[0.4.4]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.4.4
[0.4.3]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.4.3
[0.4.2]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.4.2
[0.4.1]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.4.1
[0.4.0]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.4.0
[0.3.12]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.3.12
[0.3.11]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.3.11
[0.3.10]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.3.10
[0.3.9]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.3.9
[0.3.8]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.3.8
[0.3.7]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.3.7
[0.3.6]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.3.6
[0.3.5]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.3.5
[0.3.4]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.3.4
[0.3.3]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.3.3
[0.3.2]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.3.2
[0.3.1]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.3.1
[0.3.0]: https://github.com/istefox/obsidian-mcp-connector/releases/tag/0.3.0
