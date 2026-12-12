"""Test of analysis/ws_live.py.
Fake runs: carried, the kept-tail exemption, a user message between edit and cut, the allowance bound, a deleted file, an error result, an
aged-prefix call and a file outside the task folder. Recorded runs (skipped when runs/pro/pairs-1211 is not on this machine): one known FAIL,
one PASS with deleted scratch files excused, one PASS with carried files.
Run: python -I analysis/test_ws_live.py"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ws_live as W

RUNS = Path(__file__).resolve().parent.parent / "runs/pro/pairs-1211"
CWD = "/w/t"


class Session:
    def __init__(self):
        self.rows = [{"type": "session", "id": "h", "cwd": CWD}]

    def add(self, e):
        e.setdefault("id", f"e{len(self.rows)}")
        self.rows.append(e)
        return e["id"]

    def user(self):
        return self.add({"type": "message", "message": {"role": "user", "content": [{"type": "text", "text": "go"}]}})

    def call(self, name, path, cid, error=False, **extra):
        self.add({"type": "message", "message": {"role": "assistant", "stopReason": "toolUse",
                                                 "content": [{"type": "toolCall", "id": cid, "name": name, "arguments": {"path": path, **extra}}]}})
        return self.add({"type": "message", "message": {"role": "toolResult", "toolCallId": cid, "isError": error, "content": []}})

    def cut(self, kept_from, carried=(), offered=None):
        ws = {"carried": list(carried), "offered": len(carried) if offered is None else offered, "rejected": 0}
        return self.add({"type": "compaction", "firstKeptEntryId": kept_from, "details": {"workingSet": ws}})

    def run(self, final=("a.py", "b.py", "c.py")):
        d = Path(tempfile.mkdtemp()) / "set" / "item" / "L"
        (d / "pi-sessions").mkdir(parents=True)
        (d / "pi-sessions" / "s.jsonl").write_text("".join(json.dumps(r) + "\n" for r in self.rows))
        (d / "patch.diff").write_text("".join(f"+++ b/{f}\n" for f in final))
        return d


def statuses(d):
    return {k[len(CWD) + 1:] if k.startswith(CWD + "/") else k: v[0] for k, v in W.check(d)["files"].items()}


class Fake(unittest.TestCase):
    def test_carried_and_tail(self):
        s = Session(); s.user()
        s.call("edit", "a.py", "c1"); s.call("write", f"{CWD}/b.py", "c2")
        tail = s.call("edit", "c.py", "c3")          # result kept in the tail: not offered by pi-tuck
        s.cut(tail, carried=[f"{CWD}/a.py"])
        self.assertEqual(statuses(s.run()), {"a.py": "carried", "b.py": "missing", "c.py": "untested"})
        self.assertEqual(W.report(s.run(), "x")[0], "FAIL")

    def test_whole_read_in_tail_and_partial_read(self):
        s = Session(); s.user()
        s.call("edit", "a.py", "c1"); s.call("edit", "b.py", "c2")
        r = s.call("read", "a.py", "r1"); s.call("read", "b.py", "r2", offset=10)
        s.cut(r)
        self.assertEqual(statuses(s.run()), {"a.py": "untested", "b.py": "missing"})

    def test_user_message_between(self):
        s = Session(); s.user()
        s.call("edit", "a.py", "c1"); s.user(); x = s.call("read", "z.txt", "r1")
        s.cut(x)
        self.assertEqual(statuses(s.run()), {"a.py": "untested"})

    def test_allowance_bound(self):
        s = Session(); s.user()
        s.call("edit", "a.py", "c1"); s.call("edit", "b.py", "c2"); s.call("edit", "c.py", "c3"); x = s.call("read", "z.txt", "r1")
        s.cut(x, carried=[f"{CWD}/a.py"], offered=3)   # 2 skipped, 2 missing: excused
        self.assertEqual(statuses(s.run()), {"a.py": "carried", "b.py": "excused", "c.py": "excused"})
        s = Session(); s.user()
        s.call("edit", "a.py", "c1"); s.call("edit", "b.py", "c2"); s.call("edit", "c.py", "c3"); x = s.call("read", "z.txt", "r1")
        s.cut(x, carried=[f"{CWD}/a.py"], offered=2)   # 1 skipped, 2 missing: both listed
        self.assertEqual(statuses(s.run()), {"a.py": "carried", "b.py": "missing", "c.py": "missing"})

    def test_carried_by_a_later_cut_wins(self):
        s = Session(); s.user()
        s.call("edit", "a.py", "c1"); x = s.call("read", "z.txt", "r1"); s.cut(x)
        y = s.call("read", "z.txt", "r2"); s.cut(y, carried=["a.py"])
        self.assertEqual(statuses(s.run()), {"a.py": "carried"})

    def test_excluded_and_deleted(self):
        s = Session(); s.user()
        s.call("edit", "a.py", "c1", error=True); s.call("write", "/tmp/x.py", "c2"); s.call("write", "b.py", "call-aged-1")
        s.call("write", "gone.py", "c3"); x = s.call("read", "z.txt", "r1")
        s.cut(x)
        self.assertEqual(statuses(s.run()), {"gone.py": "excused"})

    def test_line_and_exit(self):
        s = Session(); s.user()
        s.call("edit", "a.py", "c1"); x = s.call("read", "z.txt", "r1"); s.cut(x, carried=["a.py"])
        d = s.run()
        self.assertEqual(W.report(d, "set7")[2][0], "WS-LIVE PASS set7 set/item/L edited=1 carried=1 excused=0 untested=0")
        self.assertEqual(W.main([str(d), "--set", "set7"]), 0)


@unittest.skipUnless(RUNS.is_dir(), "recorded pairs-1211 sessions are not on this machine")
class Recorded(unittest.TestCase):
    def test_known_fail(self):
        verdict, _, lines, missing = W.report(RUNS / "final-1180/79722400ff/L", "rec")
        self.assertEqual((verdict, missing), ("FAIL", ["build/testing/integration/readonly/testdata/default.yaml",
                                                       "build/testing/integration/readonly/testdata/production.yaml"]))

    def test_deleted_scratch_excused(self):
        r = W.check(RUNS / "studio-1173/4d4d2e21b7/L")["files"]
        self.assertEqual(sorted(k.rsplit("/", 1)[1] for k, v in r.items() if v == ("excused", "not in patch.diff (deleted)")),
                         ["DeviceListenerVerify-test.ts", "jest.verify.config.js"])
        self.assertEqual(W.report(RUNS / "studio-1173/4d4d2e21b7/L", "rec")[0], "PASS")

    def test_carried_pass(self):
        verdict, _, lines, _ = W.report(RUNS / "studio-1173/11c10b9e51/L", "rec")
        self.assertEqual(verdict, "PASS")
        self.assertNotIn("carried=0", lines[0])


if __name__ == "__main__":
    unittest.main()
