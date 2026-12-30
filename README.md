# pi-tuck

Compaction for [Pi](https://pi.dev) that calls no model. When the context fills, Pi's own compaction asks a model to write a summary. On a local model that takes minutes, and it can fail. pi-tuck builds the summary from the saved session in a fraction of a second. After the cut, the agent can look up anything the cut removed.

```sh
pi install npm:pi-tuck
```

## Results

Each result names the pi-tuck version it measured. Plans and full results are in [benchmark/](benchmark/README.md).

### Cuts in a fraction of a second

The median cut took 0.081 s. Pi's compaction took 235 s with a local model writing the summary, and 53 s with GPT-6.1 Terra (pi-tuck 1.0.1, 128k window). Every version since still cuts without a model call. [Results](benchmark/RESULTS-MAIN.md)

### Tasks solved in a 32k window

On 300 SWE-bench Pro tasks with hosted Nemotron, pi-tuck 1.2.0 solved 207 and Pi 1.4.0 with its own compaction solved 191. Both used a 32,768-token window. Replies hit the length limit on 6 tasks with pi-tuck and 97 with Pi. We don't know how the scores would change with more reply room. [Results](benchmark/RESULTS-PRO-NIM.md)

The earlier 150-task study missed its acceptance target. Its session logs are unavailable, so we cannot recheck reply limits. [Results](benchmark/RESULTS-32K-ACCEPT.md)

### Built for long sessions

Three agents worked for 72 hours on one local model with a 272k window (later 230k): 4,877 requests and 23 cuts. Every agent kept working after every cut. [Case study](docs/case-study-long-run.md)

### Long-session studies

- In our 97-task long-session study, synthetic timestamps shortened native Pi's reply limits. We cannot tell how much this affected cost or tasks solved. [Study and limitations](benchmark/RESULTS-AGED-STUDIO-2.md).

## Use

Needs Pi 1.2.0 or later and Node.js 22.19.0 or later, on macOS, Linux or Windows. Start a new Pi process after you install or update. No settings are needed: pi-tuck reads the window and limits from Pi's model configuration.

- Pi's automatic compaction and `/compact` use pi-tuck.
- `/tuck` shows the loaded version, past cuts and where the next cut will happen.
- After a cut, the agent gets a `tuck_recall` tool. It finds and reads the original text and tool output, for example `{ "query": "retry token refresh" }`. In [forked sessions](docs/reference.md), use the `entryId` shown in a new summary or search for the original and verify its `entryId`. Message numbers can change.
- pi-tuck replaces Pi's footer with a bar that fills toward the next cut. Set `"footer": false` in `pi-tuck.json` to keep Pi's footer.
- Beside the bar, the number after `of` is the automatic trim point. By default, pi-tuck subtracts Pi's reply reserve (`compaction.reserveTokens`, normally 16,384 tokens) from the context window, then leaves 2% of the remainder as a margin. The trim point can move during a session, for example after a reply hits its length limit.
- The footer's cost indication is off by default; set `"showCost": true` in `pi-tuck.json` to turn it on.
- A bash command that is still running after 15 minutes moves to the background, so one slow command cannot hold the session. The agent gets the output so far and a log path, and a message when the job ends. Set `"softJobs": false` in `pi-tuck.json` to keep Pi's own bash. macOS and Linux only; Windows keeps Pi's own bash.
- When Pi's `models.json` disagrees with what your server reports (context window, thinking levels), pi-tuck asks once whether to update it. Set `"modelCheck": false` in `pi-tuck.json` to never be asked.
- With a local Ollama 0.40.20 or newer and a fixed context size, pi-tuck reads the context limit the server reports and plans against it when it is smaller than `contextWindow` in `models.json`; the size of each request is still estimated. If Ollama confirms the model but reports a zero context limit or omits it, pi-tuck warns once and explains how to set the limit.
- `/tuck-incident next` records the next cut for a bug report.

To pin a release, add its version: `pi install npm:pi-tuck@<version>` (see [Releases](https://github.com/galyavin/pi-tuck/releases)). To uninstall, run `pi remove npm:pi-tuck`. To turn it off without uninstalling, set `"compaction": { "enabled": false }` in Pi's settings.

## How it works

- A cut replaces older turns in the model's context with a summary. The full session stays saved.
- The summary keeps the current prompt, the first prompt, recent turns, the newest output of commands a prompt told the agent to run, and pointers to files and tool actions. At windows of 128,000 tokens and above it also carries the person's earlier messages and the closing text of each earlier turn, shortened to one shared length, each with a reference for lookup.
- Files the agent wrote or edited since the last prompt, and files it read more than once, ride whole after the summary while they fit, if the file on disk still matches.
- Each summary starts with the previous summary's dialogue unchanged, so a provider's prompt cache can serve that part again.
- When a reply spends its whole output on thinking, pi-tuck makes room and asks the model to act.
- When a reply comes back empty, with no tool call and no text, pi-tuck asks the model once more, so the agent keeps working instead of stopping mid-task.
- On a llama.cpp server that usually serves the prompt from its cache, a large request (at least half the size at which pi-tuck would trim anyway) that finds the cache cold is stopped and resent after a trim, so the server processes the summary instead of the whole context.

Settings, recall options, the footer, small windows and use from code: [reference](docs/reference.md).

## Limits

- Results so far come from SWE-bench-style tasks and one long research run, on Qwen3.8 Flash Next (local, 128k window), DeepSeek V4.1 Flash (32k window), hosted Nemotron (16k room) and a local model (272k and 230k windows). Other models and windows are not measured yet.
- pi-tuck uses the context window set in Pi's model configuration, and, for Ollama 0.40.20 or newer with a fixed context size, the smaller window the server reports. For other servers whose real limit is smaller, set it in the model configuration.
- Use pi-tuck on its own, without another extension that shortens or folds the conversation. Using both together is not currently supported: pi-tuck plans from the saved conversation and can trim earlier than needed.

## Development

```sh
npm ci && npm run build && npm run check && npm test
```

See [Contributing](CONTRIBUTING.md) and the [changelog](CHANGELOG.md).

## Author

Rustem Galyavin · [galyavin.com](https://galyavin.com)

## Credits and license

MIT. pi-tuck grew out of [pi-vcc](https://github.com/sting8k/pi-vcc) and includes code from [pi-blackhole](https://github.com/k0valik/pi-blackhole) and [Pi](https://github.com/earendil-works/pi). See [NOTICE](NOTICE).
