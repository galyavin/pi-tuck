# pi-tuck on a long local-model run: facts from one session family

Setup: three Pi builder sessions (builder, builder2, builder3) on a local model (mac-studio), 2026-11-28 02:55Z to 2026-12-01 02:35Z (about 72 hours, still running). The model's window was 272,000 tokens until 2026-11-30 00:38Z and 230,000 after; the model weights changed once in that span. One session restarted into a new session file on 2026-11-29 23:27Z (labelled builder1 in the numbers). All numbers come from the session files by script, cutoff 2026-12-01 02:35:43Z.

Task: long computational research runs; the agents write and run C++ programs and check results with an independent checker.

**Volume.** 4,877 model requests on the local model. Tokens: 6.88M fresh input, 555.6M cache reads, 3.30M output. Largest context seen: 239,226 (the prompt size the server reported for a request). The cut sizes below are different numbers: the token count recorded in each cut entry, an estimate made at cut time, so a few exceed that largest reported prompt.

**Versions.** pi-tuck 1.10.2 (build 40fe96e6, 286 requests), 1.10.3 (b7162b2a, 847), 1.10.5 (092a7cfa, 1,275), 1.11.1 (952cfaf4, 2,469; first cut seen 2026-11-29 21:07Z).

**Cuts: 23, before → after tokens** (by session label)
- builder: 235,312→19,934; 203,161→19,949; 169,063→1,122; 219,116→19,752; 234,423→19,953; 234,971→19,925.
- builder1: 197,994→19,818; 198,321→19,917; 195,516→19,860.
- builder2: 240,618→19,911; 238,782→19,950; 193,929→19,921; 196,416→19,939; 198,563→19,801; 195,788→19,849.
- builder3: 240,599→19,977; 239,377→19,853; 194,506→19,814; 197,527→19,974; 197,399→19,977; 193,572→19,983; 197,688→19,979; 197,890→19,960.
- Cuts fire at the hard line: window minus reply room (239,232 at the 272,000 window and 197,232 at 230,000 with a 32,768 reserve, which 18 of the 23 cuts used; the other 5, all on builder, used 69,632 or 36,864). The 1,122 result (third builder cut) was a recovery cut after a length stop. The other 22 cuts landed between 19,752 and 19,983 tokens.
- Checks after each cut, by script over the next 30 requests: length stops, repeated tool calls, error stops, and predicted versus actual post-cut size. Predicted over actual ran 0.86 to 1.02 on 21 of 23 cuts; the other two were 1.12 (the recovery cut) and 1.39 (INC-001 and INC-003 below).
- Reviews: 14 of the 23 cuts got a separate written review (the 9 flagged cuts up to 2026-11-29 21:07Z, plus 5 later flagged cuts); all 14 were judged OK or noted except the third cut, which is the incident below. The other 9 passed the script checks only: 7 had no flag, and 2 were flagged for re-reads (one also for correction-factor drift) and judged from those checks alone. Every cut kept the task going; re-reading files after a cut was common (0 to 56 re-reads in the next 30 requests) and cost time, not work.

**Length stops: 6, all on builder, none on 1.10.5 or later.** They ran on 1.10.2 and 1.10.3, with a 65,536-token reply cap. Each time the model spent its whole reply budget thinking and wrote no answer: 65,536 tokens (stops 1, 2, 4, 5 and 6) and 50,682 tokens (stop 3, a repetition loop). Pi's "act now" turn recovered stops 1 and 2; after stop 4 it failed twice more (stops 5 and 6), about 18 minutes lost in all. Since the cap became 32,768 (from 2026-11-28 20:59Z) all builders together have had 0 length stops in 4,273 requests.

**Incidents and classification**
- INC-005 (high, pi-tuck): the cut after stop 3 shrank 169k to 1,122 tokens and dropped the working state; the agent re-read files to recover. No cut since has dropped below 19.7k tokens (22 cuts).
- INC-002 (medium, pi-tuck): a pending task that arrived only in a tool result was not in the summary. Reclassified as a risk, not an occurrence.
- INC-001 (low, observation): the token-count correction factor rises with context (1.10 to 1.55).
- INC-003 (low): post-cut size looked 2× the 20k target; closed as a units effect (target excludes system prompt and tools).
- INC-004 (low): the re-read counter missed shell reads; fixed.
- Model behaviour, not pi-tuck: the five 65,536 stops; two repeated-tool-call loops (one 25+ minutes in builder, no work lost); one runaway inline decoder that filled the disk on 2026-11-30 and was killed by the kernel; 31 error stops (server maintenance and request timeouts), none tied to a cut.
