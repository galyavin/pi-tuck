# pi-tuck reference

## Install

Use Pi 1.2.0 or later and Node.js 22.19.0 or later on macOS, Linux, or Windows.

```sh
pi install npm:pi-tuck
```

Start a new Pi process after installing or updating. pi-tuck handles automatic compaction and `/compact` by default. Run `/tuck` to see the loaded version, cut history, and active cut policy.

To pin a published release, use a versioned source such as `pi install npm:pi-tuck@1.16.4` or `pi install git:github.com/galyavin/pi-tuck@v1.16.4`. To uninstall, run `pi remove` with the source you installed.

## Compaction and recall

A cut replaces older turns in the model's context with a summary while keeping the original entries in the session. The summary prioritizes the current prompt, recent turns, excerpts from earlier prompts, and pointers to files and tool actions. It carries the output of a command a prompt told the agent to run, the newest four and at most 8,000 characters in all, since an agent driven by messages gets its tasks that way. When a prompt gives the command after "Run:" (such as "Run: telex read NAME"), every later run of that command counts too: the newest output always rides, clipped with a `tuck_recall` locator if it is too large, and older ones follow within one allowance (at most 16,000 characters or a quarter of the summary room) that the user's messages also count against. When the tool round just before the kept turns is too large to keep with them, the summary carries it, clipped where needed, with a `tuck_recall` locator for each clipped part. If that round fits in neither the summary nor the retained messages, an original session that has already trimmed can use the remaining space for one complete read from the messages still in view, provided the file still contains exactly that text. This happens after choosing the retained messages. It can also carry recent reads and searches when the session records no action that could have changed their files. The recorded text is historical evidence about the session. Re-read a file before editing it.

Files the agent wrote or edited since the last user prompt are carried whole after the summary while they fit, newest first, with the text the disk holds now, unless the native tail already shows the whole file. Files the agent has read more than once follow, most-read first, as far as a share of the summary allows. A read file is carried only when its last read covered the whole file and the file on disk still holds exactly that text; the agent can edit from a carried copy without re-reading it. When a session's cuts keep dropping files the agent then reads again unchanged, pi-tuck moves its trim point later, to native Pi's (the larger of the room and `keepRecentTokens`), while keeping room for the next reply. Cuts still trim to the usual size.

Once a session has trimmed and grown for a few requests, pi-tuck can move its trim point earlier, to the line that balances the cost of a trim (the summary, the re-reads that follow, and the extra requests a trim causes before the work is back where it was) against the cost of carrying a larger context on every request. At large windows this means more, smaller trims and smaller requests; it never trims later than the default line, and a lean trim must free at least a quarter of the conversation it replaces. From the second trim on, a lean trim also waits until 40 replies have passed since the previous one. Each summary begins with the previous summary's dialogue, unchanged, and adds what was trimmed since, so consecutive summaries share a prefix a provider's prompt cache can serve. `/tuck` names the line in use: the default, the lean line, or native Pi's line.

Cold-cache trims apply to Chat Completions servers that report prompt progress the way llama.cpp's server does. Such a server streams how much of a request's prompt it is serving from its cache before any reply token. When the branch's recent requests have mostly come from the cache (80% or more) and a request starts cold anyway, the cache is already lost, so pi-tuck stops that request, trims, and sends the trimmed request instead. It does so only when the request is at least half the size at which pi-tuck would trim anyway, when the cold part is larger than what the trim keeps plus the re-reads trims cause on this branch, and only once until a request is served warm again. A smaller cold request is sent unchanged: rebuilding it is quick, and a trim would cost more context than it saves. Other servers, and servers that send no progress report within 15 seconds, get the request unchanged. A record that the model's server reports progress is saved on the branch, so the first request after a restart is checked too. Cold-cache trims are off when `cutAt` or a host `requestReserve` is set. `/tuck` shows the measured cache share and whether the last trim was a cold-cache trim.

When pi-tuck is active, `tuck_recall` becomes available after a cut on the current branch. Use a keyword query to locate a passage.

```json
{ "query": "retry token refresh" }
```

Read the original by the hit's `entryId`. In the original session, you can also use `{"index": 212}` to follow a `#212` reference in the summary. Pass a search result's `next` value as `continuation` to get the next page. Page long sources with `offset` and `limit` in UTF-16 characters. Use `outputPath` with an `entryId` or `index` to export eligible text through Pi's `write` tool. Recall excludes hidden reasoning and system records.

A fork can renumber messages. When pi-tuck recognizes a copy with inherited history, it blocks all numbered reads and exports, even if a number still points to the right message.

- **New summaries** use the original `entryId` for direct recall in a recognized copy. Use that ID with `tuck_recall`. The `#` labels still identify positions in the summary's source session.
- **Inherited summaries** can still show numbered examples. Ignore those examples. Search with `query`, check the matching sources, then use the verified `entryId` to read or export. If several hits look alike, check their contents before writing a file.

Entry IDs can take more space than numbers. In a tight window that can leave less room for other text. Rebuilding the dialogue from the copied branch can also change which text carries over.

New empty forks and empty restarts with a parent keep numbered lookups. Older empty restarts with a parent may lack the record that distinguishes them from copies, so pi-tuck may refuse their numbers too. Older in-memory copies without a record of their origin cannot be detected. Their numbers can still point to the wrong text. Use entry IDs there too.

| Command | Purpose |
|---|---|
| `/compact` | Request a cut. pi-tuck builds the summary from the session and ignores any appended instructions. |
| `/tuck` | Inspect the loaded version, saved trims, and trim point. |
| `/tuck-incident on\|next\|off\|status` | Control diagnostic recording. The default directory is `~/.local/state/pi-tuck-incidents`. |

Pi-tuck needs a supported Pi version and a nonvirtual model with a valid context window. Setting `"compaction": { "enabled": false }` in Pi's settings disables automatic compaction and makes pi-tuck stand down, including for `/compact` and recall. `/tuck` reports why a loaded compactor is standing down. Capacity notices go to stderr in headless runs.

## Footer

In Pi's terminal UI, pi-tuck replaces Pi's footer. Under the folder and git branch, the bar fills toward pi-tuck's trim point, the number `/tuck` reports: a full bar means pi-tuck trims. Next to it are the context size and the trim point, the trim count once pi-tuck has trimmed, the cost when `showCost` is on and it is above $0, and the model with its thinking level. Other extensions' statuses stay below. The bar turns yellow at 85% of the trim point. A narrow terminal shows only the bar and the two sizes. Right after a trim, before the next reply, the size is the trim's own estimate, shown with `~`. When pi-tuck is not trimming for the model, the line shows the context against the window. `/tuck` shows the trim history.

```text
~/repo (main)
context ████████░░ 19k of 24k · 2 trims                             main · xhigh
```

When pi-tuck stops a request or a reply ends at its length limit, the notice suggests `/tuck-incident next` to record the next trim for a bug report.

## Model config check

Once per Pi start, in the background, pi-tuck reads the server's own model list (`{baseUrl}/models`, with Pi's auth for that provider) for the session's model, when that model's provider is defined in Pi's `models.json`. It compares the context window (`max_model_len`, `context_length`, `context_window` or `n_ctx`; never the training length `n_ctx_train`) and the thinking levels (`reasoning.efforts`, matched only by identical names) with `models.json`. In the terminal UI each difference is a yes/no question; yes backs up `models.json` next to it with the date in the name and changes only those fields (restart Pi to use them), and no is remembered in `pi-tuck.json` until the server reports a different value. Set `"modelCheck": false` in `pi-tuck.json` to never be asked; the findings still go to the session and to `/tuck`, and `models.json` is never changed. A `models.json` with comments is not rewritten; pi-tuck shows the exact edit instead. Without a UI, nothing is printed: the findings go to the session and to `/tuck`. Tested with a server whose `/v1/models` entry reports `max_model_len` and `reasoning.efforts`; other servers, including llama.cpp's, are not verified yet.

## Ollama context window

Ollama cuts a request longer than the context it runs a model with from the start and still answers normally, so a `contextWindow` in `models.json` above that size makes the model lose earlier messages without an error. For local Ollama 0.40.20+ with a fixed context size (`OLLAMA_CONTEXT_LENGTH` or `num_ctx`), pi-tuck plans against the smaller of Pi's window and the server's verified limit. If Ollama reports zero or omits the limit from a valid model description, pi-tuck uses Pi's configured window. Prompt size is still estimated.

For a model whose provider is defined in `models.json` with the `openai-completions` API, pi-tuck asks the server whether it is Ollama and, if so, the limit it reports for that model (`/api/show`). It waits at most 2 seconds. While the limit is verified or unknown, it asks again at the start of each prompt, so a fixed size set later is found without a restart. With a verified limit smaller than `models.json`, planning uses it and the reply limit is sent as `max_tokens`, the field Ollama enforces; the size of a request is estimated, not counted by the server's tokenizer. Requests to other servers are unchanged.

The footer shows only the context gauge for this check. If Ollama does not report the model's context limit, pi-tuck warns once while that condition lasts. Set a [fixed context size](https://docs.ollama.com/context-length) with `OLLAMA_CONTEXT_LENGTH` or `num_ctx` and match `contextWindow` in `models.json` to it. Use `/tuck` to see which limit Pi uses. If a recheck fails, pi-tuck keeps the last verified limit and shows its status in `/tuck`. If the initial check cannot identify the server, pi-tuck stays silent and uses `models.json`.

## Settings

Optional settings go in `pi-tuck.json` in Pi's agent directory (`~/.pi/agent` by default, or `PI_CODING_AGENT_DIR`). Restart Pi to apply changes. The input room starts at the model's context window minus Pi's `compaction.reserveTokens`. Invalid JSON uses defaults. An invalid field uses its own default, with a notice when compaction is active.

- **`cutAt`** is a fraction above 0 and at most 1. By default pi-tuck cuts at the room, less a 2% margin. An explicit value fixes a fraction of the room, subject to the same margin even at `1`.
- **`cacheSensitiveModels`** lists exact `provider/model` identifiers. For these models, the cut point is the full room, taking precedence over `cutAt`. This delays early cuts that would discard a reusable prompt prefix. It also turns off the lean line for these models. The lean line is also off, with no setting, for a model whose `models.json` input and cache-read prices are both 0 (a free or local model), where a carried token costs nothing.
- **`footer`** set to `false` keeps Pi's own footer.
- **`showCost`** set to `true` shows the cost in the footer. It is hidden by default.
- **`modelCheck`** set to `false` turns off the model config check's questions (above); `models.json` stays as it is.
- **`softJobs`** set to `false` keeps Pi's own bash tool. By default, a bash command without a timeout that is still running after 900 seconds (`PI_SOFTJOB_DEADLINE_S`) moves to the background, in the terminal UI and RPC mode, on macOS and Linux (Windows keeps Pi's own bash).
- **`llamaContinuation`** opts one reasoning model into a single extra request after a thinking-only response exhausts the full configured output allowance. In Pi's `models.json`, configure that model on a llama.cpp provider using the `openai-completions` API. Verify that the runtime and template support `continue_final_message: "reasoning_content"` and report reused prompt tokens through `prompt_progress`. Pi-tuck requires the first cache report to match the prefix within 15 seconds. The positive integer `extraTokens` caps the additional allowance within the remaining context. The positive integer `deadlineMs` covers both requests.

```json
{
  "cacheSensitiveModels": ["my-provider/my-model"],
  "llamaContinuation": {
    "model": "my-provider/my-model",
    "extraTokens": 4096,
    "deadlineMs": 5400000
  }
}
```

## Output exhaustion and small windows

- Pi-tuck preserves thinking-only stops in session history. At the model's full output allowance, it reports exhaustion if the reply remains unfinished. Below that allowance, it retries once, re-armed as Pi's overflow recovery is. After any length stop on the branch, pi-tuck trims so the next reply gets twice that stop's output (at most `maxTokens` and half the window). When such a stop is not retried, pi-tuck queues a custom follow-up asking the model to act: "pi-tuck automatic recovery for this reply only. The last reply exhausted its budget on thinking. Keep the current task and limits. Answer briefly or take the next permitted action." The recovery is recorded as a custom message, distinct from an operator turn, and older recovery prompts are replaced by a short historical notice in later request context. The stopped reply stays saved but leaves that request's context. On a Chat Completions model, that request alone goes out at the lowest thinking effort the server lists (pi-tuck reads the list at session start) and with at most 20,480 output tokens; a stop at that cap counts as a full-cap stop. At most two such turns go out in a row until a reply finishes, and only when the request fits and no message is already queued; if the second also stops, the notice below stands. A stop at the full `maxTokens` while still thinking names the setting and `models.json`; a lower thinking level usually helps more than a bigger cap. On a Chat Completions reasoning model, every other request asks for at most twice the largest reply this model has written on the branch (finished or length-stopped), at least 32,768 tokens and never more than `maxTokens` or what Pi sends, so a large `maxTokens` needs no hand-set lower value; a thinking-only stop at that cap takes the act-now path above, and its output raises the next cap. The continuation model (`llamaContinuation`) keeps its configured cap. When Pi sends a thinking level only inside the chat template arguments and the server lists thinking levels, pi-tuck also sends it at the top level, so no per-level sampling setting is needed.
- A reply with nothing to act on (no tool call and no answer text, for example a tool call written only inside thinking) would end the run as if it were the answer. Pi-tuck leaves it out of the context and sends the same request once more, with no added words and no change of thinking level; the reply stays saved. One such resample per streak: a second reply with nothing to act on, or one after an act-now turn, ends the run as Pi would. Length, aborted and error stops never take this path, and queued messages go first.
- Pi-tuck uses the context window declared in Pi's model configuration. A length stop alone does not establish a smaller window. If the server has a smaller effective limit, set that limit in Pi's model configuration.
- Pi's compaction reserve sets the cut target. For larger requests, pi-tuck estimates reply needs from observed output on the current branch for the active model, bounded by the reserve and model output limit. A cut above the room aims to leave 3,584 reply tokens within those bounds; where no cut can, the request goes out as before. If cuts cannot leave enough room for the protected prompt and a reply, try a shorter prompt, fewer tools, or a larger window. Pi-tuck's checks use estimates. Pi handles recognized provider overflows, and silent truncation can go undetected.

When using OpenRouter, you can pin an upstream in Pi's `models.json` if upstreams count context differently.

```json
{ "providers": { "openrouter": { "compat": { "openRouterRouting": { "only": ["your-upstream"], "allow_fallbacks": false } } } } }
```

See [Small windows](small-windows.md) for the current budgeting policy and the [proposed Pi request contract](pi-request-boundary.md) for the limits on final request admission and retry coordination.

## Use from code

Hosts that embed Pi through its SDK can import the compactor directly.

```ts
import { installCompaction } from "pi-tuck";

const handle = await installCompaction(pi);
```

Use `hostMessages` for context the host injects, `requestReserve` for a host reply budget, and `recallPolicy` to restrict recall. Set `responseExact: true` in the reserve result to use the declared value. By default a host reserve is at least the model's configured output limit. Call `await handle.close()` before disposing the session to stop the incident recorder. [SDK options](../src/compaction.ts)

## Development

From the repository root, install the locked dependencies and run the checks.

```sh
npm ci
npm run build
npm run check
npm test
```

The build emits the SDK in `dist/` and refreshes the tracked `src/build-id.ts`. Include the refreshed ID when committing changes to `index.ts` or `src/`. To run one file, use `npm test -- test/llama-continuation.test.ts`. To load this checkout for one Pi invocation, run `pi --no-extensions -e ./index.ts` from the repository root.

- The extension entry point reads settings and registers the optional provider adapter. [Entry point](../index.ts) · [Continuation adapter](../src/llama-continuation.ts)
- Session hooks plan cuts for Pi to commit. [Compaction hooks](../src/compaction.ts) · [Reply budgeting and Pi's clamp](../src/request-capacity.ts)
- The summary compiler renders the cut. Recall reads eligible source entries from the branch. [Summary compiler](../src/tuck.ts) · [Recall](../src/recall.ts)

See [Contributing](../CONTRIBUTING.md) for stress tests and [the changelog](../CHANGELOG.md) for release changes.
