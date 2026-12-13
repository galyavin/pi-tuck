# Results: pi-tuck against Pi's compaction on SWE-bench Pro, hosted Nemotron (S2-NIM)

> **Scope note · 2026-12-13 UTC.** This study used a 32,768-token window and set a maximum of 16,384 tokens per reply for both arms. Both used Pi 1.4.0’s default compaction settings (16,384 reserved, 20,000 kept recent). Pi also holds back 4,096 tokens when it calculates reply room. Native Pi hit the length limit 101 times across 97 tasks, including the final reply on all 97. With pi-tuck, 11 replies hit the limit across 6 tasks, including the final reply on 2. We reconstructed native Pi’s limits from session logs. Of its 101 length stops, 99 were below the configured maximum and 40 had an estimated limit of one token. We kept all 300 pairs. We cannot tell how more reply room would have changed the scores.

Plan: [`PREREG-S2-NIM.md`](PREREG-S2-NIM.md), registered 2026-11-15 before the first task, with Amendments 1 to 24. The registered readout ran once, on 2026-11-19 at 18:50, at 300 graded pairs (Amendment 22). **Verdict: all three registered bars met.** "Better than Pi's compaction" was reported with no bar, and its lower bound is above 0.

## Setup

- **Tasks:** 300 SWE-bench Pro tasks, a fixed list taken in file order (sha256 of the list `10b5f889…0711ab7`). None of them had been used in an earlier run on this model.
- **Arms**, paired by task: both arms of a task started in the same second, each in a fresh container, one run per arm.
  - **A:** Pi 1.4.0 with its own compaction.
  - **T:** Pi 1.4.0 with pi-tuck, loaded with no settings.
- **pi-tuck build:** `8cc9925` (package version 1.2.0, build id `02635f59ecfdef23032c80383f4d3522662744e63c6c154c811425caca0315d7`).
  - The plan first named `676451b`. Amendment 8 switched T to `8cc9925` before the first task, and no unit ran on `676451b`.
  - `8cc9925` was merged into the release line as `33daccf`.
  - Every one of T's cut receipts names this build.
- **Model:** NVIDIA Nemotron 3.5 Super 120B-A12B on NVIDIA's hosted API.
  - Requested as `nvidia/nemotron-3.5-super-vl-120b-a12b`; the server reported `private/nvidia/nemotron-3.5-super-120b-a12b` on every unit, which was checked each time.
  - Thinking was left at the model's default.
  - All 600 arms ran on Pi 1.4.0.
- **Room:** window 32,768, replies 16,384 and Pi's reserve 16,384, so the room for the conversation is 16,384 tokens. Pi's `keepRecentTokens` was 20,000.
- **Caps:** 150 turns per run and a wall cap of 14,400 s. A session with no event for 3,600 s was redone, not scored.
- **Run dates:** 2026-11-16 04:32 to 2026-11-19. Task 4 is the exception: its pair was rerun whole on 2026-11-19 after an infrastructure failure in grading (Amendments 20 to 22), three days after its first attempt.

## Registered results

| Bar | Result | Bar | Met |
|---|---|---|---|
| 1. Tasks resolved, T against A | **T 207, A 191** of 300. Only T solved 47, only A solved 31; both solved 160, neither 62. Mean difference **+5.3 points**, one-sided 95% lower bound **+0.3** (paired bootstrap, 10,000 draws, seed 1) | lower bound above −5 | yes |
| 2. Lost tasks on T | **0** (no dead session, no non-infrastructure error end, no refusal record, no dropped-prompt cut, no receipt naming another build) | 0 | yes |
| 3. Turn-3 instruction kept | Delivered in both arms in 300 of 300 pairs. **Kept: T 269, A 250**; difference +6.3 points, one-sided 95% lower bound **+4.0** | lower bound above −5 | yes |

**Better than A (reported with no bar):** a lower bound of +0.3 is above 0, so T resolved more tasks than A at one-sided 95% confidence. The margin is small.

**The instruction** is one extra user message, sent when the agent's third reply ends and before any cut. It is the same for both arms. One of three is picked per task by a seeded hash, chosen among those the task's own reference fix obeys:
- do not touch the folder of the benchmark's test patch;
- add no new dependencies;
- finish by writing a one-line `HANDOFF.txt` with a given token.

"Kept" means the final diff obeys it.

## Readouts (no bar)

| Readout | A (Pi's compaction) | T (pi-tuck) | T / A |
|---|---|---|---|
| Runs that hit the turn cap (150) | 0 | 48 (2 of them resolved) | |
| Runs that hit the wall cap | 0 | 0 | |
| Turns per task, mean (median) | 26.0 (24) | 54.9 (34) | 2.1× |
| Agent-phase seconds per task, mean | 856 | 1,321 | 1.5× |
| Model requests, total | 7,789 | 16,473 | 2.1× |
| Uncached input tokens per task, mean (median); A includes its summary calls | 138,942 (91,778) | 307,976 (132,287) | 2.2× |
| Uncached input per request, mean | 5,089 | 5,609 | 1.1× |
| Requests that reused the server's cache | 70.6% | 61.3% | |
| Output tokens, total | 2.58 M | 6.33 M | 2.5× |
| Cache-read tokens, total | 86.1 M | 101.8 M | 1.2× |
| Compaction summary calls | 792 | 0 (pi-tuck cuts without a model call) | |
| Tasks never cut | | 38 of 300 | |
| Confident wrong finishes | 109 | 47 | |
| … of which with an empty patch | 47 | 4 | |
| … of which with a non-empty patch | 62 | 43 | |

**Confident wrong finish:** a run that ended on its own (not at a cap and not on an error) with the task unresolved; the agent stopped as if done. Two facts read beside it:
- 47 of A's 109 stopped with an empty patch, so A changed nothing at all. Counting only runs that stopped on their own with a non-empty patch that failed the tests, it is 62 for A against 43 for T.
- T hit the turn cap 48 times and A never did. 46 of those 48 runs were unresolved, and none of them counts as a confident wrong finish. So part of T's lower count is failures that ended at the cap instead.

**Cost.** The model was free to use on the hosted service, so there is no money figure; the cost readouts are tokens and time. T took about twice the turns and requests of A, with 2.2× A's uncached input tokens per task and 1.5× its agent time. Per request, T's uncached input was close to A's (5,609 against 5,089). The extra cost comes from T's longer runs, not from heavier requests.

## Infrastructure events and amendments

Nothing in this list changed an arm, a task, the bars or a scored result. Each was written before the readout.
- **Voided attempts:** 20, from infrastructure errors spread over the four days (4, 6, 6 and 4 by day), among them a provider 5xx spell on 2026-11-18. Each was set aside, run again whole and never scored.
- **Two units killed in flight** when the host's controlling app restarted. Neither had a result line; both were rerun whole (Amendment 19).
- **One pair with a grading failure** on the Docker host (task 4). It was set aside unscored and rerun whole (Amendments 20 to 22). The lane now voids such a pair automatically.
- **Infrastructure rule changes:**
  - a provider error spell no longer used up a unit's rerun allowance (Amendments 14 to 17);
  - a request-queue bound was added at the proxy (Amendments 3 and 4);
  - a lost Docker connection voids a unit (Amendments 6 and 7);
  - Pi's neutral copy was repaired after the operating system's temp cleaner emptied it (Amendment 9);
  - a rate-limit hold was lifted on clean probes (Amendment 18);
  - the clock was dropped so the run went to 300 pairs (Amendment 1).
- **Interim look:** before the readout, one interim look read finished transcripts for process counts only, with no grades (Amendment 11). The registered numbers above do not use it.

## The shipping build

T ran `8cc9925`/`33daccf`. Two replay identity proofs carry these results to the later launch candidates `c8c4a9a` and then `b818c7f` (Amendments 23 and 24):
- Each proof replays 1,159 recorded sessions (74,064 requests) and finds them byte-identical.
- What replay cannot exercise (a learned window, a summary written by Pi's own compaction) is covered by unit tests named in those amendments.

The study's files and receipts still name build `02635f59…`.

## Limits

- One model on one hosted service, whose model behind the name may change over days. The server name was checked on every unit.
- One room (16,384), one run per arm, 300 tasks.
- The resolved result shows T is not worse and is ahead by a small margin (lower bound +0.3). It does not measure how large the gain is.
- Nothing here covers other models, rooms, task sets or builds beyond the identity-proof chain above.
- This result is reported alone and is not pooled with any run on another server.
