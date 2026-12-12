"""How each pairs run ended: final_turn_kind of the last assistant message in its session.jsonl (last by file order), per arm, next to solved.

Kinds, tested in this order (spec of 2026-12-12):
  aborted    stopReason "aborted"
  error      stopReason "error"
  cap        stopReason "length" (any content)
  text       a "text" block with non-whitespace text, or a "toolCall" block (a run that ended on a call was stopped by the harness)
  no-action  anything else: no structured call and no text (empty or thinking only). Sub-flag call_in_thinking: a thinking block holds
             "<invoke", "<tool_call" or "<parameter name=".
  None       the file has no assistant message.

The kind is derived from the session file, so the runner needs no change and older runs get it too. An arm has ended when its folder
holds patch.diff (the driver writes it as soon as the agent loop returns) or RUN_DIR/results.jsonl has a row for it; any other arm is
counted as in flight and kept out of the kind counts. solved comes from the results row; an ended arm with no row (a diagnostic draw)
is ungraded.

Usage (from benchmark/): python -I analysis/final_turn_kind.py RUN_DIR... [--rows]
Prints one line per (run dir, arm):
  FTK <run> <arm> runs=N graded=N solved=N text=N no-action=N(cit=N) cap=N aborted=N error=N none=N inflight=N
Each kind count is followed by /U, the number of those graded runs that were not solved, when U > 0. --rows also prints one JSON line per run."""
import json
import sys
from pathlib import Path

KINDS = ("text", "no-action", "cap", "aborted", "error", None)
CALL_MARKERS = ("<invoke", "<tool_call", "<parameter name=")


def last_assistant(path):
    """Last assistant message by file order, and the number of lines that did not parse (a run killed mid-write)."""
    last, bad = None, 0
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            if not line.strip():
                continue
            try:
                e = json.loads(line)
            except ValueError:
                bad += 1
                continue
            m = e.get("message") if isinstance(e, dict) and e.get("type") == "message" else None
            if isinstance(m, dict) and m.get("role") == "assistant":
                last = m
    return last, bad


def kind_of(m):
    """(final_turn_kind, call_in_thinking) for one assistant message."""
    if m is None:
        return None, False
    stop = m.get("stopReason")
    if stop == "aborted":
        return "aborted", False
    if stop == "error":
        return "error", False
    if stop == "length":
        return "cap", False
    blocks = [b for b in (m.get("content") or []) if isinstance(b, dict)]
    if any(b.get("type") == "toolCall" for b in blocks) or any(b.get("type") == "text" and str(b.get("text") or "").strip() for b in blocks):
        return "text", False
    cit = any(b.get("type") == "thinking" and any(k in str(b.get("thinking") or "") for k in CALL_MARKERS) for b in blocks)
    return "no-action", cit


def classify(path):
    return kind_of(last_assistant(path)[0])


def graded(run_dir):
    """{(item, arm): resolved} from RUN_DIR/results.jsonl; the last row for an item wins. Arms copied from another folder are skipped."""
    out = {}
    f = Path(run_dir) / "results.jsonl"
    if not f.exists():
        return out
    for line in f.read_text().splitlines():
        try:
            r = json.loads(line)
        except ValueError:
            continue
        for arm, a in (r.get("arms") or {}).items():
            if arm == "A" and r.get("A_source"):
                continue
            for item in {r.get("id"), r.get("short")} - {None}:
                out[(item, arm)] = bool((a.get("grade") or {}).get("resolved"))
    return out


def rows(run_dir):
    run_dir = Path(run_dir)
    g = graded(run_dir)
    for s in sorted(run_dir.glob("*/*/session.jsonl")):
        item, arm = s.parent.parent.name, s.parent.name
        m, bad = last_assistant(s)
        kind, cit = kind_of(m)
        key = (item, arm)
        ended = key in g or (s.parent / "patch.diff").exists()
        yield {"run": run_dir.name, "item": item, "arm": arm, "inflight": not ended, "solved": g.get(key),
               "final_turn_kind": kind, "call_in_thinking": cit, "bad_lines": bad}


def ftk_lines(run_dir, rs=None):
    rs = list(rows(run_dir)) if rs is None else rs
    out = []
    for arm in sorted({r["arm"] for r in rs}):
        mine = [r for r in rs if r["arm"] == arm]
        done = [r for r in mine if not r["inflight"]]

        def n(k):
            hit = [r for r in done if r["final_turn_kind"] == k]
            u = sum(1 for r in hit if r["solved"] is False)
            return f"{len(hit)}" + (f"/{u}" if u else "")

        cit = sum(1 for r in done if r["call_in_thinking"])
        out.append(f"FTK {Path(run_dir).name} {arm} runs={len(done)} graded={sum(1 for r in done if r['solved'] is not None)} solved={sum(1 for r in done if r['solved'])} text={n('text')} "
                   f"no-action={n('no-action')}(cit={cit}) cap={n('cap')} aborted={n('aborted')} error={n('error')} none={n(None)} "
                   f"inflight={len(mine) - len(done)}")
    return out


def main(argv):
    show_rows = "--rows" in argv
    for d in [a for a in argv if a != "--rows"]:
        rs = list(rows(d))
        if show_rows:
            for r in rs:
                print(json.dumps(r))
        for line in ftk_lines(d, rs):
            print(line)


if __name__ == "__main__":
    main(sys.argv[1:])
