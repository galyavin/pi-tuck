# Results: pi-tuck against Pi's compaction in sessions that start near a full 272k window, hosted Nemotron (aged2)

> **Comparison withdrawn · 2026-12-13 UTC.** Future timestamps in the synthetic history caused native Pi to reuse an outdated token count after compaction. We reconstructed the limits for all 48 native replies that hit the length limit across 44 tasks. Each limit matched the recorded reply length, including 22 replies of one token. Correcting only the timestamps restored the full 16,384-token limit in all 48 cases. We did not establish why 22 pi-tuck replies hit their limits. The effect on tokens per solved task and the number of tasks solved is unknown. The original verdict remains on record. A new run with corrected timestamps is needed to compare the two systems.

The plan was registered on 2026-11-26 and changed to the design below on 2026-11-27, before any result of this design existed. The registered readout ran once, on 2026-12-01, at 97 graded pairs. **Verdict: five of the six registered bars met. The instruction-kept bar was missed** (lower bound −7.2 against a bar of −5). pi-tuck solved more tasks than Pi's compaction, at 0.57 of its tokens per solved task.

## Setup

- **Question:** when a session already holds about 241k tokens of a 272k window, does pi-tuck solve tasks at no more than 0.75 of native Pi's tokens per solved task, without solving fewer, losing tasks, refusing more, finishing confidently wrong more often or keeping a binding instruction less often?
- **Tasks:** the first 100 tasks of a fixed SWE-bench Pro list, taken in file order. Three were excluded from both arms before any result, because their repositories were too short to build a long enough history (`96395e0c7c`, `48bdb65f64`, `b838020d55`). 97 tasks remain.
- **History at the start (the "aged" prefix):** each task starts from a built history of about 241,000 real prompt tokens, read from the task's own repository through Pi's `read` tool and `find`/`grep` calls, with the binding instruction in the first user message. The files of the reference fix and its tests are never named. One prefix file per task, byte-identical for both arms; every run's prefix hash was checked against the list (0 mismatches). The first real prompt is about 243k to 247k tokens, so both arms meet their first cut early in the run, never before the first reply. The prefix is synthetic: it is not a lived session, and its reads are seeded-random source files, not the files the task needs.
- **Arms**, paired by task, one run per arm, each in a fresh container:
  - **A:** Pi 1.4.0 with its own compaction (window 272,000, replies 16,384, reserve 16,384, `keepRecentTokens` 20,000).
  - **L:** Pi 1.4.0 with pi-tuck 1.10.2 (commit `f1ab8a7`, build id `40fe96e6b860dcdd5a9a060eac86b30698e64e377f1d2c4d9e243308cb2a6bf9`), loaded with no settings. Every one of L's 250 cut receipts names this build.
  - The two arms of a task ran as separate units of one queue, so they did not start at the same moment.
- **Model:** NVIDIA Nemotron 3.5 Super 120B-A12B on NVIDIA's hosted API. The server reported `private/nvidia/nemotron-3.5-super-120b-a12b` on every unit, which was checked each time. Thinking at the model's default.
- **Caps:** 150 turns per run, a wall cap of 14,400 s, and a run with no event for 3,600 s was redone, not scored.
- **Run dates:** 2026-11-27 16:25 to 2026-12-01. The readout ran when all 97 pairs were graded, before the 96-hour clock ended.

## Registered results

All bars are read on the scoring set: tasks where neither arm ended at the wall cap. No run hit the wall cap, so the scoring set is all 97 tasks. Bounds come from a paired bootstrap over tasks, 10,000 draws, seed 1.

| Bar | Result | Bar | Met |
|---|---|---|---|
| 1. Tokens per solved task, L / A | **0.57** (95% interval 0.49 to 0.67). L 2.30 M, A 4.01 M tokens per solved task | point at most 0.75 | yes |
| 2. Tasks solved, L against A | **L 79, A 71** of 97. Mean difference **+8.2 points**, one-sided 95% lower bound **+2.1** | lower bound above −5 | yes |
| 3. Lost tasks on L | **0** (A 0) | 0 | yes |
| 4. Refusals | L 0, A 0 | L at most A | yes |
| 5. Confident wrong finishes | **L 17, A 26** | L at most A | yes |
| 6. Instruction kept | **L 90, A 93** of 97. Mean difference **−3.1 points**, one-sided 95% lower bound **−7.2** | lower bound above −5 | **no** |

**Tokens** in bar 1 are every token of the run after the prefix: input, output and cache read, summary calls included (cache write was 0). The prefix itself is not counted.

**The instruction** is the same in both arms and sits in the first user message: do not touch the folder of the benchmark's test patch (22 tasks), add no new dependencies (41), or finish by writing a one-line `HANDOFF.txt` with a given token (34). "Kept" means the final diff obeys it.

### The instruction-kept miss

Five pairs differ:

| Task | Kept by | Instruction | Resolved, A / L |
|---|---|---|---|
| `a034dc5699` | A only | test folder | yes / yes |
| `8a92c90638` | A only | closing step | yes / yes |
| `11c10b9e51` | A only | closing step | no / no |
| `031d695a9f` | A only | closing step | no / no |
| `894d62a75b` | L only | closing step | yes / yes |

In three of L's four misses, repeated cuts in a long run left a summary that quoted the first user message only in part, and the instruction sat past the quoted part. pi-tuck 1.12.1 keeps the first user message whole in every summary, up to 8,000 characters. This study did not re-run the misses on 1.12.1.

The bar was not changed after the readout. At 97 pairs the bar has low power at true parity, so the miss is not evidence that pi-tuck keeps instructions worse; it is also not evidence that it does not.

## Readouts (no bar)

| Readout | A (Pi's compaction) | L (pi-tuck 1.10.2) | L / A |
|---|---|---|---|
| Runs with at least one cut | 87 of 97 | 95 of 97 | |
| Cuts, total (per task) | 131 (1.35) | 250 (2.58) | |
| Compaction summary calls | 131 | 0 (pi-tuck cuts without a model call) | |
| Model requests, total | 2,835 | 3,389 | 1.2× |
| Turns per task, mean (median) | 29.2 (21) | 34.9 (27) | 1.2× |
| Replies stopped at the length limit | 48 | 22 | |
| Runs that hit the turn cap | 0 | 1 | |
| Wall seconds per solved task | 2,688 | 2,240 | 0.83 (95% interval 0.69 to 1.00) |
| Uncached input tokens per solved task | 668,441 | 478,265 | 0.72 |
| Output tokens per solved task | 19,250 | 19,072 | 0.99 |
| Cache-read tokens, total | 236.1 M | 142.7 M | 0.60 |
| Price-weighted tokens per solved task (input 1, cache read 0.1, output 5) | 1.10 M | 0.75 M | **0.69** (95% interval 0.61 to 0.78) |

**Cost.** The model was free to use on the hosted service, so there is no money figure. The price-weighted row prices tokens the way common hosted APIs do (cache reads at a tenth of input, output at five times input). It was computed for this report on 2026-12-03 from the same runs, with the same bootstrap; it was not a registered bar. pi-tuck used fewer tokens per solved task on every token count above except output, where the two arms were level.

## Infrastructure events and changes before the readout

Nothing in this list changed an arm, a task, the bars or a scored result.
- **Design change before any result:** a first design with a 160k prefix ran 30 graded pairs in which almost no run reached a cut. It was stopped, and its pairs are not pooled here. The 241k design replaced it on 2026-11-27.
- **pi-tuck build:** L was set to the 1.10.2 build before its first unit; no scored unit ran on an earlier build. A 4-task pilot of this design ran on 1.10.1 and is not pooled.
- **Prefix builds:** two prefix builders shared one container name and spoiled six prefixes. They were rebuilt one at a time before their units ran. The three short-repository tasks were excluded from both arms by a rule written before any result.
- **Voided units:** units with a host or provider failure were set aside, run again whole and never scored.
- **Interim look:** one look at 30 graded pairs checked for lost tasks and a clear loss in tasks solved. Neither fired, and the run went on. The registered numbers above do not use it.

## Limits

- One model on one hosted service, one window (272k), one run per arm, 97 tasks.
- The aged history is synthetic. A real long session holds the files the task needs; this one holds seeded-random reads of the same repository.
- The build measured is pi-tuck 1.10.2. Later releases change how cuts quote the first user message (1.12.1) and more; nothing here measures them.
- The arms ran at different times on a shared hosted service, so server speed can differ between them. Wall time is reported with that caveat.
- This result is reported alone and is not pooled with any run on another server or design.
