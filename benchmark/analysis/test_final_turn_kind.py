"""Test of analysis/final_turn_kind.py.
Fake sessions: each rule, the order of the tests, last by file order, a cut last line, the ended/in-flight rule and the FTK line.
Recorded sessions (skipped when runs/pro/pairs-1211 is not on this machine): the nine non-text endings in the reference count of 12-12, and the
per-arm counts over the 162 arms that had ended by 2026-12-12 00:00:52Z (when the reference count was taken).
Run: python -I analysis/test_final_turn_kind.py"""
import datetime
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import final_turn_kind as F

RUNS = Path(__file__).resolve().parent.parent / "runs/pro/pairs-1211"


def msg(stop, *blocks):
    return {"type": "message", "message": {"role": "assistant", "stopReason": stop, "content": list(blocks)}}


def thinking(t):
    return {"type": "thinking", "thinking": t}


def text(t):
    return {"type": "text", "text": t}


CALL = {"type": "toolCall", "id": "c1", "name": "read", "arguments": {"path": "a.go"}}
USER = {"type": "message", "message": {"role": "user", "content": [text("go on")]}}


def write(path: Path, entries, tail=""):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(e) + "\n" for e in entries) + tail)
    return path


class Rules(unittest.TestCase):
    def kind(self, *entries, tail=""):
        with tempfile.TemporaryDirectory() as d:
            return F.classify(write(Path(d) / "s.jsonl", entries, tail))

    def test_each_kind(self):
        self.assertEqual(self.kind(msg("aborted")), ("aborted", False))
        self.assertEqual(self.kind(msg("error")), ("error", False))
        self.assertEqual(self.kind(msg("length", thinking("x" * 50))), ("cap", False))
        self.assertEqual(self.kind(msg("stop", text("Done."))), ("text", False))
        self.assertEqual(self.kind(msg("toolUse", thinking("plan"), CALL)), ("text", False))
        self.assertEqual(self.kind(msg("stop", thinking("all done"))), ("no-action", False))
        self.assertEqual(self.kind(msg("stop")), ("no-action", False))
        self.assertEqual(self.kind(USER), (None, False))

    def test_order(self):
        self.assertEqual(self.kind(msg("length", text("half an answer"))), ("cap", False))
        self.assertEqual(self.kind(msg("aborted", CALL)), ("aborted", False))
        self.assertEqual(self.kind(msg("error", text("x"))), ("error", False))
        self.assertEqual(self.kind(msg("length", thinking('<invoke name="read">'))), ("cap", False))

    def test_whitespace_text_is_no_action(self):
        self.assertEqual(self.kind(msg("stop", text(" \n\t"), thinking("hm"))), ("no-action", False))

    def test_call_in_thinking(self):
        for t in ('<invoke name="read">', "<tool_call>{}", '<parameter name="path">a</parameter>'):
            self.assertEqual(self.kind(msg("stop", thinking("I will read it. " + t))), ("no-action", True), t)
        self.assertEqual(self.kind(msg("toolUse", thinking('<invoke name="read">'), CALL)), ("text", False))

    def test_last_by_file_order(self):
        self.assertEqual(self.kind(msg("stop", thinking("x")), USER, msg("stop", text("ok")), USER), ("text", False))
        self.assertEqual(self.kind(msg("stop", text("ok")), USER, msg("stop", thinking("x"))), ("no-action", False))

    def test_cut_last_line(self):
        with tempfile.TemporaryDirectory() as d:
            p = write(Path(d) / "s.jsonl", [msg("stop", text("ok"))], tail='{"type": "message", "mess')
            m, bad = F.last_assistant(p)
            self.assertEqual((F.kind_of(m), bad), (("text", False), 1))


class RunDir(unittest.TestCase):
    def test_rows_and_line(self):
        with tempfile.TemporaryDirectory() as d:
            run = Path(d) / "night"
            write(run / "aaa/L/session.jsonl", [msg("stop", thinking("x"))])
            (run / "aaa/L/patch.diff").write_text("")
            write(run / "aaa/A/session.jsonl", [msg("stop", text("done"))])
            write(run / "bbb/L/session.jsonl", [msg("toolUse", CALL)])                       # no patch.diff, no row: in flight
            write(run / "ccc-L2/L/session.jsonl", [msg("length", thinking("x"))])           # ended, no row: ungraded
            (run / "ccc-L2/L/patch.diff").write_text("")
            write(run / "ddd/A/session.jsonl", [msg("stop", text("x"))])                    # A copied in from another folder: not graded here
            (run / "ddd/A/patch.diff").write_text("")
            (run / "results.jsonl").write_text(
                json.dumps({"id": "aaa", "short": "aaa", "arms": {"L": {"grade": {"resolved": False}}, "A": {"grade": {"resolved": True}}}}) + "\n"
                + json.dumps({"short": "ddd", "A_source": "elsewhere", "arms": {"A": {"grade": {"resolved": True}}}}) + "\n")
            rows = {(r["item"], r["arm"]): r for r in F.rows(run)}
            self.assertEqual({k: (r["inflight"], r["solved"], r["final_turn_kind"]) for k, r in rows.items()}, {
                ("aaa", "L"): (False, False, "no-action"), ("aaa", "A"): (False, True, "text"), ("bbb", "L"): (True, None, "text"),
                ("ccc-L2", "L"): (False, None, "cap"), ("ddd", "A"): (False, None, "text")})
            self.assertEqual(F.ftk_lines(run), [
                "FTK night A runs=2 graded=1 solved=1 text=2 no-action=0(cit=0) cap=0 aborted=0 error=0 none=0 inflight=0",
                "FTK night L runs=2 graded=1 solved=0 text=0 no-action=1/1(cit=0) cap=1 aborted=0 error=0 none=0 inflight=1"])


SNAPSHOT = datetime.datetime(2026, 12, 12, 0, 0, 52, tzinfo=datetime.timezone.utc).timestamp()
NAMED = {   # the reference count of 12-12: every non-text ending in the corpus
    "final-1180/14e7a9a3e0-A3/A": ("aborted", False), "final-1180/14e7a9a3e0-L5/L": ("no-action", True),
    "final-1180/17777523d1/L": ("no-action", False), "final-1180/bab7b7dc49/L": ("no-action", False),
    "studio-1172/8d2f165901/L": ("aborted", False), "studio-1173/11c10b9e51-A4/A": ("cap", False),
    "studio-1173/14e7a9a3e0-A2/A": ("error", False), "studio/8d2f165901/L": ("aborted", False),
    "studio/f5f97000a7/A": ("no-action", False)}


@unittest.skipUnless(RUNS.is_dir(), "recorded pairs-1211 sessions are not on this machine")
class Recorded(unittest.TestCase):
    def test_named_endings(self):
        for arm_dir, want in NAMED.items():
            self.assertEqual(F.classify(RUNS / arm_dir / "session.jsonl"), want, arm_dir)

    def test_reference_counts(self):
        count, total = {}, 0
        for run in sorted(p for p in RUNS.iterdir() if p.is_dir()):
            for r in F.rows(run):
                patch = run / r["item"] / r["arm"] / "patch.diff"
                if r["inflight"] or not patch.exists() or patch.stat().st_mtime > SNAPSHOT:
                    continue
                total += 1
                k = (r["arm"], r["final_turn_kind"], r["call_in_thinking"])
                count[k] = count.get(k, 0) + 1
        self.assertEqual(total, 162)
        self.assertEqual(count, {("L", "text", False): 112, ("L", "no-action", False): 2, ("L", "no-action", True): 1, ("L", "aborted", False): 2,
                                 ("A", "text", False): 41, ("A", "no-action", False): 1, ("A", "cap", False): 1, ("A", "aborted", False): 1,
                                 ("A", "error", False): 1})


if __name__ == "__main__":
    unittest.main()
