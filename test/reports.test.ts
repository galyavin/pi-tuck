import { describe, expect, test } from "vitest";
import { extractBodies, isProse, reportsSection } from "../src/reports.js";

const PROSE = "The report is complete. All checks passed. The numbers below show the gain. This is a summary for the team. Please review it carefully. End of report.";
const CODE = "def f(x):\n    return x + 1\nclass A:\n    def m(self):\n        return self.x\nimport os\nprint(os.getcwd())";

describe("frozen prose rule", () => {
	test("prose body passes, code body fails", () => {
		expect(isProse(PROSE.repeat(3))).toBe(true);
		expect(isProse(CODE.repeat(4))).toBe(false);
	});
	test("short bodies are out", () => {
		expect(isProse("Short text.")).toBe(false);
	});
});

describe("body extraction", () => {
	test("heredoc body extracted", () => {
		const bodies = extractBodies("cat <<'EOF'\n" + PROSE.repeat(2) + "\nEOF");
		expect(bodies.some(isProse)).toBe(true);
	});
	test("quoted argument extracted", () => {
		const bodies = extractBodies(`telex send bob x 'subject' '${PROSE.repeat(2)}'`);
		expect(bodies.some(isProse)).toBe(true);
	});
	test("$VAR body resolved", () => {
		const bodies = extractBodies(`MSG='${PROSE.repeat(2)}'\ntelex send bob x 'subject' "$MSG"`);
		expect(bodies.some(isProse)).toBe(true);
	});
	test("send whose body is followed by a short quoted argument still qualifies", () => {
		const bodies = extractBodies(`telex send bob x '${PROSE.repeat(2)}' 'short'`);
		expect(bodies.some(isProse)).toBe(true);
	});
	test("send whose body sits in a variable qualifies", () => {
		const bodies = extractBodies(`BODY='${PROSE.repeat(2)}'\ntelex send bob x 'subject' 'short'`);
		expect(bodies.some(isProse)).toBe(true);
	});
	test("send with a body under 200 characters does not qualify", () => {
		const bodies = extractBodies(`telex send bob x 'Short body. Not enough.'`);
		expect(bodies.some(isProse)).toBe(false);
	});
});

const entry = (id: string, command: string) => ({
	type: "message", id, parentId: null, timestamp: "2026-12-24T00:00:00Z",
	message: { role: "assistant", content: [{ type: "toolCall", id: "c" + id, name: "bash", arguments: { command } }], timestamp: 0 },
} as any);

describe("reportsSection", () => {
	test("carries the whole command with its entry id", () => {
		const cmd = `telex send bob x 's' '${PROSE.repeat(2)}'`;
		const sec = reportsSection([entry("e1", cmd)], 1, new Set(), 250_000);
		expect(sec).toContain("Reports");
		expect(sec).toContain("e1");
		expect(sec).toContain("The report is complete");
	});
	test("no qualifying command, no section", () => {
		expect(reportsSection([entry("e1", "ls -la")], 1, new Set(), 250_000)).toBe("");
	});
	test("off below 128k window", () => {
		const cmd = `telex send bob x 's' '${PROSE.repeat(2)}'`;
		expect(reportsSection([entry("e1", cmd)], 1, new Set(), 64_000)).toBe("");
	});
	test("newest that does not fit whole gets a pointer, older smaller one still fills", () => {
		const big = `telex send bob x 's' '${PROSE.repeat(60)}'`;
		const small = `telex send bob x 's' '${PROSE.repeat(2)}'`;
		const sec = reportsSection([entry("old", small), entry("new", big)], 2, new Set(), 128_000);
		expect(sec).toContain("old");
		expect(sec).toContain("newest report not shown");
	});
});

describe("newest-first fill order", () => {
	test("room holds only the newest of three: newest carried, older two absent", () => {
		const mk = (tag: string) => `telex send bob x '${tag}' '${PROSE.repeat(30)}'`;
		const sec = reportsSection(
			[entry("oldest", mk("oldest")), entry("middle", mk("middle")), entry("newest", mk("newest"))],
			3, new Set(), 128_000);
		expect(sec).toContain("newest");
		expect(sec).not.toContain("middle");
		expect(sec).not.toContain("oldest");
	});
});
