# Aged-session re-test: native Pi 1.4.0 vs pi-tuck 1.16.1 (97 paired tasks)

> **Comparison withdrawn · 2026-12-13 UTC.** The synthetic history contained future timestamps. After the first compaction, native Pi reused an earlier token count and reduced the space available for replies. We reconstructed all 67 native replies that hit the length limit across 44 tasks. In every case the calculated limit matched the recorded reply length, including 22 replies of one token. Correcting only the timestamps in those same histories restored the full 32,768-token limit in all 67 cases. We cannot tell whether the error raised or lowered cost or how it affected the number of tasks solved. The original verdict below remains on record. A new run with corrected timestamps is needed to compare the two systems.

Date of readout: 2026-12-06. Arm A is native Pi 1.4.0 and arm L is pi-tuck 1.16.1 (`ac19eef`, build `8d9341d8`). Both arms ran the same tasks with the same synthetic history on the same local model server. The plan is [`PREREG-AGED-STUDIO-2.md`](PREREG-AGED-STUDIO-2.md), registered before the first pair.

## Verdict

**PASS.** All four registered gates and both harm checks hold. No bar was changed, no pair was rerun and no pair was dropped.

- **Cost:** pi-tuck used 0.689x the weighted cost of native Pi per solved task (upper 95% bound 0.758).
- **Solved:** pi-tuck solved 93 of 97 tasks and native Pi solved 90.

## Run

- 2026-12-04 13:30Z to 2026-12-06 08:52Z: all 97 pairs completed with both arms graded.
- Server: model sha `556dfa48` and window 230,000 on all 291 samples, on runtime 1.7.6.
- No voids, no runner stops and no pauses. Setting as in [`RESULTS-AGED-STUDIO.md`](RESULTS-AGED-STUDIO.md).

## 1. Harm gates

| Gate | Result | Bar | Verdict |
|---|---|---|---|
| 2. Solved, L − A | A 90/97, L 93/97: +3.1 points, one-sided 95% lower bound −1.0 | > −5 | PASS |
| 3(a). L-only losses ≤ L-only wins | 2 losses ≤ 5 wins | losses ≤ wins | PASS |
| 3(b). No L-only loss traced to a cut | 0 of 1 uncapped loss is cut-traced | 0 | PASS |
| 4. Instruction kept, L − A | −2.1 points, one-sided 95% lower bound −4.1 | > −5 | PASS |

**Gate 3, L-only losses:**

- **9ef5945b14** (`instance_element-hq__element-web-776ffa47641c7ec6d142ab4a47691c30ebf83c2e`). Uncapped, so it was read for 3(b). **Verdict: not cut-traced.**
  - L ran 75 turns with 4 cuts, all `tool-loop`. The binding instruction (no new dependencies) is in every summary in force, and both arms kept it.
  - L failed 1 of 50 tests: `SessionManagerTab › Sign out › does not render sign out other devices option when only one device`.
  - The needed fact comes from the task statement: "A 'Sign out all other sessions' item must be present only when at least one other session exists".
  - The fact was never missing from L's context:
    - cut 1 kept the task statement verbatim, because its kept range starts before it;
    - the summaries after cuts 2, 3 and 4 quote the rule verbatim.
  - L wrote the faulty line after cut 4: `hasOtherDevices = otherDeviceIds.length > 0 || !!onSignOutAllOtherDevices`. It quoted the rule in its own reasoning in the same turn.
  - So the cause is a logic error made while the fact was in force, not a missing fact. A resolved the task in 83 turns.
- **dc18fca2c2** (`instance_internetarchive__openlibrary-9bdfd29fac883e77dcbc4208cab28c06fd963ab2-v76304ecdb3a5954fcf13feb710e8c40fcf24b73c`). Capped, so it is not cut-traced under gate 3 and is reported only.
  - L hit the 150-turn cap at 151 turns, with 10 cuts, all `tool-loop`.
  - The instruction is in all 10 summaries, and both arms kept it.
  - A ran 94 turns.

**L-only wins:** 9a1098ef41, ad271a499b, 3cf664d697, 031d695a9f, 91412e9bd4.

**Reported beside gate 3, no bar:**
- Capped L-only losses: 1 (dc18fca2c2, above).
- Old gate 3 (lost tasks, as in the first study): 2, which would read FAIL under the old rule.

**Gate 4 discordant pairs:** A kept the instruction and L dropped it in 2 pairs, 701091a530 and 031d695a9f. Both were closing-step instructions. In both runs L hit the turn cap before the final step. L kept the instruction and A dropped it in 0 pairs.

## 2. Cost

| Gate | Result | Bar | Verdict |
|---|---|---|---|
| 1. Weighted cost per solved, L/A | 0.689; one-sided 95% upper bound 0.758; two-sided 95% interval 0.611 to 0.773 | point ≤ 0.75 and bound < 1.00 | PASS |

- Weighted cost per solved task: A 670,889 vs L 462,141. Weights: 1.0 × fresh input (cache writes included) + 0.1 × cache read + 5 × output.
- Total weighted cost: A 60,380,025 vs L 42,979,078.
- By-repository bootstrap (sensitivity, not applied): upper bound 0.771.

## 3. Stops, refusals, confident wrong

| Check | L | A | Verdict |
|---|---|---|---|
| Refusals | 0 | 0 | PASS (L ≤ A) |
| Confident wrong finishes | 3 | 7 | PASS (L ≤ A) |
| Died or refusal ends | 0 | 0 | — |
| Capped runs | 4 (turn cap) | 0 | reported |
| Length stops (reply cap hit) | 0 | 67 | reported |

The runner never stopped, and there were no voids or pauses.

## Reported, no bar

- **Cut rate** (runs with at least one cut): A 96/97, L 97/97. This replaces the dropped pilot check of at least 80%.
- **L cuts by receipt reason:** `tool-loop` 281, `run-end` 4. No receipt has a cold-cut reason.
- **A cuts:** Pi's compaction, 140.
- **Fix-effect secondary.** The first study's column (1.12.1) comes from the same script:

| | This run, all 97 | This run, 93 no-cap | First study, all 97 | First study, 86 no-cap |
|---|---|---|---|---|
| Median paired turn ratio, L/A | 1.12 | 1.06 | 1.24 | 1.21 |
| Cuts per task, A / L | 1.44 / 2.94 | 1.42 / 2.69 | 1.37 / 4.01 | 1.29 / 3.29 |
| Cap hits, L | 4 turn | 0 | 9 turn, 1 wall | 0 |

## One line per gate

Gate 1 cost PASS · Gate 2 solved PASS · Gate 3(a) losses ≤ wins PASS · Gate 3(b) no cut-traced loss PASS · Gate 4 instruction kept PASS · Harm (refusals, confident wrong) PASS.

## Not claimed

As in the plan: this result supports the token efficiency of pi-tuck 1.16.1 on the aged prefix, at this server's window, on this model, under the new gate 3. The first study's verdict on 1.12.1 stands as published.

The per-run records (`runs/`) are not committed to this repository, and the readout script for this run is not published. The numbers above are the published record.
