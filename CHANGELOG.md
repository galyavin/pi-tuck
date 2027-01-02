# Changelog

All notable changes to pi-tuck. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [1.21.2]

### Fixed

- Settings questions are now safe against a file that moves while a question is open: the file's addressing is snapshotted at question time and writes refuse if it changed. Declines are recorded per server, so a "no" on one server no longer silences another, and thinking-level records are keyed by server reference and base address.

- Legacy semantic-search cleanup now resolves the agent folder through Pi's `getAgentDir()`, so `PI_CODING_AGENT_DIR` is honoured instead of always cleaning `~/.pi/agent`. It still never creates the agent folder. Two tests cover the custom-folder behaviour.

## [1.21.1]

### Fixed

- Cold-cache trims now install only on the cut request's own successful answer, and a cold cut's decision inputs are written to the session log; the receipt records the cold decision's inputs. Of the 19 audited failure cases, 17 are automated tests: 10 fail on 1.21.0 and all 17 pass on this build. The other 2 (shell-job ownership across sessions) are not automated; that behaviour is covered by a separate test and a live smoke.
- Shell jobs now belong to the session that started them: a job still running when its session ends is killed, and its completion notice goes only to the session that started it.

### Tested

- The full request (messages, tool list, notices) built from one session with a forced trim is the same on 1.21.0 and this build, apart from one internal id.
- The cold-cut test file holds 100 tests, all passing on this build.
- The full test suite passes: 1,663 tests, with three load-sensitive timeouts that pass single-worker.

### Not yet covered

- A cold trim is confirmed on one rig request only, not yet seen in real use.

## [1.21.0]

### Added

- The summary now carries the agent's newest report across one trim: whole when it fits the room for reports, otherwise named so the agent can read it back. The room is limited, and older reports give way to newer ones.

### Fixed

- Every carried report now shows the tool answer on one line after the command (whole up to 400 characters, then head and tail), so a refused send no longer reads as a report that was sent.

### Tested

- Trims at the window line, on the recorded long sessions.
- Cold-cache trims checked on recorded trims, not by the memory test.

## [1.20.1]

### Fixed

- Fewer early trims. After a reply stopped at its length limit, pi-tuck reserved more room for the next reply and so trimmed earlier, even when the window was not the cause. It now does this only when the reply really ran out of room in the window (its output reached at least 90% of the room that was left).

### Not yet covered

- A reply cut off by the window limit in the middle of visible text or a tool call still ends the run with a notice, as in Pi without pi-tuck. Thinking-only cut-offs are retried as before. A fix for the other kinds follows as its own patch.

## [1.20.0]

### Added

- Extensions can mark text on a tool result with `details.piTuckKeep`. After a trim, marked text is carried in the summary, whole while all of it fits a shared ceiling (12,000 estimated tokens at a 250,000-token window, scaled with the window, off below 128,000); beyond the ceiling, all marked texts are shortened to one shared length. Marked text that is not found word-for-word in the result is ignored, and credential-shaped matches are redacted.

### Changed

- At windows of 128,000 tokens and above, a summary now also carries the person's earlier messages and the closing text of each earlier turn, shortened to one shared length, each with a reference the agent can use to read the original. Below 128,000 the summary is unchanged.
- Paid models no longer trim early to save money: every model trims at the normal line (or native Pi's line when a session keeps re-reading dropped files). Long sessions on paid models can cost more. `cutAt` still trims earlier for lower cost.

## [1.19.15]

### Fixed

- Legacy cleanup no longer creates `~/.pi/agent` or its marker on a machine that never had one; the marker is written only into an agent folder that already exists (issue #5).
- Incident logs follow `XDG_STATE_HOME` when it is set; the default `~/.local/state` is unchanged.


## [1.19.14]

### Fixed

- Trims now keep to their planned size instead of running a little over.
- Content from known secret files and recognised credentials stays out of file and action summaries.
- Action entries carry more facts about what was done, with memory kept bounded on large histories.

## [1.19.13]

### Fixed

- A full or unwritable temporary folder no longer ends Pi: background-job logs now fail quietly, the command still runs and its output still reaches the agent, and the notices say the log is unavailable instead of naming a file that was not written.

## [1.19.12]

### Fixed

- Keyword lookup spends less time ranking large histories, reducing the chance of hitting the three-second search limit.

## [1.19.11]

### Fixed

- When stock Pi first trims history after choosing tools for a turn, pi-tuck now withholds lookup instructions until Pi can run the tool. Details omitted by that trim may remain unavailable until a later turn with lookup enabled.

## [1.19.10]

### Fixed

- Reopening a summary now preserves working file paths and contents that contain old tool names. Previously, updating the lookup instructions could also change the file copy shown to the agent.

## [1.19.9]

### Fixed

- Kept reads and searches now describe the output of the original tool call. The previous labels could claim a file was unchanged even when a later edit appeared in the same request.

## [1.19.8]

### Changed

- The `tuck_recall` description now explains that pi-tuck trims automatically as needed and that past trims do not show remaining context space.

## [1.19.7]

### Fixed

- After a direct read of a command named by the user, summaries can retain a correction from a later failed command on the same open task. The summary marks the failure. If the correction is too large, it shows the beginning and end, gives the exact range to recall, and lists the earlier task’s lookup index.

## [1.19.6]

### Fixed

- Summaries can retain delayed results of a command named by the user while the exchange is open. Direct amendments retain priority within the existing space limit. A later failed command can still contain a correction. Its output is marked as possibly mixed and the command as failed.

## [1.19.5]

### Fixed

- New automatic follow-ups after a thinking-only stop identify pi-tuck as their source. The request applies to one reply. Later context marks it as history. A user typing the same text keeps an ordinary user turn. Existing unmarked prompts in older sessions stay unchanged.
- Summaries describe a matching command without suggesting that the user requested every operation in it. The output and its original lookup stay available under the same limits.

## [1.19.4]

### Fixed

- A large tool result could keep a recent file read out of a summary even when neither the summary nor the retained messages included that result. After the first cut in an original session, pi-tuck can now use that space to preserve one complete read still in view if the file still contains exactly that text. It keeps the same recent messages and checks the size of the resulting request. Check the current file before editing it.

## [1.19.3]

### Fixed

- In recognized forks with inherited history, new summaries give entry IDs for direct recall. Inherited summaries can still show old numbers. Ignore numbered examples in these copies, search with `query` and verify the source before exporting by `entryId`. Numbered reads and exports remain blocked.
- New empty forks keep numbered lookups. Older empty copies may still lose them, and unrecognized copies can still have misleading numbers. Longer references can leave less space for other text in a tight window.

## [1.19.2]

### Fixed

- A fork can renumber messages and make a saved number point to the wrong text. When pi-tuck detects a copy that inherited messages, `tuck_recall` refuses all numbered reads and exports, even valid ones. New summaries still show numbers. Search with `query`, then read or export by `entryId`.
- Older empty restarts with a parent may also lose numbered lookups. Older in-memory copies without a record of their origin cannot be detected. Use entry IDs in those sessions too.

## [1.19.1]

### Changed

- The footer no longer shows a server-window label. If Ollama does not report the context limit, one warning explains how to set it. Use `/tuck` to check the server window.

## [1.19.0]

### Added

- Ollama's real context window. For local Ollama 0.40.20+ with a fixed context size, pi-tuck plans against the smaller of Pi's window and the server's verified limit. With automatic sizing or an older server, it warns and uses Pi's configured window. Prompt size is still estimated. This covers a model whose provider is defined in `models.json` with the `openai-completions` API; with a verified limit, the reply limit goes in `max_tokens`, the field Ollama enforces. The footer shows "window unconfirmed" while the server's limit is unknown or the check has not answered, and "window check stale" while a re-check has not answered and the last verified limit is still used. Other servers and models are unchanged.

## [1.18.1]

### Fixed

- A reply with nothing to act on (no tool call and no answer text, such as a tool call written only inside thinking) no longer ends the run. Pi-tuck sends the same request once more, with no added words, at most once per streak.

## [1.18.0]

### Added

- `"modelCheck": false` in `pi-tuck.json` turns off the start-up questions about differences between `models.json` and the server. The findings still show in `/tuck`, and `models.json` is never changed.

## [1.17.3]

### Fixed

- A cut now keeps files the agent wrote or edited since the last prompt whole, while they fit.

## [1.17.2]

### Fixed

- A cold-cache trim now waits until the request is at least half the size at which pi-tuck would trim anyway. Before, a server whose cache was lost, for example because several sessions share it, or because a model's chat template drops earlier thinking on each new prompt, could trim a small context deeply and cost the model work it had to redo. Nothing else changes.

## [1.17.1]

### Changed

- The footer no longer shows the $ cost by default. Set `"showCost": true` in `pi-tuck.json` to show it again. Nothing else in the footer changes.

## [1.17.0]

### Added

- A long bash command no longer stalls the session. An untimed command still running after 15 minutes (`PI_SOFTJOB_DEADLINE_S` sets the
  seconds) moves to the background: the tool call returns with the output so far and a log path, the job keeps running, and Pi sends the
  agent a message when it ends. Commands with a timeout set by the agent keep Pi's normal hard kill. This applies in the terminal UI and
  RPC mode only, on macOS and Linux; Windows keeps Pi's stock bash. Set `"softJobs": false` in `pi-tuck.json` to keep Pi's stock
  bash.
- Unattended `pi-run` jobs (`PI_RUN_POLICY=1`) get their rules enforced in the same module: a default bash timeout, no detached
  processes, write limits, no git, and secret-named variables hidden from commands.

### Fixed

- A cut keeps the newest notice since your last prompt whole, such as a background job's result or another extension's message. At a
  tight budget, the summary could drop it with no trace, and the agent then lost the result.

## [1.16.5]

### Fixed

- A cut keeps the newest order whole. When a long tool run filled the summary, pi-tuck sized the action and file lists first and gave the
  order only the room that was left, so it could hide the rules the agent works under and still run over its target. The order is now
  reserved first, and the lists shrink to fit; every list line still points to its record.

## [1.16.4]

### Fixed

- Cold-cache trims now fire on llama-server. The server sends an empty opening chunk before its first progress report, and pi-tuck took that
  chunk as the start of the reply, so it never saw a report and never trimmed. That opener no longer ends the wait.
- After a restart, the first request on a branch can ask for a progress report: pi-tuck now records the server on the branch as soon as the
  server shows its timings, not only after a first report.

## [1.16.3]

Tagged but never published to npm; its changes ship in 1.16.4.

## [1.16.2]

### Changed

- From the second trim on, a lean trim waits until 40 replies have passed since the previous trim. Back-to-back lean trims made the agent
  re-read what the last trim dropped; on long sessions on a local server this ended runs at their turn limit. The first trim, the default
  line and native Pi's line are unchanged.

## [1.16.1]

### Fixed

- Cold-cache trims on a priced model now also count the rework a trim causes, the same term the lean line counts since 1.16.0: a trim fires
  only when the cold part exceeds what the trim keeps, the re-reads after trims and that rework. On a model whose input and cache-read prices
  are both 0, the rule is unchanged.

## [1.16.0]

### Changed

- Lean line: the cost of a trim now also counts the extra requests a trim causes before the work is back where it was (4.3, measured as the
  turn gap per extra trim on long paired sessions), each priced as a cached re-send of what the trim kept, its growth, and its output at the
  model's output price. The lean line moves later, so lean sessions trim less often (in replays of 97 long sessions on a priced model: 16%
  fewer trims, 22% fewer after the first, none trims more). Where the lean line is off (a model whose input and cache-read prices are both
  0, `cacheSensitiveModels`, `cutAt`, a host `requestReserve`), requests are unchanged.

## [1.15.0]

### Added

- Cold-cache trims: on a Chat Completions server that reports prompt progress the way llama.cpp's server does, a large request that finds
  the cache cold, on a branch whose recent requests the server mostly served from its cache, is stopped before any reply token and sent again
  after a trim. The server then processes the summary instead of the whole context. A trim fires only when the cold part exceeds what the
  trim keeps plus the branch's re-reads after trims, and once until a request is served warm again. Requests to other servers, or to a server
  that sends no progress report, go out unchanged. A record that the server reports progress is saved on the branch, so the first request
  after a restart is checked too. Off when `cutAt` or a host `requestReserve` is set. `/tuck` shows the cache share and whether the last trim
  was a cold-cache trim.

## [1.14.1]

### Fixed

- Replayed reasoning: when a model's earlier plain reasoning, which Pi sends back with each request, repeats one symbol five or more times in
  a row (a row of check marks, for example), each such row now goes out once. Signed reasoning, replies, tool results and the recorded session
  are unchanged, and sessions without such rows send the same requests as before. In one long local session this took about 12,000 characters
  off every request.

## [1.14.0]

### Changed

- Kept prompt outputs: once a user prompt gives a command after "Run:" (for example "New telex. Run: telex read NAME"), the summary carries
  the output of every later run of that command, not only of the run that directly follows the prompt. An agent that polls its inbox by itself
  reads its tasks this way. The newest output comes first and is never left out: one that does not fit is clipped to its head and tail with
  a `tuck_recall` locator. An output equal to an earlier one is carried once. These outputs have one allowance, at most 16,000 characters or
  a quarter of the summary room; the user's messages count against it too, the first one first at its own limit. Outputs past the allowance
  are listed by recall index. The space is set aside before the dialogue is filled, in every form of the summary. On a recorded session with
  42 cuts, the newest such output that had left the kept turns was missing from 13 summaries; it is now whole in all 42, for 21 more tokens
  per summary on average (374 at most). Sessions with no "Run:" prompt get the same summaries as before, byte for byte.

## [1.13.1]

### Changed

- Internal cleanup across the code, tests and benchmark scripts, with no change to any request.

## [1.13.0]

### Changed

- Kept tail after a cut: when the tool round just older than the kept turns would leave the kept tail short (a large read, command
  output or file write that does not fit the tail), the summary now carries that round in a closing "Kept-round" section: its calls
  and their text results, within two thirds of a quarter of the summary room. Parts that do not fit are clipped to their head and
  tail with a `tuck_recall` locator for the rest, call arguments included. On recorded sessions, cuts whose kept context falls below
  80% of the tail size went from 59 to 11 of 9,272. The 11 that remain: 5 at a 48k window, where the summary share cannot hold a
  full tail; 4 where the crossing round is mostly the model's thinking, which is not carried; 1 where the entry before the kept turns
  records no tokens; 1 where the newest entry is a length-stopped reply that the cut drops.

## [1.12.1]

### Fixed

- The first user turn (the task statement) rides whole in every summary, the smallest one after a length retry included, so an
  instruction past its opening line is no longer cut off after a few chained cuts. A first turn over 8,000 characters keeps its first
  and last 4,000, with a `tuck_recall` locator for the rest. Below a 64k-token room the cap is one character per 8 tokens of room, so
  a small window keeps room to cut.

## [1.12.0]

### Changed

- Reply cap: on a Chat Completions reasoning model, each request (other than the act-now turn) asks for at most twice the largest reply
  this model wrote on the branch, finished or length-stopped, at least 32,768 tokens, and never more than `maxTokens` or what Pi sends.
  A large `maxTokens` no longer needs a hand-set lower value. A thinking-only stop at this cap is a full-cap stop: the act-now turn
  follows, and the stopped output raises the next cap. The `llamaContinuation` model keeps its configured cap.
- Thinking level: when Pi sends `reasoning_effort` only in the chat template arguments and the server lists thinking levels, pi-tuck
  also sends it at the top level.
- Lean line: off for a model whose `models.json` input and cache-read prices are both 0. `cacheSensitiveModels` still turns it off for
  any model.

## [1.11.2]

### Fixed

- Kept prompt outputs: when a user prompt names a command (for example "Run: telex read NAME") and the agent runs it as
  `cd DIR && telex read NAME`, the output is now carried whole in the summary, as it already was without the `cd` prefix.

## [1.11.1]

### Fixed

- Reply room under Pi 1.7: Pi 1.7 keeps a safety margin of 15% of the input (at least 4,096 tokens) while that still leaves 32,768 output
  tokens. pi-tuck assumed a fixed 4,096, so at long context with a model allowing more than 32,768 output tokens it planned more reply
  room than Pi gives (for example 128,000 instead of 80,000 at 800,000 input in a 1M window). pi-tuck now asks Pi's own limit, at the
  input size in question, how much input still leaves a given reply, wherever it planned with the fixed margin. Under earlier Pi
  versions, and for any model allowing at most 32,768 output tokens, nothing changes.

## [1.11.0]

### Changed

- Act-now turn: on a Chat Completions model, the request that asks the model to act after a thinking-only stop now goes out at the lowest
  thinking effort the server lists (read from its model list at session start; sent top level and in the chat template arguments if Pi sends
  one there) and with at most 20,480 output tokens, above the largest real reply seen on the founder's server. Before, it ran at the
  session's effort and often thought itself into the same stall again. Other requests and other APIs are unchanged. A stop at that
  smaller cap counts as a full-cap stop, so it gets the next act-now turn rather than a length retry.

## [1.10.5]

### Fixed

- Thinking-only retry: when a reply is cut short by Pi's own reply limit while it is still thinking, the retry now plans an ordinary trim.
  That trim keeps the action and file lists and the kept results, including prompt-named command outputs, and is made as small as Pi's
  limit allows to give the full reply room. It used to go straight to the smallest possible summary (prompts cut to 80 characters, no
  actions or files), so the agent continued with almost no memory of its work. The smallest summary is now only the fallback when no
  ordinary trim gives the room.
- Smallest summary: it now carries the outputs of commands a prompt told the agent to run (within the 8,000-character cap), and its
  closing words no longer point to "actions and files listed above", since it keeps none.

## [1.10.4]

Not published: its release check failed on a test-only type error. Its fixes ship in 1.10.5.

## [1.10.3]

### Fixed

- Summary: the output of a command a prompt told the agent to run (such as "New telex. Run: telex read NAME") is now carried, newest four
  first and at most 8,000 characters in all (the rest is cut with a recall pointer), ahead of kept reads and searches. An agent driven by messages gets its tasks only as such tool results, and the summary kept
  just a pointer to them, so a queued task could fall out of view after a cut.

## [1.10.2]

### Fixed

- Lean line: a trim the lean line asks for must now free at least a quarter of the conversation it replaces, or no trim is made. In a long
  session at a large window, a lean trim could keep almost everything (17,590 tokens down to 17,556): the cost of a new summary for no
  room gained. Trims at the default line are unchanged.

## [1.10.1]

### Fixed

- Lean line: a cut planned when a prompt arrives, or by the request guard, is saved after the first reply that carried it. The lean line
  took that drop in prompt size as negative growth, which pulled the line toward what the cut kept and could trigger cut after cut. Each
  reply now counts under the cut it was sent with, and the line waits for a reply after a fresh cut. Re-reads after a cut count the same way.
- Act-now turn: the limit of two in a row now holds until a reply finishes (stop or tool use); a reply cut off in the middle of a tool call
  no longer resets it. The count is read from the session, so it survives a restart and follows `/tree`. No act-now turn is sent when the
  operator has already queued a message.

## [1.10.0]

### Added

- Act-now turn: when a reply stops at its output limit while still thinking (no text, no tool call) and pi-tuck does not retry it, pi-tuck
  queues one more user turn asking the model to act now, with the next tool call or the answer. The stopped reply stays saved but leaves
  that request's context, and the request gets the raised reply room. At most two such turns go out in a row, and only when the request
  fits; if the second also stops, the exhaustion notice shows as before. A reply that is not such a stop re-arms it. The act-now turn
  does not re-arm the length retry.

### Changed

- README: `cacheSensitiveModels` also turns off the lean line (as in 1.9.0); a local server with a strong prompt cache belongs in it.

## [1.9.0]

### Changed

- At large windows pi-tuck now trims more often, to keep each request small: in a simulation of 25 sessions at a 272k window it made
  about five times the trims of 1.8.0 (20.7 per session against 3.8) and cut simulated request cost by about 41% against native Pi. Each
  trim drops older context, so a long session sees more summaries than before. At small windows (32k) behavior is essentially unchanged.
- Lean trigger: once a session has trimmed and made at least five requests since, the trim point can move earlier, to K + sqrt(2(K + R)·δ / 0.1),
  where K is what the latest trim left, δ the mean growth per request and R the mean tokens of unchanged re-reads soon after each trim. It
  balances the cost of a trim against the cost of carrying a larger context each request. It never moves the trim point later than
  1.8.0's, it is off with an explicit `cutAt`, a host reserve or a protected prefix, and admission is unchanged.
- Prefix-stable summary: a trim's summary begins with the previous summary's dialogue records, byte for byte, and adds the messages
  trimmed since after them; the omission counts, lists and kept results follow the dialogue. Consecutive summaries then share their
  longest possible prefix, which a provider's prompt cache can serve. When the new messages do not fit whole and the carried part leaves
  them less than half of the summary's room, the carried part keeps only its prompts (and drops its oldest ones past half the room), so a
  summary still makes room for recent work. Sessions without an earlier pi-tuck summary are summarized as before.
- `/tuck` names the line that sets the trim point when it is not the default: the lean line or the thrash line (native Pi's).

## [1.8.0]

### Changed

- Working files: at a trim, the files the agent has read more than once are carried whole, verbatim, after the summary's closing words,
  most reads first, then the most recent. A file is carried only when its last read covered the whole file and the file on disk still holds
  exactly that text, so a change by any means (an edit, a shell command, a generator) keeps it out. They are paid for from the summary
  (at most two thirds of it beyond the protected prompts), never from the kept recent messages. The "re-read a file before editing it"
  rule no longer applies to carried files; it stays for every other file.
- Thrash-adaptive trigger: when a session's trims keep dropping files the agent then reads again unchanged within three replies (half a
  re-read or more per trim), the trim point moves to native Pi's line, the larger of the band and `keepRecentTokens`, capped so the next
  reply keeps its room (at least 3,584 tokens, or 1.7.0's raised room after a length stop). Trims still cut to the band. Sessions without
  such re-reads, an explicit `cutAt`, or a host reserve keep 1.7.0's trim point. Admission is unchanged.

## [1.7.0]

### Changed

- Reply room after a length stop: once a reply on the current branch stops at its length limit, pi-tuck trims so the next request leaves
  twice that reply's output for the reply (at most the model's `maxTokens`, and at most half the window), by Pi's own clamp math. With no
  length stop the trim point is unchanged. Admission is unchanged: the raise never refuses a request Pi would send.
- A reply that used the model's whole `maxTokens` while still thinking gets its own notice: it names the model, the cap and `models.json`,
  and says a lower thinking level or a task that writes to files as it goes usually helps more than a bigger cap.

## [1.6.0]

### Added

- Model config check: once per Pi start, in the background, for a model whose provider is defined in `models.json`, pi-tuck compares the
  context window and thinking levels with the server's `/models` reply. With a UI it asks before changing `models.json` (dated backup,
  only the reported fields; a file with comments gets the exact edit instead) and remembers a "no" in `pi-tuck.json` for that server
  value. Without a UI it prints nothing; `/tuck` lists the findings.

## [1.5.0]

### Added

- Footer: pi-tuck replaces Pi's footer in the terminal UI. Under the folder and branch line, a bar fills toward pi-tuck's trim point
  (full means pi-tuck trims), with the context size, the trim point, the trim count once there is one, the cost when above $0, and the
  model and thinking level; other extensions' statuses stay below. It turns yellow at 85% of the trim point instead of at Pi's 70% and
  90% of the window. Its figures are recomputed only after a reply, a trim, or a model or thinking change. `"footer": false` in `pi-tuck.json` keeps Pi's footer.
- Refusal and length-stop notices suggest `/tuck-incident next` to record the next trim for a bug report.

### Changed

- `/tuck` says "trim" where it said "cut", the word the footer uses. The `cutAt` setting keeps its name.

### Fixed

- `/tuck` no longer says the cut point adapts by itself: it names the default (the room less a 2% margin) and the trim point in tokens for
  the current model.

## [1.4.1]

### Fixed

- The release workflow fetches full history, so the Part 6 reference test runs before publishing. 1.4.0 was tagged but never
  published; 1.4.1 ships the same code.

## [1.4.0]

### Added

- Content lane: kept output, definition maps and plain-text thinking openings rank below kept reads and searches in the summary.

### Changed

- Post-cut headroom: cut at the room by default, and carry no more native history than Pi keeps. The adaptive cut point is gone.

- Use Pi's reserve as the cut target and replace the fixed reply floor with observed output for the active model. Observed reply demand stays within the reserve and the model's output limit.
- A cut above the room aims to leave 3,584 reply tokens, within the reserve and the model's output limit. Where no cut can, the request goes
  out as before.
- Allow selected local models to defer early cuts.
- Support bounded native llama.cpp continuation for an explicitly configured and verified provider.

### Fixed

- Preserve reasoning-only output exhaustion at the model's output limit. Below it, retry once, re-armed as Pi's overflow recovery is, and uncut
  when a cut adds no reply room. A model with llama.cpp continuation retries at most once per run, and only when a cut increases the estimated
  reply cap.
- Require standalone overflow recovery cuts to lower estimated input and combined request size when the failed request has a paired estimate.
- Stop inferring a smaller context window from an ambiguous length stop. Windows inferred by earlier versions no longer constrain requests.
- Reject invalid run transitions and discard pending cuts when their branch or model budget changes.
- Keep valid settings active when another field in `pi-tuck.json` is invalid.

## [1.3.4] - 2026-11-20

### Fixed

- **A session that already holds a summary from Pi's own `/compact` works with pi-tuck.** Loading pi-tuck into a session whose history
  already contained a summary written by Pi's built-in compaction, not by pi-tuck, made every prompt fail before it was sent ("pi-tuck could
  not plan this request (Cannot resolve custom sources in an unsupported compaction summary)"), so the session could neither continue nor
  reach a cut. Such a summary is now sent as it is, as Pi sends it, and pi-tuck's next cut replaces it. Thanks to basileaw for the detailed
  report and root cause (#1).

## [1.3.3] - 2026-11-20

### Fixed

- **A learned server window no longer outlives a larger configured window.** When a server clips replies below the configured window,
  pi-tuck learns the smaller window and keeps it in the session. It now also records the configured window it learned under, and
  drops the learned value once the model's configured window differs, for example after a server and its models.json grew from
  68,000 to 131,072 tokens. Before, every reopened session stayed capped at the old window and compacted far too often. Learned
  windows saved by earlier versions carry no configured window and are not reused; if the server still clips, the next clipped
  reply learns it again.

## [1.3.2] - 2026-11-15

### Fixed

- **pi-tuck no longer refuses a request that Pi itself would send.** When a reply mid-run is too large for any cut to fit pi-tuck's own
  limit (seen live: a reply with about 12,000 tokens of reasoning at a 32,768-token window), pi-tuck now sends its smallest cut whenever Pi's
  own request math fits it in the window, with the reply cap Pi's clamp leaves. Nothing is removed from the request. It refuses only past
  the window, and the refusal now names what does not fit instead of always blaming the starting prompt.

### Changed

- **Tests no longer assert wall time in CI.** Timing bounds run in a local bench before each release; per-test timeouts are 120 s.
  Local timing bench for this release (Apple silicon, `npm run timing`): every regression-bench cell within its bound; keyword recall on an
  85 MB session 671 ms before and 688 ms after growth, against a 3,000 ms budget.

## [1.3.1] - 2026-11-15

### Changed

- **Same code as 1.3.0**, which never reached npm: a timing check in the test suite stopped its publish on the release runner. The check now
  bounds only cells with at least 3 cuts. Everything listed under 1.3.0 ships in this version.

## [1.3.0] - 2026-11-15

### Added

- **Kept searches.** A cut's summary now also keeps the latest output of a `grep` or `rg` search (per command, at most 4), alongside the
  kept reads, while nothing the search lists has changed since: a later write or edit of a listed file, or a shell command that is not
  read-only and names one, drops it. Searches with shell syntax pi-tuck cannot classify are never kept. Kept searches share kept reads'
  space in the summary, so the summary's size target is unchanged. In a 10-task paired live gate against 1.2.0's line (NVIDIA Nemotron,
  room 16,384), the agent repeated a search after a cut 0.23 times per cut against 0.45, and resolved 5 tasks the other build missed
  against 2, with no refusals, lost tasks or error stops.

## [1.2.0] - 2026-11-15

### Added

- **Windows.** pi-tuck now installs and runs on Windows. Paths are compared the same way however Windows spells them (drive letter case,
  backslashes, relative paths), and Windows shell commands that change files (`Set-Content`, `Remove-Item`, `del`, `move` and others)
  count as changes. `/tuck-incident` creates its folder and files with private Windows permissions and refuses folders other users can read.
  Tested on Windows 10 with Node 24 and Pi 1.5.2.

### Fixed

- **Kept reads no longer quote a stale or partial file as if it were whole and current.** A cut's summary now keeps only whole reads;
  a read is dropped from it when a later shell command that is not read-only names the file, or when a git command such as `checkout`,
  `stash`, `restore` or `reset` ran, and paths are compared after normalising their spelling.

### Removed

- **Semantic search and `tuck_search`.** Semantic-unique hits were 18 of 1,935 events (0.9%), against a 15% bar. The local model,
  setup and downloads, worker, indexes and background indexing are gone. `tuck_recall` still provides exact reads and keyword search.

### Changed

- **Old sessions still load, cut and recall.** Historical `tuck_search` and `vcc_search` calls remain readable; old private entries are
  ignored. A leftover `semanticRecall` setting is ignored silently, and `/tuck` no longer reports semantic state.
- **Old search files are cleaned up once per machine.** Under `~/.pi/agent/pi-tuck/` (from the home directory, independent of Pi's agent-folder
  setting), cleanup removes the real directories `python`, `index`,
  `downloads`, `staging-<digits>` (exactly `staging-` followed by one or more digits), and `.pi-semantic-<six alphanumeric characters>`.
  It removes `runtime` only when a child has a `pins.json` with pi-tuck's old pin fields, then removes the root only if empty.
  Symlinks at the root or candidate paths and foreign files in the root are left in place; links inside removed directories are unlinked without
  following their targets. On macOS and Linux, a directory is left alone if a live process has it open or the bounded `lsof` check fails;
  Windows leaves all candidates alone. A notice names only removed directories, with the path and best-effort space freed, using stderr
  without a UI. An empty `~/.pi/agent/pi-tuck-semantic-removed` marker records a completed attempt, including partial cleanup or nothing
  to clean; an attempt that cannot start is retried. Once marked, a folder recreated later by another program is left alone.
  `/tuck-semantic`, its stub text and the old notice are gone.

### Release gates

- **Live gate on NIM Nemotron (10 paired tasks at room 16,384, against 1.1.2):** solved wins minus losses +1 (bar at least -1), turn-cap
  stops 3 against 4, doubt moments 6 against 9, 0 lost tasks. Kept-read records quoting a partial or stale read: 0 against 141. The gate
  found one false refusal after a steering message; it was fixed (1.1.3) and pinned by tests built from that run.
- **Replay against 1.1.3 (byte-identical to 1.1.2):** 29 recordings, cuts 1,975 → 1,869 and clips 16 → 8 with the smaller tool list and
  the stricter kept reads; 0 lost or dead tasks, 0 faults.
- **Strict stress:** 322 cells, the resumed-session and stand-down suites and an 85 MB recall test, 0 findings. Lifecycle with 40 seeds.
  Tests and CI on macOS and Ubuntu; the full suite also passed on Windows. The packed tarball loaded in the real installed Pi on macOS and
  Windows.

## [1.1.3] - 2026-11-15

### Fixed

- **A steering message after a very large tool round could end the run with a false refusal.** When the user or a harness sent a message
  while the agent was working, right after a round of tool results too large for the window, pi-tuck planned that cut as if a new run
  were starting. The summary could then leave out the prompt that started the run, and pi-tuck's own prompt check refused with "the
  request is missing the whole text of the prompt that started this run". The cut now keeps the running task's prompt and the fresh tool
  round, as a cut at a tool boundary does. Cuts without a steering message are unchanged.

### Release gates

- **Shipped without a live gate: replay matches 1.1.2 byte for byte.** 29 recordings, 13,946 of 13,946 requests identical, 0 lost or
  dead tasks; none of them contains a mid-run steer.
- **The defect is pinned by two tests that fail on 1.1.2 and pass here:** a scripted large parallel round followed by a steer, and a
  replay of the recorded session where it was found (a public benchmark task, paths scrubbed).
- **Strict stress:** 322 cells, including 4 new steer cells, and the resumed-session and stand-down suites; 0 findings. Lifecycle with 40
  seeds. Tests and CI. The packed tarball loaded in the real installed Pi.

## [1.1.2] - 2026-11-14

### Changed

- **Internal: pi-tuck's run and calibration state each have one owner.** A run's failure is now its phase alone, changed only through a
  fixed table of allowed moves, so a failed run can no longer be treated as admitted. The calibration values that three events used to
  reset separately are one object reseeded in one place. Nothing the model sees changes. The lifecycle test now also resumes sessions
  cold, switches models mid-session and back, and checks after every event that no impossible state appears.

### Release gates

- **Shipped without a live gate: replay matches 1.1.1 byte for byte.** 29 recordings, 13,946 of 13,946 requests identical, the same
  1,971 cuts, 0 lost or dead tasks.
- **Strict stress:** 318 cells and the resumed-session suite, 0 findings. Lifecycle with 40 seeds. Tests and CI. The packed tarball loaded
  in the real installed Pi.

## [1.1.1] - 2026-11-14

### Fixed

- **A resumed session forgot what pi-tuck had learned about the provider's token counts.** pi-tuck saved its calibration only inside a
  cut, so after quitting and resuming Pi before the next cut it counted at 1x again and could send a request the provider truncated or
  refused, where native Pi succeeded. pi-tuck now saves a small private entry in the session when what a resume would learn changes (not
  every turn) and reads it back on resume. The entry never reaches the model.
- **pi-tuck now stands down to native when it cannot do its job safely.** With an unknown context window (0, missing or not a number), a
  Pi virtual model, or Pi's auto-compaction turned off, pi-tuck refused prompts that native Pi would have sent. It now does exactly what
  native Pi does in these cases, and `/tuck` says `standing down:` with the reason.
- **Refusal, overflow and manual-cut notices were silent without a UI.** In `pi -p` and JSON runs they went nowhere, so a run could end
  with no word. They now go to stderr, as the output-limit notice already did.
- **The semantic search status could claim "ready" when it was turned off or had failed.** Turning it on no longer overrides an off
  setting for the project, platform or settings; a failed start says so; stopping it no longer leaves it marked ready. Status changes now
  follow a fixed table of allowed moves.
- **A retry after a reply hit the output limit skipped a check** that a pending cut had really been saved in the session. It now runs
  that check like every other path.

### Release gates

- **Shipped without a live gate: replay matches 1.1.0.** 29 recordings, 13,946 requests: requests identical apart from noise also seen
  between two runs of 1.1.0 (three recordings, re-run fresh: 0 differences), the same 1,971 cuts, 0 lost or dead tasks, clips 16 to 16.
- **Strict stress:** 318 cells, 0 findings, plus a new resumed-session suite (325 shapes, 830 reached resume cells, all passing; both
  factor-1.25 truncation cells fixed). Lifecycle with 40 seeds. Tests and CI. The packed tarball loaded in the real installed Pi.

## [1.1.0] - 2026-11-13

### Added

- **A cut's summary now carries the files the session last read and has not changed since.** After a cut, agents often doubted what an
  earlier read had shown and read the same file again, even though no edit had touched it. The summary now includes, after the Files
  list, the newest whole read of each file that has no later write or edit, headed `read PATH (as recorded at #N; no write or edit
  recorded since):`. It keeps at most 4 files, whole outputs only, within 20% of the summary's room and never more than 24,000
  characters. When the summary is over its target these records are dropped first, oldest first. With no such reads the summary is
  unchanged. Tool outputs are never touched.

### Release gates

- **Shipped before its Tier 1, on a 5-task gate.** The Tier 1 runs after release against 1.0.33; if it fails, npm and installs go back
  to 1.0.33.
- **5-task check against 1.0.31:** no breakage in 5 of 5; re-checks after a doubt 22 against 45; doubt moments 9 against 24; cuts 22
  against 26; turns 305 against 384; all 5 solved on both. One heavy task went worse: 90 turns against 59, 9 cuts against 4, 3 doubts
  against 1.
- **Replay against 1.0.33:** 13,946 requests. In every recording that differs, the first difference is the first summary carrying one of
  these records; 11 of 29 never differ. 0 lost or dead tasks, clips 17 → 16, cuts 1,946 → 1,971 (larger summaries bring later cuts
  sooner).
- **Strict stress, 313 cells:** 0 findings on Pi 1.2.0 and the newest Pi, including the large-session test. Tests and CI. The packed
  tarball loaded in the real installed Pi 1.5.2.

## [1.0.33] - 2026-11-13

### Fixed

- **A file read's recall number pointed at the read call, not at what the read returned.** The summary lists each file the session read
  with a tuck_recall number. That number brought back the call's arguments instead of the file's contents, so recalling a read cost a
  turn and showed nothing useful. It now brings back the read's output.

### Release gates

- **Shipped without a live gate under the defect rule.** Replay against 1.0.31, with the read numbers set aside: 13,946 requests, 13,855
  identical, 51 differing only in what the summary had room for, 40 noise, 0 unexplained, 0 lost or dead tasks, clips 17 → 17. The
  fix also ran, inside a larger candidate, through 4 live tasks with no breakage.
- **Strict stress, 313 cells:** 0 findings on Pi 1.2.0 and the newest Pi. Tests and CI. The packed tarball loaded in the real installed
  Pi 1.5.2.

## [1.0.32] - 2026-11-13

### Changed

- **Search by meaning is ready sooner in sessions that have not searched yet.** At every cut, pi-tuck now indexes in the background what the
  cut moved out of view, so a first tuck_search finds it without embedding it then. One background indexer runs per machine at a time,
  holding a lock in the index folder, so several Pi sessions do not each load the encoder; a search never waits for that lock. The worker
  is given back once the window is indexed, and the cut itself never waits for indexing.

### Fixed

- **Background indexing never started at the cuts pi-tuck makes itself.** Pi announces only its own compactions, so cuts pi-tuck saved
  after a tool round, at the end of a run, or before retrying a reply that hit the output limit started no indexing. Each of these cuts now
  starts it.

### Release gates

- **Replay matches 1.0.31:** 13,946 requests, 0 different, 0 lost or dead tasks, clips 17 → 17. Indexing changes nothing the model sees.
- **Live check, 5 tasks:** no breakage; the indexer ran at all 13 cuts, using 1-2 seconds of worker CPU per cut.
- **Strict stress, 313 cells:** 0 findings on Pi 1.2.0 and the newest Pi, including the 85 MB large-session test. Tests and CI. The
  packed tarball loaded in the real installed Pi 1.5.2.

## [1.0.31] - 2026-11-12

### Fixed

- **Input that arrived after a tool round had been checked could make pi-tuck refuse a request it could still cut.** pi-tuck decides
  whether to cut when a tool round ends. Input added after that point, such as another extension's context or a newly enabled tool, was
  not seen there. When it pushed the next request past the hard line, the final check refused the request and the run stopped. It now cuts
  at that check instead, carries the cut in that request, and saves it at the next boundary. It refuses only when no cut can fit.

### Release gates

- **Shipped without a live gate under the defect rule, because its replay matches 1.0.29:** 13,946 requests, 0 different, 0 lost or
  dead tasks, clips 17 → 17.
- **A new test reproduces the refusal on 1.0.29** and passes with the fix. On 1.0.29 it needed late input larger than the gap between the
  early cut and the room.
- **Strict stress, 313 cells:** 0 findings, on Pi 1.2.0 and the newest Pi. Tests and CI. The packed tarball loaded in the real
  installed Pi 1.5.2.

## [1.0.29] - 2026-11-11

### Fixed

- **When Pi's configured window was larger than the server's, a session could get stuck after one overflow.** pi-tuck learned the right
  correction from the server's refusal, then went on refusing every prompt. It mistook a cut Pi had saved for one Pi had failed to save. It
  now checks the session file before treating a save as failed.
- **A server that silently shrinks the reply to fit its real window went unnoticed** (mac-studio does this when prompt plus reply cap is
  over its window). pi-tuck answered fewer prompts than plain Pi.
  - A reply that stops for length below the reply cap Pi sent was cut off by the server, so its input plus output is the server's real
    window. pi-tuck now learns that window, keeps it for the model in the session, plans with the smaller window, and retries that turn
    once.
  - A reply that stops at the cap Pi sent is still a genuine length stop, under 1.0.25's rules.

### Added

- **Stress cells for a configured window (81,920) larger than the server's (68,000), each against plain Pi:**
  - a prompt over the window, with mac-studio's exact refusal;
  - a prompt plus reply cap over the window;
  - the reply cut off at exactly the window.

  pi-tuck now answers at least as many prompts as plain Pi in all three, loses no task and strands no session. Stress counts a reply as an
  answer only when its request carries the task.

### Release gates

- **Shipped without a live gate, because its replay matches 1.0.28:** 13,946 requests, 0 different beyond noise, 0 dead tasks, clips
  17 → 17.
- **Strict stress, 313 cells:** 0 findings. Tests (810) and CI. The packed tarball loaded in the real installed Pi.

## [1.0.28] - 2026-11-10

### Changed

- **One owner for each piece of state that had several, the user-approved state refactor.** Requests are unchanged.
  - The **pending cut** has one view, which every consumer reads: the request, `tuck_search`, the history tools, Pi's threshold path, the
    band, the boundary save, `/tuck`, and the clamp, deepest-cut and retry previews.
  - The **run** is one record, reset in one place. It holds the starting prompt as an entry, a typed prompt or a custom message.
  - **Reply fit** has one reader behind the reserve and the floor.
  - **Semantic setup** has an explicit state, which `/tuck` and the notices derive from.

### Fixed

- **A plan made for a prompt that another extension handled could still answer Pi's own compaction check before a later run.** A plan now
  answers that check only until the next tick, unless its own run starts. The cut it made was valid but deeper than needed.

### Release gates

- **Shipped without a live gate, because its replay matches 1.0.27:** 13,946 requests on 29 recordings, 0 lost and 0 dead tasks, clips
  17 → 17. In the final run, one recording (live32-t02-M) showed 32 differing requests. Two more runs of this build on that recording matched
  1.0.27 exactly, as did two more runs of 1.0.27, so it was noise.
- **Strict stress:** 0 findings.
- **The lifecycle sequence test:** 41 seeds and 1,107 events, clean.
- **An independent review** found 2 notice-only differences from 1.0.27, both fixed with tests: the length-stop notice after a tree move
  inside another extension's settle, and the "set up" notice for a setup that finishes in a later session.
- Tests (802) and CI. The packed tarball loaded in the real installed Pi.

## [1.0.27] - 2026-11-10

### Fixed

- **A run that a custom message started could lose that message after a cut in the middle of the run.** pi-tuck protected only a prompt the
  user typed. A tool-loop cut in a run that an extension started with a custom message kept the message neither whole nor quoted, so later
  requests lacked the instruction that started the run. Now such a message gets the same protection as a typed prompt: it is kept, or
  quoted whole in the summary, and the guard checks it. Runs started by typed prompts are unchanged. A custom message with no text has
  nothing to quote and stays unprotected, as before.

### Added

- A seeded lifecycle sequence test drives real Pi through orders of prompts, handled prompts, custom-message runs, tree moves, new
  sessions, compactions and aborts. It checks invariants read from outputs only. It reproduces 1.0.23's stale-cut bug and found this one.

### Release gates

- **Shipped without a live gate, because its replay matches 1.0.26 exactly:** 13,946 requests, 0 different, 0 dead tasks, clips 17 → 17.
  Strict stress: 0 findings. Tests (745) and CI. The packed tarball loaded in the real installed Pi.

## [1.0.26] - 2026-11-10

### Fixed

- **1.0.25 failed to load in an installed Pi** ("Cannot find module '@earendil-works/pi-ai/utils/estimate'"). Pi's extension loader resolves
  only a few pi-ai entry points for an installed package, and 1.0.25 imported another one by name.
- **Since 1.0.23, the check of Pi's own reply cap never ran in an installed Pi**, for the same reason. It loaded only in tests and the eval
  harness, where pi-ai resolves by name; the installed package silently fell back without it. The 4,096-token margin in the hard line held,
  because it fell back to the same value.
  - pi-tuck now loads Pi's reply clamp and estimator from the running Pi's own install. If it can't find them (a host embedding Pi), it
    keeps the fallback as before.

### Release gates

- **New gate:** the packed tarball was loaded in the real installed Pi before publishing. It loaded, and Pi's clamp resolved from Pi's own
  install.
- Requests are unchanged from 1.0.25 wherever pi-ai resolves by name, which covers replay, stress and tests. Tests and CI pass.

## [1.0.25] - 2026-11-10

### Fixed

- **A request above the room could be admitted and then refused, leaving the session stuck where native Pi would have sent.** pi-tuck checked
  its line in its own corrected token count. Pi's reply cap uses Pi's own estimate, which is higher when the provider counts fewer tokens
  than pi-tuck's raw measure.
  - Now each point that sends above the room checks Pi's own cap on the request it would send.
  - When that leaves less than the reply floor, it cuts deeper: up to three re-plans, then the deepest cut that still carries the whole
    prompt. It refuses only if that leaves less than the floor too.
  - In the stress test, 7 refusals now answer, 3 of which had stranded the session.

### Added

- **One retry after a reply that stops for length with thinking only.** pi-tuck retries the turn once, leaving the stopped reply out of the
  request. It uses the deepest cut that still carries the whole prompt when that gives the reply more room; otherwise it retries uncut.
  - After such a stop, the reply floor is the largest reply on the branch, the stopped one included, instead of the whole reserve. The full
    reserve would refuse every request when the setup alone is above the room.
  - A retried reply that stops again ends the run.
  - `/tuck` counts retries.
- **A notice when a run ends on a reply cut at the output limit:** "the last reply stopped at the model's output limit and may be cut off".
  It goes to stderr when there's no UI and never enters the model's context.
- **Stress runs strict in CI:** any finding fails it. A refusal is exempt only when an independent check allows it. One such check is Pi's
  own reply cap on the smallest request that answers the prompt.

### Release gates

- **Shipped without a live gate, because its replay matches 1.0.24 exactly:** 13,946 requests on 29 recordings, 0 different, 0 lost and
  0 dead tasks, clips 17 → 17.
- **Stress, 310 cells, strict:** 0 findings (1.0.24: 25 lines, 14 of them this defect). Tests (731) and CI.

## [1.0.24] - 2026-11-10

### Fixed

- **A prompt's cut could reach a run it was not planned for.** pi-tuck plans a prompt's cut when the prompt arrives. When another extension
  handled that prompt, no run started, and the plan waited for the next run:
  - **A run started by a custom message** carried a cut sized for the prompt that never ran: deeper than needed.
  - **After a move in the session tree (`/tree`),** the plan was applied on the new branch. Its kept entry was not on that branch, so the request
    lost the custom message that started the run, even on a branch that needed no cut.

  Now a run started by a custom message plans afresh, and a move in the tree drops any waiting plan.

### Added

- Lifecycle tests: a handled prompt, then a custom-message run, and the same with a move in the tree first.

### Release gates

- **Shipped without a live gate, because its replay matches 1.0.23:** 13,946 requests on 29 recordings, read per request, 0 differ beyond the
  base's own run-to-run noise; clips 17 → 17; 0 lost and 0 dead tasks.
- **Stress, 310 cells:** findings the same as 1.0.23, cell for cell. Tests (715) and CI.

## [1.0.23] - 2026-11-10

### Fixed

- **Near the new refusal line, replies were cut to a few hundred tokens (1.0.22).** Pi sets each request's reply cap to the window less its own
  estimate of the request less a 4,096-token safety margin. 1.0.22 left only its reply floor and did not count that margin. pi-tuck now:
  - reads Pi's margin from Pi itself;
  - sends a request above the room only if Pi's own cap still leaves the reply floor;
  - never draws the line below the room, where 1.0.21 also sends.

  The floor is the larger of the branch's largest reply and 3,584 tokens, capped at the model's own reply cap. After a reply stopped for length or
  refused for context overflow, it is the reserve.
- **`tuck_search` said semantic recall was still indexing when it was fully indexed.** After the session grew, the next index plan could still be
  preparing when a search ran. The search now ranks the plan its history grew from, as long as nothing in it changed, and says which entries are
  still being indexed.
- **`tuck_search` in the turn after a prompt's cut ranked nothing ("nothing is out of view").** The cut reaches the requests at once but the session
  only at the turn's end. Search now uses the pending cut.
- **A keyword-search timeout on a very long history failed the whole `tuck_search`.** The keyword half now reports `keyword_timeout`, and semantic
  results still answer. The timeout message names the history's size, not a pattern.

### Added

- The settings stress test builds every request through pi-ai's real request path, so Pi's own reply cap is tested. A large-session stress test
  searches an ~85 MB session that grows while the next index plan prepares.

### Release gates

- **Shipped without a live gate, because its replay matches 1.0.22:** 13,946 requests on 29 recordings, read per request. One recording's 13
  differing requests matched exactly in two more runs of each build. 0 lost and 0 dead tasks.
- **Stress on Pi 1.2.0 and 1.5.0, 310 cells, through pi-ai's request path:**
  - no cell answers fewer than 1.0.21;
  - replies cut off below the floor 11 → 0;
  - native-parity findings all inside its four exceptions;
  - the 85 MB test passes.

  Tests (712) and CI.
- **The 1.0.22 floor patch's Tier 1 gate runs on this version instead,** because its pilot found the reply-cap defect fixed here.
- Sessions that are open keep the build they started with until they are restarted.

## [1.0.22] - 2026-11-10

### Fixed

- **pi-tuck refused requests that fit the window, and could strand a session (1.0.0 to 1.0.21).** It refused at the room (the window less the full
  reply reserve), where native Pi still sends. With Pi's defaults and a large setup, a session could be refused at every prompt. The final refusal
  now sits at the window less a reply floor:
  - the floor is the larger of the biggest reply seen on the branch and 4,096 tokens, capped at the reserve;
  - after a reply stopped for length or a context-overflow refusal, the floor is the full reserve, as in 1.0.20;
  - everything pi-tuck does before refusing (cut to the band, cut to the room, a smaller summary, clipping a fresh result) is unchanged and still
    comes first;
  - a session that never reaches the room sends the same requests as 1.0.21.
- **A run's request always carries the whole prompt that started the run.** If it cannot fit after every reduction, pi-tuck stops the run with a
  notice saying to shorten the prompt or use a larger window, instead of sending part of it. In-run cuts now keep the run's starting prompt whole
  beside a later steering message.

### Added

- **Each pi-tuck refusal, and each request sent above the room, leaves one session entry:** type `custom`, `customType` `pi-tuck-capacity`, with
  `data` `{kind: "refusal" | "above-room", reason, estimatedTokens, room, hardLine, buildId}`. It is never sent to the model, and never appears in
  summaries or recall.
- **A native-parity check in the settings stress test,** computed from Pi's own `shouldCompact` and compaction settings for the Pi version under
  test. It fails a cell where pi-tuck refuses a request native Pi would send, or forces a cut below native's compaction point. Four refusals are
  allowed:
  - past the window;
  - after a reply that did not fit;
  - when the whole starting prompt cannot fit;
  - when sending would leave the reply less than the floor.

### Known cost

- **Between the room and the window, the reply reserve no longer cushions a wrong count.** At a cold start an undercount can reach the provider. A
  provider that errors is caught and learned from; a server that truncates silently truncates, as it does for native Pi.
- **With a setup above the room, cuts are forced and frequent,** each freeing little. That beats a stranded session.

### Release gates

- **Shipped before its Tier 1 live gate, under the stranded-session rule;** the gate runs right after release, and a fail rolls back to 1.0.21.
- **Replay matches 1.0.21,** read per request on 29 recordings: every differing request also differs between two runs of 1.0.21. 0 lost and 0 dead
  tasks, the same 17 clips.
- **Stress on Pi 1.2.0 and 1.5.0,** 298 cells: answered 1,309 → 1,356, refused 360 → 313, stranded sessions 3 → 0, native-parity findings 53 → 0. The
  old fresh-room finding passes. Tests (696) and CI.
- Sessions that are open keep the build they started with until they are restarted.

## [1.0.21] - 2026-11-09

### Fixed

- **Semantic recall never started in `pi -p` (1.0.0 to 1.0.20).** pi-tuck skipped semantic recall whenever Pi ran with no UI, to keep a one-shot
  run from starting the first-time download. That also skipped a runtime that was already installed. So jobs run with `pi -p` searched by keyword
  only, while `tuck_search` said semantic recall was being set up. With no UI, an installed runtime now starts as it does in an interactive session.
  Without one, pi-tuck says it is not set up and starts no download. RPC mode, which has a UI, was not affected.
- **An off or failing semantic recall, or a bad settings file, is no longer silent in `pi -p`.** Pi shows no notices there, so pi-tuck writes each
  such message once per session to stderr, never into the model's context.

### Release gates

- **Shipped without a live gate, because its replay matches 1.0.20.** Replay does not load the changed file (`index.ts`). In the replay, 43 requests
  of one recording (live-s08-A) differed once. Three more runs of that recording on each build were identical, so it was noise under machine load.
  0 lost and 0 dead tasks, the same 17 clips. Tests and CI; the settings stress test, none worse than 1.0.20.
- Checked in real Pi 1.4.0: with `pi -p` and no runtime, one stderr line; with an installed runtime, semantic recall starts.
- Sessions that are open keep the build they started with until they are restarted.

## [1.0.20] - 2026-11-09

### Fixed

- **pi-tuck cut earlier than native Pi when a model's reply cap is above Pi's reserve.** It reserved the larger of Pi's `compaction.reserveTokens`
  and the model's `maxTokens`. With `maxTokens` 32,768 and a reserve of 16,384 on an 81,920 window, its room fell to 49,152 tokens, where native Pi
  compacts at 65,536. pi-tuck now reserves Pi's `reserveTokens`, native's point. Once a reply on the current branch did not fit, it holds the larger
  of the two for the rest of that branch: a reply stopped for length, or a request pi-ai classes as a context overflow. A transient error such as a
  503 keeps native's room. This is read from the branch at each decision, so resume, fork and `/tree` follow the branch, and a new session starts
  at `reserveTokens` again. A host that passes its own reserve keeps today's behaviour.
- Lowering `reserveTokens` now takes effect even when the model's `maxTokens` is larger, until a reply does not fit.

### Release gates

- **Shipped without a live gate, because its replay matches 1.0.19:** 13,946 requests on 29 recordings, 0 differ, 0 lost and 0 dead tasks, the same
  17 clips. Every recording has the reply cap equal to the reserve, where nothing changes.
- New stress cells with the reply cap above the reserve, at 81,920 and 16,384, on a provider that clips the reply at the window end and one that
  refuses prompt plus cap over the window, plus one with a transient 503. On Pi 1.2.0 and 1.5.0, 1.0.19 refuses in the four cap cells. This version
  takes one clipped or refused reply in each and recovers, with no lost work and no compaction loop; after the 503 it keeps native's room. The full
  stress test (292 cells) has 3 findings on each Pi, all also found on 1.0.19, and no cell is worse. Tests (676) and CI.
- Sessions that are open keep the build they started with until they are restarted.

## [1.0.19] - 2026-11-09

### Added

- **`/tuck` says in words what pi-tuck is doing in this session:** the version the session loaded (an open session keeps it until Pi restarts),
  how many cuts pi-tuck made and the last one's size before and after, whether the cut point adapts or is fixed by `cutAt`, and how search works
  here. It is a command for the operator; the model sees nothing new.
- **The first-time semantic setup says when it is done.** It announced its download and then said nothing; now it says once that semantic
  recall is set up.

### Changed

- **`/compact` with text after it now cuts.** pi-tuck builds its summary from the session itself, so the text cannot steer it. Before, the cut was
  cancelled, which Pi showed as an error; now pi-tuck makes the cut plain `/compact` makes and says the text was not used.

### Release gates

- **Shipped without a live gate, because its replay matches 1.0.18:** 13,946 requests on 29 recordings, 0 differ, 0 lost and 0 dead tasks, the same
  17 clips. It changes nothing the model sees: `/tuck`, the setup notice and the `/compact` notice are for the operator only. Tests (662), CI, and
  the settings stress test (287 cells, none worse than 1.0.18, no cut over its target).
- Sessions that are open keep the build they started with until they are restarted.

## [1.0.18] - 2026-11-08

### Fixed

- **A summary could drop the task a session was working on (1.0.13 to 1.0.17).** Separate rules decided what a summary quoted and what the kept tail
  held. In a session with many turns, the prompt that set the current task, or the first prompt, could lose its opening after a cut. The settings stress
  test found it 40 times in 32 of its cells on 1.0.16 and 1.0.17. A cut now fills its room by one ranked list, across the summary and the kept tail
  together:
  1. the current prompt, whole;
  2. the openings of the first prompt and the newest answered prompts, sized to the room;
  3. the newest part of the conversation, kept as it is;
  4. the file and action lists;
  5. the rest of the conversation.

  The stress test now finds no lost opening in 287 cells. Dropped turns and tool results are counted with index ranges you can read back with
  `tuck_recall`.

### Changed

- **One number sets how much a cut carries, and the decision to cut reads only amounts.** The quote budget and its fallback steps are gone, and so are
  the rules that compared two versions of a summary. The kept tail is at most half of the 25,000-token tail cap, the size the cut point already assumed.
- **pi-tuck's tools appear only after its first cut.** Before that, there is nothing out of view to recall. Until then a request is byte-identical to one
  without pi-tuck: 254 of 254 requests on replay. Every cut plans room for the tools the requests after it carry.
- **A prompt's late cut is planned when the prompt joins the session,** after other extensions have changed the system prompt and before Pi fixes the
  request's tools. It replaces 1.0.17's reduction in the final guard and keeps its effect: a host section added in any load order is cut, not refused.
- **Cuts compute faster:** about half the time of 1.0.17 on the regression sessions, and 76 ms against 159 ms at 3,888 entries.
- An answered prompt with an image keeps its text opening, and a current prompt of only spaces is kept.

### Correction to 1.0.16

- 1.0.16's notes said its cut rate and cost were unchanged. That held on replay of single-task sessions, but not in live 30-task chains at 81,920
  against 1.0.13. There it took 1.48 times the turns (95% interval 1.34 to 1.64), 74% more cuts and 1.66 times the tokens, with resolved 56 against 55
  ([benchmark/RESULTS-V1016.md](benchmark/RESULTS-V1016.md)). Most of the extra cuts follow from the extra turns. Replay cannot show this cost:
  replay puts 1.0.13 and 1.0.17 within 0.1% of each other.

### Known issues

- On replay of 17 recordings, estimated request time against 1.0.13 is 2.2% higher quiet and 4.2% loaded at 81,920, and 1.1% and 1.9% lower at
  131,072. Billed input moves the same way. At 81,920 each cut carries about 600 more tokens.
- Two stress findings from earlier versions remain: a cut that frees little with a 40,000-token setup at 65,536, and a fresh assistant reply larger than
  the free room.
- Sessions that are open keep the build they started with until they are restarted.

### Release gates

- **Shipped before its live gate, as a fix for lost work.** The gate runs right after release; if it fails, npm and this version are rolled back to
  1.0.17.
- Replay on 29 recordings: 0 lost tasks, 0 dead tasks, 0 faults, every clip read back.
- Tests, CI, the settings stress test (287 cells, no cut over its target), and the shape checks (21 cells at 32,768, 81,920 and 131,072).

## [1.0.17] - 2026-11-08

### Fixed

- **A host that patches a large section into the system prompt could get a refusal a cut would fit (1.0.0 to 1.0.16).** pi-tuck plans a prompt's cut when
  the prompt arrives, before other extensions change the system prompt. A host engine that adds a section of thousands of tokens for one turn, as an
  orchestrator does for its stand-off, could push that turn's first request over the room, and the final guard refused it. The guard now reduces first:
  when the run's first request is over the room and no cut is planned, it plans the prompt's cut there, against the system prompt as finally sent, and
  refuses only if that cut does not fit either. It works whatever order the extensions load in.

### Added

- Stress cells for a host that patches an 8k then 24k system section, at 65,536 and 81,920, registered before and after pi-tuck, with the section arriving
  on a stand-off or on the first step turn after one and removed at the next stand-off. 1.0.16 refuses in the four cells at 81,920; 1.0.17 in none.

### Changed

- When queued input alone exceeds the room, the refusal names it as incoming input that cannot fit, instead of complete context. It still fails closed
  with no cut.

### Release gates

- Replay matches 1.0.16: 0 of 13,946 requests differ on 29 recordings, 0 lost or dead tasks. Shipped without a live gate as a replay-matching patch.
  Tests; CI; the stress test, with no cell worse than 1.0.16.

## [1.0.16] - 2026-11-08

### Fixed

- **A long session could lose the task it was working on (1.0.0 to 1.0.15).** A summary quoted only the session's first user turn, up to 12,000 characters, and the
  newest one. Every other user turn competed in the shrunk dialogue, which in a long session clips user turns to a few words and drops the oldest. In a session
  that runs task after task, the current task is an older turn followed by short steps, so it was clipped or dropped while a finished first task stayed whole,
  and agents acted on a days-old task. Short sessions, and the SWE-bench chains behind our benchmarks, keep each task's prompt in the kept tail and never hit it.
  A summary now quotes user turns from both ends: first the opening of every recent answered turn, then the first prompt's opening (up to 2,000 characters),
  then more of the newest turns, then the rest of the first prompt. A turn that does not fit keeps its opening and a locator to the rest. The budget is 15% of
  the room and never less than 12,000 characters. When room is tight the quotes shrink step by step: the extensions first, then the openings, then the first
  prompt alone as before. A turn pi-tuck refused and that never got a reply is not quoted.

### Added

- The settings stress test checks that the first prompt and the newest 8 answered prompts keep their openings through every cut, with cells for a run of
  tasks at 32,768, tasks followed by long steps, and a long spec followed by 30 steering turns, at 32,768 and 81,920.

### Known issues

- At very small free room (a few thousand tokens or less), quotes give way and an older prompt can still lose its opening: 40 findings in 32 stress cells,
  against 447 in 168 cells on 1.0.15. One sampled cell, with about 1,000 tokens free, loses a short middle prompt that 1.0.15 kept.
- The known issues listed under 1.0.13 still apply.

### Cost

On replay of 17 real single-task sessions, cut rate and cost are unchanged: 7.0 cuts per 100 requests at 131,072 for both builds, and 9.3 at 81,920 (838 cuts
against 837); billed tokens and request time within 0.1%. Those sessions have a median of one prompt, so the new quotes rarely apply there; their cost in a
session of hundreds of turns is not measured.

### Release gates

- **Shipped without a live gate, as a fix for lost work.** Replay differs from 1.0.15, because summaries now quote more: 11,860 of 13,946 requests on 29
  recordings, with 0 dead tasks, 0 refused requests and every clip read back (7 clips, where 1.0.15 had 28: summaries changed where cuts land). Tests; CI;
  the stress test on Pi 1.2.0 and the newest Pi.
- The 32k regression bench makes 74 cuts in 480 rounds, up from 67: sessions with a short first prompt now quote their newest turns too.

## [1.0.15] - 2026-11-08

### Fixed

- `tuck_search` no longer fails a whole search over one bad `priorResults` entry. An entry that does not match the history, such as a made-up hash or an id that is not an entry's, is now ignored, and the notice says how many were. Before, the search returned "Invalid explicit prior source range", and the agent fell back to word search.

### Release gates

- **Shipped without a live gate, because its replay matches 1.0.14:** 13,946 requests on 29 recordings, 0 differ, 0 dead tasks, the same 28 clips. Tests; CI; the stress test on Pi 1.2.0 and the newest Pi, with the same 3 of 274 cells.

## [1.0.14] - 2026-11-07

### Changed

- Internal cleanup across the code, tests and benchmark scripts, with no change to any request.
- The build id in a cut's receipt now follows all the source a build ships.

### Release gates

- **Shipped without a live gate, because its replay matches 1.0.13:** 13,946 requests on 29 recordings, 0 differ, 0 dead tasks, the same 28 clips. A build that changes no request gives a live test nothing to measure. Tests; CI; the stress test on Pi 1.2.0 and the newest Pi, with the same 3 of 274 cells as 1.0.13.

## [1.0.13] - 2026-11-07

### Changed

- **The cut point adapts by itself.** With no `cutAt` set, the band now follows the session: what the setup and the last cut left, plus half a tail of room to
  grow, never below 60% of the room and capped just under the room. Sessions at small windows, or with a large setup, no longer cut every round or two for
  little gain. Larger windows with ordinary setups, such as 131,072 with a 24k setup, stay on 60% and behave almost exactly as before. An explicit `cutAt` keeps today's formula,
  so remove it if you set one by hand for this reason.
- With no `cutAt` set, a cut that isn't due yet must free at least a tenth of the room.
- Internal cleanup: single-use helpers inlined and duplicate paths merged, with no change to any request.

### The trade

On windows that cut too often today, each request carries more context. Cuts, re-processing and request time fall, and billed tokens rise on paid models. On
replay of real sessions at an 81,920 window: 22.3 to 9.3 cuts per 100 requests, request time about 16-20% lower, billed tokens 16-19% higher. At a 65,536 window
it is the worst of these, with billed tokens up by as much as 35%.

### Known issues

- A very large setup at a small window, such as 40k at 65,536, leaves too little free room for any good rhythm: cuts stay frequent and free little.
- A fresh assistant message larger than the free room is refused: nothing can clip it yet. A short next prompt recovers. In an unattended `pi -p` run, a
  refusal ends the run.
- A reply that reports more than the window reads to Pi as a silent overflow; when nothing can be cut, pi-tuck refuses the next prompt, and the prompt after that runs.
- If a provider keeps rejecting requests in a wording Pi does not class as a context overflow, or with a bare HTTP 413, pi-tuck does not recover on its own. Try
  `/compact`.

### Release gates

- Passed: the paired live gate against 1.0.12 on `mac-studio/main` at an 81,920 window, 150 tasks on five chains: resolved 131 against 131, lower bound of the
  difference -1.3 points against a bar of -5, 0 lost tasks ([`benchmark/RESULTS-ADAPTIVE.md`](benchmark/RESULTS-ADAPTIVE.md)). Tests; CI; the stress test on Pi 1.2.0
  and the newest Pi, with 3 of 274 cells reporting the known issues above; frozen replay with 0 dead tasks and every clip read back.
- This release is the exact code the gate measured. Only the version and these notes changed.

## [1.0.12] - 2026-11-06

### Fixed

- **A prompt could be lost, with no notice (1.0.10 and 1.0.11).** When a new prompt arrived over the cut point and pi-tuck's cut kept nothing of the
  conversation before it, which happens when everything since the last cut is one long turn, the prompt was dropped from the request and from the
  saved session. The model never saw it and usually went on with the previous task, so work you asked for could be lost, and could look answered.
  The next prompt ran normally. A fresh one-prompt `pi -p` run could not hit it; a run that resumed a long session could. If you used 1.0.10 or 1.0.11
  and a reply ignored what you had just asked, this is the likely cause. Now the prompt always reaches the model and stays in the session.

### Added

- The settings stress test now fails any prompt missing from a request it opened, or from the session after it: 13 such findings on 1.0.11, none here.

### Known issues

- Correction to the 1.0.11 notes: their count of 4 failing stress cells of 272 understated cut rhythm. With setups that leave a real summary and tail
  after a cut, 1.0.11 cuts too often at small windows, freeing little each time: about 99 cuts in 200 tool rounds at an 81,920 window with a 24k setup.
  It costs time and extra work. An automatic cut point that fixes it is being tested and is not in this release.
- The known issues listed under 1.0.11 still apply.

### Release gates

- **Shipped without a live gate, as a defect that loses work.** Tests and CI passed, and the stress test passed on Pi 1.2.0 and the newest Pi.
- Replay differs from 1.0.11, as it has to: 1,124 of 13,946 requests on 29 recordings, each change starting at the first request of a run, with 0 dead
  tasks, 0 refused requests and the same 9 clips.

## [1.0.11] - 2026-11-06

### Fixed

- A prompt that fits the room is no longer dropped when the previous summary alone fills it (the 1.0.10 known issue): a cut can now shrink a
  summary that sits alone, when the cut is due. A prompt that fits beside the summary is sent as it stands.
- A fresh tool result is clipped in more of the cases where the request would otherwise be refused. The clip's budget is now counted in the
  same units as the request and allows for what the smallest cut keeps, so a round that fits only when clipped no longer ends the run. This
  is most of the refusals the settings stress test found.
- A reply that reports more than the model's window no longer raises pi-tuck's estimate for later requests.
- When a provider refuses a request as over its window, pi-tuck now says so in a notice, where the turn could read as a hang.
- Every refusal says why.

### Added

- A settings stress test (`test/stress`, run with `STRESS=1`): real Pi with a scripted fake model, across 272 cells of window, reserve,
  keep-recent, output cap, setup size and usage reports. CI runs it on Pi 1.2.0 and the newest Pi. Rejection wordings and usage reports in
  it are scripted: no hosted provider API is tested.

### Known issues

- Same settings stress test, this build: 4 of 272 cells report a failure (90 on 1.0.10), none stuck and none losing work. The next prompt runs.
  - A fresh assistant message larger than the free room is refused: nothing can clip it yet. A short next prompt recovers. In an unattended
    `pi -p` run, a refusal ends the run.
  - With a setup near the band, cuts can come too often: with Pi's defaults, a 40k setup at a 65,536 window made 25 cuts in 60 tool rounds, each
    freeing little. It costs extra work, not a task. One sampled cell at a 167,739 window also trips this count. The fix is planned for the next
    patch.
  - A reply that reports more than the window reads to Pi as a silent overflow, so Pi asks for a recovery cut. When nothing can be cut, pi-tuck
    refuses the next prompt: in the stress cell for it, a 6,000-token prompt in a 28,672-token room. The prompt after that runs.
- If a provider keeps rejecting requests in a wording Pi does not class as a context overflow, or with a bare HTTP 413, pi-tuck does not recover
  on its own: the provider's error reaches you, the session stays intact, and every prompt can fail until the request shrinks. Try `/compact`.

### Release gates

- **Shipped without a live gate.** Its replay matches 1.0.10, so the paired live test has nothing to measure on recorded sessions; the fixes
  act only where a request would otherwise be refused. For that reason replay cannot show them working either, and they are shown by the stress
  test alone, on a scripted model.
- Passed: tests; replay of the exact code on 29 recordings against 1.0.10 (13,946 requests, 0 differ, 0 dead tasks, the same 9 clips, all read
  back); the stress test (no cell stuck, none losing work; no cell has a failure 1.0.10 does not. One cell makes 8 cuts where 1.0.10 made 6,
  because its prompts now run instead of being refused).
- An earlier 1.0.11 build ran Pi's defaults on chain t06 with no lost task
  ([`benchmark/RESULTS-DEFAULTS-1010.md`](benchmark/RESULTS-DEFAULTS-1010.md)). One of its tasks, task 21, ran to the 30-minute wall cap on a
  first request the local server never answered, and recorded no token. It is read as a server stall. It was counted as passing under the bar's
  definition; the registered counter alone would count one dead task.

## [1.0.10] - 2026-11-05

### Fixed

- A session no longer stays stuck when Pi's `compaction.keepRecentTokens` covers the whole conversation (the 1.0.8 and 1.0.9 known issue,
  at Pi's defaults on small windows). The cut a prompt needs is now pi-tuck's own: it is planned when the prompt arrives, as at a tool
  boundary, every request of that run carries it, and the run's first boundary saves it. Pi's cut finder, which keeps the last
  keepRecentTokens and then has nothing to cut, is no longer asked. A run that ends before a boundary drops the cut, and the next prompt
  decides afresh.

### Changed

- A prompt's cut no longer goes through Pi's `session_before_compact`, so another extension's veto there no longer stops it. It never
  stopped a cut between tool rounds either. Pi's own threshold and overflow cuts, and `/compact`, still ask other extensions as before.

### Known issue

- When the previous summary alone fills the room and a large prompt arrives, the prompt is dropped: a cut cannot yet shrink a summary on its
  own. 1.0.10 drops it with no message, where 1.0.9 refused it with one ("Already compacted"). The next prompt runs normally. Seen once, on a
  25,160-character prompt at a 32k window. A fix is planned for 1.0.11.

### Release gates

- Passed: tests; replay of the exact build on 29 recordings (no dead task, no refused request, every oversize result clipped and read
  back); the Pi-defaults rerun on chain t06, which lost 28 of 30 tasks on 1.0.8: 0 dead tasks and 0 stuck sessions
  ([`benchmark/RESULTS-DEFAULTS-1010.md`](benchmark/RESULTS-DEFAULTS-1010.md)). It ran on a slow local server: 27 of 30 tasks hit the 30-minute
  wall cap, and 2 of them sat on a first request the server never answered and recorded no token. Those 2 are read as server stalls, and a strict
  no-token count would not meet the bar.
  One task was refused mid-run: its round carried 9,020 tokens of reasoning, so the next request was about 17,801 against the 16,384-token room.
- **Failed as registered:** the paired 32k gate against 1.0.9 (chains t01 and t02, 60 tasks). No task was lost in either arm, but 1.0.10
  resolved 49 tasks against 50, so "resolved no lower" failed by one task (−1.7 points, one-sided 95% lower bound −8.3;
  [`benchmark/RESULTS-V110.md`](benchmark/RESULTS-V110.md)). The user approved shipping as an exception because of the small-window defect.

## [1.0.9] - 2026-11-01

### Changed

- pi-tuck needs Pi 1.2.0 or later, the oldest Pi that has every hook it uses and that its tests pass on. On an older Pi, pi-tuck stays off,
  Pi's own compaction runs, and pi-tuck says so once.

### Fixed

- Semantic recall is Metal only, and now checks it. pi-tuck's own embedding server serves on the CPU, with only a log line, when it finds no
  Metal device; before starting it, pi-tuck asks it for its devices and turns semantic recall off with "Semantic recall needs Metal; word
  recall still works" when none is Metal. An embedding server a host configures is its owner's choice and is not checked.
- `tuck_search` takes a result back as returned: each entry of `priorResults` is a source's `sourceSha` and `read`, unchanged. It asked for
  `start` and `end`, which no result carried.

### Known issue

- Affects 1.0.8 and 1.0.9. At a small window, Pi's default `compaction.keepRecentTokens` (20,000) can exceed pi-tuck's input room (the window
  less the larger of `compaction.reserveTokens` and the model's maximum output; 16,384 at a 32k window with the default reserve). After a
  run that is stopped (Esc, or a time limit) with the context above the room, every later prompt can be refused with "The request needs a cut
  and Pi has none to make (Nothing to compact (session too small))", and the session stays stuck. Workaround until 1.0.10: set
  `"compaction": {"keepRecentTokens": N}` in Pi's `settings.json` (or `compaction.modelOverrides["provider/model"].keepRecentTokens` for one
  model), with N well below the room. Windows of 128k and up are not affected at the defaults. 1.0.10 is planned to fix this: pi-tuck will
  make prompt-time cuts itself. Evidence: in one check at these defaults (1.0.8, 32k window, one session of 30 tasks, one model), 28 tasks
  were lost ([`benchmark/RESULTS-DEFAULTS.md`](benchmark/RESULTS-DEFAULTS.md)); it shows that the failure occurs, not how often.

## [1.0.8] - 2026-11-01

### Fixed

- A fresh tool result too large for the room no longer refuses the run. The request carries the result's head and tail instead, with a
  `tuck_recall` locator to the rest; a round of parallel results shares one clip budget. The clip ends with its run.
- A prompt right after a cut is no longer refused when Pi has nothing to compact for it. When a run ends at or above the cut band, pi-tuck
  cuts there itself, so the next prompt starts below the band. A run-end cut that cannot be planned is no fault.
- Gates: on 29 replayed recordings, no task lost and no request refused, where 1.0.6 refused 8; live at a 32k window (60 tasks), no dead task
  and no mid-run refusal, and 46 resolved, as 1.0.7 ([`benchmark/RESULTS-V108.md`](benchmark/RESULTS-V108.md)).

## [1.0.7] - 2026-11-01

### Changed

- Semantic recall runs on Metal only, so only on Apple silicon. The CPU fallback is gone. Where the embedding server cannot start on Metal (a
  VM, a Mac without a GPU), semantic recall goes off with "Semantic recall needs Metal; word recall still works", and word recall keeps
  answering.
- Off Apple silicon (Linux, Intel Macs), pi-tuck compacts and offers word recall only: `tuck_search` is no longer registered, `tuck_recall`'s
  description no longer points to it, and nothing is downloaded. On Apple silicon both tools are as before.

## [1.0.6] - 2026-11-01

### Changed

- Semantic recall embeds on the GPU (Metal) on Apple silicon. The pinned llama.cpp build already includes Metal, but pi-tuck started it on the
  CPU only. On an Apple M5 under heavy load (load average 44-76), a batch of 8 passages took a median 38.6 s on the CPU and 0.69 s on Metal,
  56 times faster, with nearly the same vectors (97.9% top-10 overlap with the CPU's). Indexing therefore finishes, and `tuck_search` ranks
  by meaning instead of falling back to keywords. Where Metal cannot start (a VM, CI, no GPU), the same server starts on the CPU. The
  installed runtime is kept; each session's index is rebuilt once.

### Fixed

- Semantic recall no longer switches itself off on a busy machine. The worker's start (Python, the runtime check, the model load) now has
  its own deadline instead of the 60 s per-call limit, and an embed call's deadline grows with the number of texts it carries, so a slow
  machine slows indexing down instead of making it fail. A worker that still fails is retried in the same session and recovers once the
  machine is free.

## [1.0.5] - 2026-10-31

### Fixed

- One oversize tool result no longer leaves a session unusable. A fresh tool round larger than the input room is still refused, since it must
  reach the model whole; but after that run ended (its reply aborted, or hidden by Pi when it recovered from an overflow), the result was
  still treated as not yet seen and kept whole, so
  every later prompt was refused, and a manual `/compact` refused too. Once the session moves on (a new prompt, a manual `/compact`, or a
  run a custom message starts) it is now ordinary history, and the next cut summarizes it; `tuck_recall` still reads it in full.
- A cut that is needed when Pi has nothing to compact (no history older than its `keepRecentTokens` since the last cut) now refuses that
  request only. Before, Pi's "Nothing to compact" or "Already compacted" stayed as a fault, and every later prompt of the session failed on it.
- No failure outlives its attempt: after any refusal or fault, the next prompt, a manual cut or the end of the run plans afresh from the
  session as it is. Before, a fault other than a refusal stayed until the session restarted. The one exception is a cut pi-tuck supplied that
  Pi then failed to write: the session may hold a cut its file lacks, so that fault still stays until the session restarts.
- A refusal no longer turns semantic recall off. Background indexing read any compaction failure as the host revoking access, so it disabled
  semantic recall and deleted its index for the rest of the session.

## [1.0.4] - 2026-10-31

### Changed

- When pi-tuck refuses a request because it cannot fit, and the provider has counted far more input than pi-tuck estimates (1.5 times or
  more), the notice now says so and suggests that a different upstream may count less. Behind a router such as OpenRouter, one upstream can
  spend about twice the context of others on tool schemas, which is what made pi-tuck refuse at a 32k window with a 16k reserve.

### Fixed

- An omission notice lists each omitted message's locator once: when several text blocks of one message were shortened to nothing, repeats
  could crowd the list and drop its "Locator list incomplete" flag.
- A refusal no longer outlives the attempt it was for. When pi-tuck refused a request (a host view or a fresh tool round larger than the
  input room, or a cut it could not make), a later run that no prompt started, such as a custom message that triggers a turn, was aborted
  before its first request until the session restarted, even once there was room, and it reported the old refusal. A refusal that was not for
  want of room was held the same way and also aborted every later prompt. The next run, whatever starts it, now decides afresh.

## [1.0.3] - 2026-10-31

First npm release since 1.0.1: it also carries everything listed under 1.0.2, which was tagged but not published to npm. Releases are
now published from GitHub Actions by npm trusted publishing, with provenance.

### Added

- `"cutAt"` in `pi-tuck.json` (and the `cutAt` option of `installCompaction`) sets the fraction of the input room at which a cut is triggered and
  planned: a number above 0 and at most 1. The room still decides every refusal. A cut's receipt records `cutAt` when it is not 1.

### Changed

- Cuts happen once a request passes 60% of the input room (`cutAt` 0.6) instead of just under the whole room. Each cut leaves room to grow,
  so fewer tokens are carried per request: in paired replays against cutting at the full room, answers held and billed input fell about 17%
  at a 128k window and 10-14% at 32k, with prompt caching automatic or by explicit breakpoints. `{"cutAt": 1}` restores the earlier point.

## [1.0.2] - 2026-10-31

Tagged, not published to npm; 1.0.3 ships it.

Measured before release with paired replays against 1.0.1 (same sessions, same model as agent and judge): no loss of answer accuracy at
a 128k or a 32k window, and time questions answered as before.

### Changed

- A dialogue that does not fit the summary is now shortened, oldest assistant text first, instead of replaced by a ranked selection of
  records. The newest assistant text that fits a third of the allowance is kept until user prompts have given way; a clip that would keep
  no text is counted in one omission notice instead.
- Records name the time of user turns only; assistant, tool and notice records no longer carry one. Recall still returns every
  source's time.
- Summaries are headed `TUCK-TRANSCRIPT/2` and hold one line of plain text per record (`#12 user @2026-10-30T14:00:00Z: text`) instead
  of one JSON object, which makes them about 30 percent shorter on sessions where the assistant writes little and about 14 percent on
  prose-heavy ones. A passage a clip leaves out names the call that reads it back (`tuck_recall {"index":12,"offset":523}`). Summaries
  saved by 1.0.x (`TUCK-TRANSCRIPT/1`, and `VCC-TRANSCRIPT/1` before them) are read as before and keep their format when a native
  omission filters them.

### Fixed

- In small windows a session that writes little prose cut again almost every tool round (174 cuts in 300 rounds at 32k), because the
  recent turns kept native could fill the whole input room. They now take at most half of it.

## [1.0.1] - 2026-10-30

First release on npm. 1.0.0 was tagged but never published; its notes below describe what 1.0.1 ships besides these changes.

### Added

- Linux support. Compaction and keyword recall work as on macOS; semantic search stays macOS on Apple silicon only.

### Changed

- The `tuck_recall` and `tuck_search` tool descriptions are shorter: about 1,050 tokens per request instead of 1,670. The parameters
  accept the same input.

### Fixed

- A long session whose dialogue no longer fit the summary stalled for tens of seconds at every cut, because the ranked view re-rendered
  the whole candidate summary for each block it considered. It now keeps the summary's size up to date as blocks join, so a cut takes
  well under a second and grows linearly with the session: 72 s before and 174 ms after at 3,888 entries, measured on one machine with the
  same synthetic session. Summaries are byte for byte the same.

## [1.0.0] - 2026-10-30

Tagged, not published.

### Added

- Semantic search is on by default. Its local runtime (EmbeddingGemma-2, llama.cpp, a standalone CPython) is downloaded once, in the
  background, from pinned public sources, each file checked against its SHA-256. Turn it off with `{"semanticRecall": false}` in
  `~/.pi/agent/pi-tuck.json`.
- Summaries list the agent's other tool calls (shell commands and the like) before the cut, newest first and capped at 30, without
  their output but with a pointer to it, so an agent that writes little prose still sees what it already ran.
- Runs started by a custom message (Pi 1.4) are budgeted by that message.
- Sessions written by pi-vcc-based compactors (`VCC-TRANSCRIPT/1` summaries, `vcc_recall` and `vcc_search` calls) are read as this
  format, with tool names updated for the model.

### Changed

- Summaries keep the whole dialogue, a list of the files read, written or edited, and the session's first prompt word for word, and end
  with an instruction to re-read files before editing them. They stay small as a session grows, where 0.2.1's re-rendered the whole tool
  history at every compaction. The ranked view remains as the fallback when the dialogue does not fit.
- Tools are renamed `tuck_recall` and `tuck_search` (from `pi_tuck_recall` and `pi_tuck_search`), and commands `/tuck-semantic` and
  `/tuck-incident`. Summaries are headed `TUCK-TRANSCRIPT/1`.
- Tested against Pi 1.1.0's and 1.4.0's libraries.

### Fixed

- On Pi 1.4, a prompt that needed a cut hung the session: Pi now counts a run as started before `before_agent_start`, and a
  compaction asked for there waited on that run. The cut is made when the prompt arrives, while Pi is still idle.
- A revoked source that stops semantic recall records why, instead of reading as recall that was never switched on.

### Removed

- The bounded, masked and full summary views; the dialogue view replaces them.
- The external `~/.config/pi/semantic-recall.json` configuration and `PI_SEMANTIC_RECALL_CONFIG`.

## [0.2.1] - 2026-10-24

Source preview on GitHub, not published to npm. Deterministic compaction with `pi_tuck_recall` and `pi_tuck_search`; semantic search
opt-in, with a runtime the user had to supply.

[1.0.4]: https://github.com/galyavin/pi-tuck/releases/tag/v1.0.4
[1.0.3]: https://github.com/galyavin/pi-tuck/releases/tag/v1.0.3
[1.0.2]: https://github.com/galyavin/pi-tuck/tree/v1.0.2
[1.0.1]: https://github.com/galyavin/pi-tuck/releases/tag/v1.0.1
[1.0.0]: https://github.com/galyavin/pi-tuck/tree/v1.0.0
[0.2.1]: https://github.com/galyavin/pi-tuck/tree/e00fa99
