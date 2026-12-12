"""Live working-set check for one pi-tuck arm-run: is every file the agent wrote or edited in its task folder carried whole by a later cut?

Reads ARM_DIR/pi-sessions/*.jsonl (else ARM_DIR/session.jsonl) and ARM_DIR/patch.diff. Edited files: write/edit calls whose result is not an
error, made in the run itself (not in the aged prefix), whose path resolves inside the session folder (header cwd).
A file is due at a cut (compaction entry) when its last good touch before the cut came after the last user message before the cut and is not
still whole in the kept tail: pi-tuck does not offer a file whose touch result, or a later whole read's result, is at or after the cut's
firstKeptEntryId (src/working-set.ts).
Each edited file is then:
  carried    in details.workingSet.carried of at least one cut where it was due;
  excused    not in the final tree (absent from patch.diff's "+++ b/" files: deleted, so unreadable), or missing at a cut where the missing files
             number no more than offered - carried (files skipped as over the allowance; the session names only the carried ones);
  untested   never due (no cut after it in its user turn, or always in the kept tail);
  missing    anything else: FAIL.
Prints: WS-LIVE PASS|FAIL <set> <run> edited=N carried=N excused=N untested=N, then one line per excused or missing file. Exit 1 on FAIL.
--telex FROM TO[,TO...]: on FAIL, also send the line and the missing files by telex.
Usage (from benchmark/): python -I analysis/ws_live.py ARM_DIR [--set NAME] [--telex FROM TO[,TO...]]"""
import json
import posixpath
import subprocess
import sys
from pathlib import Path


def resolve(path, cwd):
    p = path[1:] if path.startswith("@") else path
    return posixpath.normpath(p if p.startswith("/") else posixpath.join(cwd, p))


def entries(arm):
    files = sorted((arm / "pi-sessions").glob("*.jsonl")) or [arm / "session.jsonl"]
    out = []
    for f in files:
        for line in f.read_text(errors="replace").splitlines():
            try:
                out.append(json.loads(line))
            except ValueError:
                pass
    return out


def final_files(arm):
    p = arm / "patch.diff"
    if not p.exists():
        return None
    return {line[6:] for line in p.read_text(errors="replace").splitlines() if line.startswith("+++ b/")}


def good(touch, results):
    return touch[1] in results and not results[touch[1]][1]


def check(arm):
    arm = Path(arm)
    es = entries(arm)
    cwd = next((e.get("cwd") for e in es if e.get("type") == "session"), None) or ""
    root = cwd.rstrip("/") + "/"
    pos = {e.get("id"): i for i, e in enumerate(es) if e.get("id")}
    results, touches, reads, cuts, last_user = {}, {}, {}, [], -1
    for i, e in enumerate(es):
        if e.get("type") == "message":
            m = e.get("message") or {}
            role = m.get("role")
            if role == "user":
                last_user = i
            elif role == "toolResult":
                results[m.get("toolCallId")] = (i, bool(m.get("isError")))
            elif role == "assistant":
                for b in m.get("content") or []:
                    if not isinstance(b, dict) or b.get("type") != "toolCall":
                        continue
                    args = b.get("arguments") if isinstance(b.get("arguments"), dict) else {}
                    path = args.get("path")
                    if not isinstance(path, str) or not path:
                        continue
                    k = resolve(path, cwd)
                    if b.get("name") in ("write", "edit") and not str(b.get("id", "")).startswith("call-aged-"):
                        touches.setdefault(k, []).append((i, b.get("id")))
                    elif b.get("name") == "read" and "offset" not in args and "limit" not in args:
                        reads.setdefault(k, []).append((i, b.get("id")))
        elif e.get("type") == "compaction":
            ws = (e.get("details") or {}).get("workingSet") or {}
            cuts.append({"at": i, "boundary": pos.get(e.get("firstKeptEntryId"), i), "user": last_user, "id": str(e.get("id")),
                         "carried": {resolve(p, cwd) for p in ws.get("carried", [])}, "offered": int(ws.get("offered", 0))})
    edited = sorted(k for k, ts in touches.items() if k.startswith(root) and any(good(t, results) for t in ts))
    due = {k: [] for k in edited}
    for c in cuts:
        for k in edited:
            before = [t for t in touches[k] if t[0] < c["at"] and good(t, results)]
            if not before or before[-1][0] < c["user"]:
                continue
            t = before[-1]
            in_tail = results[t[1]][0] >= c["boundary"] or any(
                r[0] > t[0] and r[1] in results and results[r[1]][0] >= c["boundary"] for r in reads.get(k, []))
            if not in_tail:
                due[k].append(c)
    final = final_files(arm)
    over = {c["id"] for c in cuts if sum(1 for k in edited if c in due[k] and k not in c["carried"]) > c["offered"] - len(c["carried"])}
    status = {}
    for k in edited:
        within = [c["id"] for c in due[k] if c["id"] not in over]
        if any(k in c["carried"] for c in due[k]):
            status[k] = ("carried", "")
        elif not due[k]:
            status[k] = ("untested", "")
        elif final is not None and k[len(root):] not in final:
            status[k] = ("excused", "not in patch.diff (deleted)")
        elif within:
            status[k] = ("excused", f"over the allowance (missing <= offered - carried at cut {within[0]})")
        else:
            status[k] = ("missing", "cuts " + ",".join(c["id"] for c in due[k]))
    return {"files": status, "root": root, "cuts": len(cuts)}


def report(arm, set_name):
    arm = Path(arm).resolve()
    r = check(arm)
    n = {s: sum(1 for v in r["files"].values() if v[0] == s) for s in ("carried", "excused", "untested", "missing")}
    verdict = "FAIL" if n["missing"] else "PASS"
    run = f"{arm.parent.parent.name}/{arm.parent.name}/{arm.name}"
    lines = [f"WS-LIVE {verdict} {set_name} {run} edited={len(r['files'])} carried={n['carried']} excused={n['excused']} untested={n['untested']}"]
    for k, (s, why) in sorted(r["files"].items()):
        if s in ("excused", "missing"):
            lines.append(f"  {s} {k[len(r['root']):]} {why}")
    return verdict, run, lines, [k[len(r["root"]):] for k, v in sorted(r["files"].items()) if v[0] == "missing"]


def main(argv):
    opt = lambda name, n: argv[argv.index(name) + 1:argv.index(name) + 1 + n] if name in argv else None
    set_name = (opt("--set", 1) or ["-"])[0]
    tx = opt("--telex", 2)
    taken = {i for name, n in (("--set", 1), ("--telex", 2)) if name in argv for i in range(argv.index(name), argv.index(name) + 1 + n)}
    args = [a for i, a in enumerate(argv) if i not in taken]
    verdict, run, lines, missing = report(args[0], set_name)
    print("\n".join(lines))
    if verdict == "FAIL" and tx:
        body = f"{lines[0]}. Halt the set (no more L runs). Edited, never carried: {', '.join(missing)}"
        for to in tx[1].split(","):
            subprocess.run(["telex", "send", tx[0], to, f"WS-LIVE FAIL {set_name} {run}", body], capture_output=True, timeout=60)
    return 1 if verdict == "FAIL" else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
