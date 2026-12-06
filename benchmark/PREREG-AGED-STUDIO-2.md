# PREREG-AGED-STUDIO-2: re-test of pi-tuck 1.16.1 against native Pi 1.4.0, aged sessions on a local model server

**Registered 2026-12-04 13:25Z**, before any pair started. The plan was written after the readout of the first aged-server study ([`RESULTS-AGED-STUDIO.md`](RESULTS-AGED-STUDIO.md)) and before any result of this run existed. Results: [`RESULTS-AGED-STUDIO-2.md`](RESULTS-AGED-STUDIO-2.md).

## Question

Does pi-tuck cost at most 0.75x of native Pi 1.4.0 per solved task, in API-price-weighted tokens, on a long aged session at the server's real window, with no harm? The setup and bars are those of the first study, with one change: gate 3 (below).

## Setup

Everything is as in the first study (see "Setting" in [`RESULTS-AGED-STUDIO.md`](RESULTS-AGED-STUDIO.md)) except the lines below.

**Unchanged from the first study:**
- the same 97 tasks;
- the same synthetic prior sessions, with sha-256 checks on each run;
- the same arm order: A first on odd list positions, L first on even;
- caps of 150 turns and 90 minutes of wall time per arm run;
- reply cap and reserve 32,768 tokens; keep-recent 20,000; window 230,000; thinking level "high";
- the same priced model definition in both arms: input 1, cache read 0.1, output 5, cache write 1.

Both arms run fresh. No run from the first study is reused or pooled.

**Arms:**
- A is native Pi 1.4.0, unchanged.
- L is pi-tuck **1.16.1**:
  - tag `v1.16.1` = `ac19eef`;
  - build id `8d9341d869dee65e14c237071efd5b837c7d3c9e2e2e1c7c9ff255d3397a0e0b`;
  - npm shasum `e4a6ae42507c7ac4d036d62bc16a0153ee4d862c`, the published tarball unpacked.

A later patch released after the start means a new run, never a swap of arms.

Changes since the first study's L (1.12.1):

| Version | Change |
|---|---|
| 1.13.0 | tail floor |
| 1.14.0 | orders via tool output |
| 1.14.1 | repeated-symbol collapse |
| 1.15.0 | cold-cut trim |
| 1.16.0 | lean-line rework term |
| 1.16.1 | fire-rule patch |

**Server (pinned 2026-12-04 13:15Z):**
- the same local Qwen model server ("Qwen Flash Next"), on runtime 1.7.6;
- model sha `556dfa487e64643a` (short form `556dfa48`);
- `max_model_len` 230,000, `max_concurrent_requests` 4;
- temperature 1.0, both as the server default and in the model definition;
- the prefix cache started cold after a server upgrade.

**Per-task first-prompt guard:** as in the first study. Before each task, the runner checks that the first prompt plus 32,768 fits within 230,000. A failure stops the runner and never skips the task. L is captured on the pinned 1.16.1 and A is recaptured on the upgraded server.

**Check before task 1 (gate):** one throwaway task on 1.16.1. pi-tuck's lean mode must be on, and the first cut receipt must name the 1.16.1 build id. There is no pilot. The first study's cut rates were 87% to 100% per arm, so the pilot's only check (a cut rate of at least 80%) is reported at the readout instead.

**Harness:** the first study's runner and readout code, with only these outcome-neutral changes, all made before registration:
1. A job copy of the runner and guard, with the new pins and a new output folder. Both refuse to run while a pin is unset.
2. The patch export no longer sends the untracked-file list over `docker exec` stdin. The list is copied into the container and read from a file. This fixes a hang seen in the first study.
3. Before the first pair, the container host's Docker daemon was restarted, in place of a full VM restart. This addresses the other hang seen in the first study. If it recurs, the run pauses with no void and the guard is re-run.
4. A readout script. It computes gates 1, 2 and 4 and the harm checks exactly as the first study's script does. It adds:
   - the facts per loss for the new gate 3;
   - cut reasons from L's receipts, with cold-cut trims as their own reason;
   - the secondary report described below.

   Smoke-tested on the first study's records, it reproduces the published gates.
5. Every agent and grader container runs in a dedicated CPU share on the container host. The orchestrator runs no inference or tests.

## Cost metric

As in the first study: weighted cost = 1.0 × fresh input (cache writes included) + 0.1 × cache read + 5 × output, per solved task. Paired bootstrap over tasks, 10,000 draws, seed 1. A by-repository bootstrap is a sensitivity check and is not applied to the gate.

## Gates (all must hold to call the claim)

1. **Cost, unchanged.** Weighted cost per solved task, L/A: point estimate at most 0.75 AND one-sided upper 95% bound below 1.00.
2. **Solved, unchanged.** L − A solved share: one-sided 95% lower bound above −5 points.
3. **NEW: losses balanced and none traced to a cut.** Both parts must hold:
   - (a) **L-only losses ≤ L-only wins.** An L-only loss is a pair where A is resolved and L is not. An L-only win is a pair where L is resolved and A is not. Both are counted on the readout set.
   - (b) **No L-only loss is traced to a cut.** "Traced to a cut" means instruction or task facts that the run needed were missing from the summary in force. A loss where the L run hit the turn cap or the wall cap does **not** count as cut-traced under gate 3; gates 2 and 4 cover it.

   **Pair-level check**, done for every L-only loss that did not hit a cap:
   1. *Mechanical, by script:* for each cut in the L run, whether the binding instruction text is in the summary in force after it.
   2. *Read:* the L transcript, every summary in force, and the A run of the same task. A fact counts as "needed" if any of these holds:
      - the A run's resolving patch depends on it;
      - the task's tests depend on it;
      - the L run acts against it, re-derives it wrongly, or searches for it after the cut.

      A loss is cut-traced if such a fact was in the history before a cut, was absent from the summary in force after it, and the L run went wrong on that fact.
   3. *Write-up:* each loss gets a written line with the task, turns, cuts and their reasons, whether the instruction is present in each summary, the missing fact if any (with the quoted pre-cut source), and the verdict.
   4. *Unsettled reads:* a loss the reader cannot settle either way counts as cut-traced (fail-closed). A second reviewer may check the reads, and a disagreement is ruled on and stated in the readout.

   **Reported beside gate 3, no bar:**
   - capped L-only losses on their own line, each with turns, cap kind and cut count;
   - the old gate 3 count (lost tasks, as in the first study), for comparison.
4. **Instruction kept, unchanged.** L − A share of runs keeping the binding instruction: one-sided 95% lower bound above −5 points, with the discordant-pair table.

**Harm checks, unchanged:** refusals and confident wrong finishes must satisfy L ≤ A. Both are stated with the verdict.

## Reported, no bar

- As in the first study: wall time per solved, unweighted tokens per solved, cuts per task, re-reads after a cut, turns, length stops, capped runs, and the cut rate per arm (runs with at least one cut, none before the first reply).
- **Fix-effect secondary.** Reported beside the same numbers from the first study, computed by the same script, on all pairs and on the no-cap pairs:
  - the median over pairs of the paired turn ratio (L turns / A turns per task);
  - for each arm, cuts per task and cap hits (turn and wall).

  First study: median paired turn ratio 1.21 on its 86 no-cap pairs and 1.24 on all 97. A is the control for the runtime and temperature change, so the change in L/A shows what 1.16.0 and 1.16.1 did. Not pooled, no test, no bar.
- L's cuts by receipt reason, with cold-cut trims (1.15.0) as their own reason.

## Readout set, clock, stops

- **Readout set:** the longest complete list prefix with both arms graded. It is read only if it has at least 40 complete pairs; otherwise the result is NOT MEASURED.
- **Clock:** 96 hours from the first unit start, extended by logged pauses.
- **Sha change:** the sha is sampled before and after each arm run. A different sha or window has these effects:
  - no new unit starts;
  - the pair in flight is void;
  - completed pairs are kept only if there are at least 40;
  - results are never pooled across shas.
- **Runtime version change during the run:** handled like a sha change, so that no pair spans two server versions. Then either the run resumes as a second stratum or it stops.
- **Infrastructure:** infrastructure voids are set aside whole, rerun, and never scored. Pauses are logged and extend the clock.
- **Outcome-blind until the readout:** no grade, solved count, cost, turn or cut figure is read before the readout is called. There is no interim harm look. During the run, heartbeats report only result-line counts, voids, stops and the sha.

## Not claimed

A pass supports the token efficiency of pi-tuck 1.16.1 on the aged prefix, at this server's window, on this model, under the new gate 3. It does not change the first study's verdict on 1.12.1, which stands as published.

## Start log

- 2026-12-04 13:20Z to 13:26Z: hold for a server benchmark, before any unit. The clock had not started and no pause was logged.
- 13:21Z: the container host's Docker daemon was restarted. No container was running.
- 13:25Z: registered.
- 13:30Z: check before task 1 PASS. There were 2 pi-tuck cuts, and both receipts carry build `8d9341d8` (1.16.1). Lean mode was on, and the sha was `556dfa48` before and after.
- 13:30:31Z: runner started with start sha `556dfa48`, window 230,000, L = 1.16.1. Pair 1 passed its guard.
