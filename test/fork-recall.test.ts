import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { SessionManager, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { installCompaction } from '../src/compaction';
import { call, cut, reply, say, steps } from './fork-fixture';

type Manager = SessionManager;
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'pi-d9-')); dirs.push(dir); return dir; };
// A temp agent dir: no session or setting of this file can reach the user's Pi folder.
beforeAll(() => { vi.stubEnv('PI_CODING_AGENT_DIR', tempDir()); });
afterAll(() => { vi.unstubAllEnvs(); });

const PROMPT = 'Work on the ledger. Only follow the most recent value.\nRun: orders get';
/** Abandoned sibling messages before BLUE and GREEN, so a copy that drops them renumbers both. */
function coh4(dir: string, abandoned = 2) {
	const m = SessionManager.create(dir, dir);
	say(m, PROMPT);
	const keep = m.getLeafId()!;
	for (let k = 0; k < abandoned / 2; k++) { reply(m, `abandoned ${k}`); say(m, `abandoned ${k}`); }
	m.branch(keep);
	const blue = call(m, 'r0', 'orders get', 'keep blue'), green = call(m, 'r1', 'orders get', 'keep green');
	steps(m, 0, 8);
	return { m, blue, green };
}
/** A Pi file fork of the current branch (parentSession set, siblings dropped), opened as its own manager. */
function fork(m: Manager, leaf = m.getLeafId()!) {
	const source = SessionManager.open(m.getSessionFile()!, m.getSessionDir());
	return SessionManager.open(source.createBranchedSession(leaf)!, m.getSessionDir());
}
/** The registered tuck_recall tool and pi-tuck's session_start handlers, on a fake host; native writes are counted, never performed. */
let tool: ToolDefinition, starts: ((event: unknown, ctx: unknown) => unknown)[] = [], current: Manager | undefined, writes: string[] = [];
beforeAll(async () => {
	const pi = { on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { if (name === 'session_start') starts.push(handler); },
		getSettings: () => ({}), registerCommand: () => {}, getAllTools: () => [], getActiveTools: () => [], setActiveTools: () => {}, registerTool: (t: ToolDefinition) => { if (t.name === 'tuck_recall') tool = t; },
		appendEntry: (type: string, data: unknown) => current!.appendCustomEntry(type, data) } as unknown as ExtensionAPI;
	await installCompaction(pi, {});
});
type Reply = { status?: string; entries?: { entryId: string; text: string }[]; hits?: Record<string, unknown>[]; notice?: string; entryId?: string; index?: number | null; isError?: boolean };
async function read(m: Pick<Manager, 'getBranch' | 'getEntries' | 'getHeader'>, input: Record<string, unknown>): Promise<Reply> {
	const ctx = { cwd: '/d9', sessionManager: m, executeTool: async (name: string, args: { content: string }) => { expect(name).toBe('write'); writes.push(args.content); return { isError: false, content: [] }; } } as unknown as ExtensionToolContext;
	const out = await tool.execute('d9', input, undefined, undefined, ctx) as { content: { type: 'text'; text: string }[]; isError?: boolean };
	return { ...JSON.parse(out.content[0]!.text), isError: out.isError };
}

async function start(m: Manager, reason: string) {
	current = m;
	for (const handler of starts) await handler({ type: 'session_start', reason }, { cwd: m.getCwd(), sessionManager: m, model: undefined, hasUI: false, ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {}, setFooter: () => {} } });
}
async function blocked(m: Manager, index: number) {
	const before = writes.length;
	const recalled = await read(m, { index });
	const exported = await read(m, { index, outputPath: 'out.txt' });
	expect(writes).toHaveLength(before);
	expect(recalled).toMatchObject({ status: 'not_found', entries: [] });
	expect(recalled.notice).toMatch(/query.*entryId/);
	expect(exported).toMatchObject({ status: 'not_found', isError: true });
}

test('fork drops siblings: #4 names a different order, but search and ID export still reach blue', async () => {
	const { m, blue, green } = coh4(tempDir());
	const first = cut(m);
	expect(first.summary).toContain('#4 Kept-prompt-output');
	expect((await read(m, { index: 4 })).entries?.[0]).toMatchObject({ entryId: blue, text: 'keep blue' });
	expect(await read(m, { index: 4, outputPath: 'out.txt' })).toMatchObject({ index: 4, entryId: blue });
	expect(writes.at(-1)).toBe('keep blue');
	const copy = fork(m);
	expect(copy.getEntries().filter(e => e.type === 'message')[4]!.id).toBe(green);
	await blocked(copy, 4); // existing file, no extension marker
	await start(copy, 'fork');
	await start(copy, 'reload');
	await blocked(copy, 4);
	const hits = (await read(copy, { query: 'keep blue' })).hits!;
	const hit = hits.find(h => h.entryId === blue)!;
	expect(hit).toBeDefined();
	expect(hit).not.toHaveProperty('index');
	expect((await read(copy, { entryId: hit.entryId })).entries?.[0]?.text).toBe('keep blue');
	const before = writes.length;
	expect(await read(copy, { entryId: hit.entryId, outputPath: 'out.txt' })).toMatchObject({ status: 'write_completed', entryId: blue, index: null });
	expect(writes.slice(before)).toEqual(['keep blue']);
	steps(copy, 8, 16);
	cut(copy);
	await blocked(copy, 4);
	const next = fork(copy);
	await start(next, 'fork');
	await blocked(next, 4);
	expect((await read(next, { entryId: blue })).entries?.[0]?.text).toBe('keep blue');
});

test('a copy also refuses a coincidentally valid number, while the original keeps it', async () => {
	const { m, blue } = coh4(tempDir(), 0);
	cut(m);
	await blocked(fork(m), 2);
	expect((await read(m, { index: 2 })).entries?.[0]?.entryId).toBe(blue);
	expect((await read(m, { query: 'keep blue' })).hits?.find(h => h.entryId === blue)?.index).toBe(2);
});

test('an empty child with a parent can read and export its own numbers after reload', async () => {
	const m = SessionManager.inMemory(tempDir());
	const header = { ...m.getHeader()!, parentSession: 'parent.jsonl' };
	const child = SessionManager.inMemory(m.getCwd(), undefined, [header]);
	await start(child, 'new');
	const id = say(child, 'new source');
	reply(child, 'answer');
	steps(child, 0, 8);
	cut(child);
	await start(child, 'reload');
	expect((await read(child, { index: 0 })).entries?.[0]?.entryId).toBe(id);
	expect(await read(child, { index: 0, outputPath: 'out.txt' })).toMatchObject({ entryId: id, index: 0 });
	expect(writes.at(-1)).toBe('new source');
});
