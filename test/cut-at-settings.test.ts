import { test, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { DEFAULT_CUT_AT } from '../src/budget';

// Record the options and startup warnings from the extension entry point.
const state = vi.hoisted(() => ({ options: [] as { cutAt?: number }[], footers: 0, runPolicies: 0, showCost: undefined as boolean | undefined, ask: undefined as boolean | undefined }));
vi.mock('../src/footer', () => ({ installFooter: vi.fn((_pi: unknown, _cut: unknown, showCost?: boolean) => { state.footers++; state.showCost = showCost; }) }));
vi.mock('../src/config-check', () => ({ installConfigCheck: vi.fn((_pi: unknown, deps: { ask?: boolean }) => { state.ask = deps.ask; }) }));
vi.mock('../src/run-policy', () => ({ installRunPolicy: vi.fn(() => { state.runPolicies++; }) }));
vi.mock('../src/compaction', () => ({
	installCompaction: vi.fn(async (_pi: unknown, options: { cutAt?: number }) => { state.options.push(options); return {}; }),
}));

async function load(file: string | undefined) {
	const agentDir = mkdtempSync(join(tmpdir(), 'pi-tuck-settings-'));
	const path = join(agentDir, 'pi-tuck.json');
	if (file !== undefined) writeFileSync(path, file);
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
		const pi = { on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { handlers.set(name, [...(handlers.get(name) ?? []), handler]); } } as unknown as ExtensionAPI;
		state.options.length = 0; state.footers = 0; state.runPolicies = 0;
		const { default: extension } = await import('../index');
		await extension(pi);
		expect(state.options).toHaveLength(1);
		const notices: { message: string; level: string }[] = [];
		// The legacy setting must have no effect on startup or operator notices.
		const ctx = { hasUI: true, cwd: join(agentDir, 'project'), ui: { notify: (message: string, level: string) => { notices.push({ message, level }); } } } as unknown as ExtensionContext;
		for (const handler of handlers.get('session_start') ?? []) await handler({}, ctx);
		return { cutAt: state.options[0]!.cutAt, notices, path, footers: state.footers, runPolicies: state.runPolicies };
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(agentDir, { recursive: true, force: true });
	}
}

test('without a settings file the cut point is not set and nothing is reported', async () => {
	const r = await load(undefined);
	expect(r.cutAt).toBeUndefined();
	expect(r.cutAt ?? DEFAULT_CUT_AT).toBe(1);
	expect(r.notices.filter(n => n.level === 'warning')).toEqual([]);
});

for (const [file, cutAt] of [['{"cutAt": 1}', 1], ['{"cutAt": 0.6}', 0.6], ['{"cutAt": 0.0001}', 0.0001], ['{"cutAt": 0.6, "semanticRecall": true}', 0.6], ['{"semanticRecall": true}', undefined], ['{}', undefined]] as const)
test(`${file}: the cut point is passed on and nothing is reported`, async () => {
	const r = await load(file);
	expect(r.cutAt).toBe(cutAt);
	expect(r.notices.filter(n => n.level === 'warning')).toEqual([]);
});

test('with the legacy setting false the cut point still applies', async () => {
	const r = await load('{"semanticRecall": false, "cutAt": 0.6}');
	expect(r.cutAt).toBe(0.6);
	expect(r.notices).toEqual([]);
});

for (const bad of ['0', '-0.5', '1.01', '2', '"0.6"', 'null', 'true', '[0.6]', '{}', '"fast"'])
test(`{"cutAt": ${bad}}: reports an invalid cut point and uses defaults`, async () => {
	const r = await load(`{"cutAt": ${bad}}`);
	expect(r.cutAt).toBeUndefined();
	const warnings = r.notices.filter(n => n.level === 'warning');
	expect(warnings).toHaveLength(1);
	expect(warnings[0]!.message).toBe(`pi-tuck: ${r.path} should be a JSON object like {"cutAt": 0.8}, with cutAt a number above 0 and at most 1; using the default cut point.`);
});

test('malformed JSON and invalid cutAt use the original settings warning and defaults', async () => {
	for (const file of ['{"cutAt": 0, "semanticRecall": false}', 'not json', '[]x']) {
		const r = await load(file);
		expect(r.cutAt, file).toBeUndefined();
		const warnings = r.notices.filter(n => n.level === 'warning');
		expect(warnings, file).toHaveLength(1);
		expect(warnings[0]!.message, file).toContain(`pi-tuck: ${r.path} should be a JSON object`);
		expect(warnings[0]!.message, file).toContain('using the default');
	}
});

test.each([
	['cacheSensitiveModels', ['missing-provider']],
	['llamaContinuation', { model: 'local/llama', extraTokens: 4096, deadlineMs: 0 }],
] as const)('an invalid %s leaves the valid cut point active', async (key, value) => {
	const r = await load(JSON.stringify({ cutAt: 0.8, [key]: value }));
	expect(r.cutAt).toBe(0.8);
	expect(r.notices).toEqual([{ level: 'warning', message: expect.stringContaining(`${r.path} ${key}`) }]);
});

for (const value of [true, false, null, 0, "no", [], { enabled: true }])
	test(`legacy semanticRecall ${JSON.stringify(value)} is ignored without warnings`, async () => {
		const r = await load(JSON.stringify({ semanticRecall: value, cutAt: 0.6 }));
		expect(r.cutAt).toBe(0.6);
		expect(r.notices).toEqual([]);
	});

test('the footer is on by default; {"footer": false} turns it off; anything else warns and keeps it', async () => {
	expect((await load(undefined)).footers).toBe(1);
	expect((await load('{"footer": true}')).footers).toBe(1);
	const off = await load('{"footer": false, "cutAt": 0.6}');
	expect(off.footers).toBe(0);
	expect(off.cutAt).toBe(0.6);
	expect(off.notices).toEqual([]);
	const bad = await load('{"footer": "off"}');
	expect(bad.footers).toBe(1);
	expect(bad.notices.map(n => n.message)).toEqual([`pi-tuck: ${bad.path} footer must be true or false; showing pi-tuck's footer.`]);
});

test('the cost is hidden by default; {"showCost": true} shows it; anything else warns and keeps it hidden', async () => {
	await load(undefined);
	expect(state.showCost).toBe(false);
	await load('{"showCost": true}');
	expect(state.showCost).toBe(true);
	await load('{"showCost": false}');
	expect(state.showCost).toBe(false);
	const bad = await load('{"showCost": "yes"}');
	expect(state.showCost).toBe(false);
	expect(bad.notices.map(n => n.message)).toEqual([`pi-tuck: ${bad.path} showCost must be true or false; the cost stays hidden.`]);
});

test('the soft deadline is on by default; {"softJobs": false} turns it off; anything else warns and keeps it', async () => {
	expect((await load(undefined)).runPolicies).toBe(1);
	expect((await load('{"softJobs": true}')).runPolicies).toBe(1);
	const off = await load('{"softJobs": false, "cutAt": 0.6}');
	expect(off.runPolicies).toBe(0);
	expect(off.cutAt).toBe(0.6);
	expect(off.notices).toEqual([]);
	const bad = await load('{"softJobs": "off"}');
	expect(bad.runPolicies).toBe(1);
	expect(bad.notices.map(n => n.message)).toEqual([`pi-tuck: ${bad.path} softJobs must be true or false; the soft deadline stays on.`]);
});

test('the models.json questions are on by default; {"modelCheck": false} turns them off; anything else warns and keeps them', async () => {
	await load(undefined);
	expect(state.ask).toBe(true);
	await load('{"modelCheck": false}');
	expect(state.ask).toBe(false);
	const bad = await load('{"modelCheck": "never"}');
	expect(state.ask).toBe(true);
	expect(bad.notices.map(n => n.message)).toEqual([`pi-tuck: ${bad.path} modelCheck must be true or false; the models.json questions stay on.`]);
});
