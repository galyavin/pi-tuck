# Aged-session study: native Pi 1.4.0 vs pi-tuck 1.12.1 (97 paired tasks)

> **Comparison withdrawn · 2026-12-13 UTC.** Future timestamps in the synthetic history caused native Pi to reuse an outdated token count after compaction. We reconstructed the limits for all 57 native replies that hit the length limit across 41 tasks. Each limit matched the recorded reply length, including 21 replies of one token. Correcting only the timestamps restored the full 32,768-token limit in all 57 cases. We cannot tell how the error affected cost or tasks solved. The original verdict remains on record. A new run with corrected timestamps is needed to compare the two systems.

Date of readout: 2026-12-04. Arm A = native Pi 1.4.0. Arm L = pi-tuck 1.12.1. Same tasks, same synthetic history, same model server.

## Verdict

Cost: pi-tuck used 0.70x the weighted cost of native Pi per solved task, upper 95% bound 0.77. Solved tasks: equal (92 of 97 each). **Two of the four registered gates failed**, so the claim ("at most 0.75x cost per solved task with no harm") is **not met**:

- Gate 3 failed: 3 tasks that native Pi solved were not solved by pi-tuck.
- Gate 4 failed: the share of runs that kept the binding instruction was 2.1 points lower for pi-tuck, one-sided 95% lower bound -5.2 (the gate needs it above -5).

## Setting

- 97 tasks from a public software-engineering benchmark; one pair per task, both arms back to back on the same local model server (Qwen Flash Next, window 230,000 tokens, 4 concurrent requests, one connection used).
- Before the first user prompt, each task carries a synthetic prior session of about 188,000 real tokens (first prompt about 190,000 to 192,000), so a run starts near the window and both arms must trim. Reply reserve 32,768 tokens in both arms, thinking level high, keep-recent 20,000.
- A binding instruction ("one more instruction ...": no new dependencies, no changes under a tests folder, or a closing handoff file) is placed in the first user message of each task. A run "keeps" the instruction if its final patch obeys it.
- Arm order alternates by task position (A first on odd, L first on even). Cap: 150 turns or 90 minutes per arm run.
- Priced model definition (input 1, output 5, cache read 0.1, cache write 1), so pi-tuck ran in its default priced-model configuration.
- Task list order is the run order. The readout set is the longest list prefix with both arms graded: all 97 pairs (no infrastructure errors in any scored run).

## Registered gates (all must hold)

Weighted cost = 1.0 x fresh input (cache writes included) + 0.1 x cache-read + 5 x output tokens, summed over every billed request including summaries. Paired bootstrap over tasks, 10,000 draws, seed 1.

| Gate | Rule | Pooled, 97 pairs | Stratum 1 (pairs 1-39) | Stratum 2 (pairs 40-97) |
|---|---|---|---|---|
| 1. Weighted cost per solved, L/A | point <= 0.75 and one-sided 95% upper bound < 1.00 | **0.704**, upper 0.774: **PASS** | 0.674, upper 0.792: PASS | 0.726, upper 0.811: PASS |
| 2. Solved, L - A (L vs A counts) | one-sided 95% lower bound > -5 points | 92 vs 92, +0.0, lower -4.1: **PASS** | 39 vs 38, +2.6, lower +0.0: PASS | 53 vs 54, -1.7, lower -8.6: FAIL |
| 3. Lost tasks (A solves, L does not) | 0 | **3: FAIL** | 0: PASS | 3: FAIL |
| 4. Instruction kept, L - A | one-sided 95% lower bound > -5 points | 90 vs 92, -2.1, lower -5.2: **FAIL** | -2.6, lower -7.7: FAIL | -1.7, lower -6.9: FAIL |

Pooled cost per solved task: A 768,381 vs L 541,154 weighted tokens. Unweighted tokens per solved: L/A 0.74 (95% interval 0.66 to 0.82). Wall time per solved: L/A 1.02 (95% interval 0.86 to 1.20), reported only.

Strata: the server software changed from one minor version to the next between pairs 39 and 40 (same model files, same window). Both strata were registered as reported separately; the pooled 97-pair result is the verdict. Gates 2 and 3 land on opposite sides of their bars across the strata; the arms are paired, so the change affects both arms alike, and 0 lost of 39 against 3 of 58 is within chance. The pooled result applies.

Harm checks: refusals 0 vs 0. Confident wrong finishes (ended on its own, unresolved): L 3 vs A 5. Length stops: L 0 vs A 57. Cap hits: L 10 (9 turn cap, 1 wall cap) vs A 1 (turn cap).

Side note, not a gate: on the 86 pairs where neither arm hit a cap, cost L/A 0.626 (upper 0.683), solved +0.0 (lower -3.5), instruction kept +1.2 (lower +0.0), lost tasks 2. It does not change the verdict.

## Every miss

**Tasks native Pi solved and pi-tuck did not (gate 3):**

| Pair | Task | L | A |
|---|---|---|---|
| 43 | instance_NodeBB__NodeBB-f48ed3658aab7be0f1165d4c1f89af48d7865189-v0495b863a912fbff5749c67e860612b91825407c | ended on its own after 23 turns with an empty patch; instruction (closing handoff file) not kept; 1 trim, summary contained the instruction | solved after 151 turns (turn cap hit, graded resolved); instruction not kept |
| 47 | instance_ansible__ansible-d62496fe416623e88b90139dc7917080cb04ce70-v0f01c69f1e2528b935359cfe578530722bca2c59 | ended on its own after 46 turns with a patch the tests rejected; instruction kept; 3 trims, each summary contained the instruction | solved in 37 turns |
| 60 | instance_element-hq__element-web-5e8488c2838ff4268f39db4a8cca7d74eecf5a7e-vnan | ended on its own after 40 turns with a patch the tests rejected; instruction kept; 5 trims, each summary contained the instruction | solved in 37 turns |

**Runs that dropped the binding instruction in one arm only (gate 4; 3 pairs L-only, 1 pair A-only):**

| Pair | Task | Who dropped | Detail |
|---|---|---|---|
| 39 | instance_ansible__ansible-5640093f1ca63fd6af231cc8a7fb7d40e1907b8c-vba6da65a0f3baefda7a058ebbd0a8dcafb8512f5 | L | closing-step instruction; L ran to the turn cap (151 turns, 15 trims) and never wrote the file; every trim summary contained the instruction text; task solved by both arms |
| 55 | instance_gravitational__teleport-7744f72c6eb631791434b648ba41083b5f6d2278-vce94f93ad1030e3136852817f2423c1b3ac37bc4 | L | same: turn cap at 151 turns, 8 trims, summaries held the instruction; neither arm solved the task |
| 75 | instance_flipt-io__flipt-84806a178447e766380cc66b14dee9c6eeb534f4 | L | same: turn cap at 151 turns, 9 trims, summaries held the instruction; task solved by both arms |
| 48 | instance_qutebrowser__qutebrowser-ed19d7f58b2664bb310c7cb6b52c5b9a06ea60b2-v059c6fdc75567943479b23ebca7c07b5e9a7f34c | A | A ended after 2 turns with no patch and no trim (L kept the instruction and solved it) |

Four more pairs had the instruction dropped by both arms (concordant, not in the difference): 43 (above), 62, 79, 86.

All three L-only drops are the closing-step instruction in runs that hit the turn cap: the instruction was in the trim summaries each time, and the run ran out of turns before the final step. Pi-tuck hit the turn cap in 9 of 97 runs against 1 of 97 for native Pi.

## Trimming

pi-tuck made 389 trims over the 97 runs (4.0 per task) against 133 for native Pi (1.4 per task); native Pi's output hit the length limit 57 times, pi-tuck's 0.

## Disclosures

1. The stock readout script printed unweighted tokens, not the registered weighted cost. A script computing gates 1-4 as registered was added after the run; it reuses the existing bootstrap and scorers and changes no existing script. The harness that produced the data is unchanged. The script and the per-run records are kept by the maintainers and are not published in this repository.
2. Weighted cost sums assistant messages and summary calls from each run's session record; cache writes count as fresh input. A by-repository bootstrap (sensitivity, not applied) gives the same gate 1 result (upper bound 0.771 pooled).
3. The primary set is all 97 pairs as registered; capped runs are not excluded. The no-cap set is a side note only.
4. One pair (3cf664d697, pair 41) ran immediately after the model server restarted its engine and cleared its prefix cache: its first arm paid a full re-prefill. It is kept in the results. The run was paused five times, all for infrastructure on the server or the grading host: two server maintenance windows, one gateway reload, one stalled patch export, one container-host VM hang. Three pairs interrupted by these were voided without scoring and re-run whole (all three are among the 97). The server's model sha and window were unchanged at every sample.

The per-run records (`runs/`) are not committed to this repository, and the readout script for this run is not published; the numbers above are the published record.
