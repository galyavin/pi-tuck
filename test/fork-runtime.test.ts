import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createAgentSession, createAgentSessionRuntime, DefaultResourceLoader, SessionManager, SettingsManager, type CreateAgentSessionRuntimeFactory } from '@earendil-works/pi-coding-agent';
import { installCompaction } from '../src/compaction';
import { hasCopiedHistory, isCountedMessageEntry, LINEAGE_TYPE } from '../src/tuck/core/global-indices';
import { reply, say } from './fork-fixture';
import { scriptedModelRuntime } from './model-fixture';

let dir = '', faults: string[] = [], closers: (() => Promise<void> | void)[] = [];
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'pi-d9-runtime-'));
	vi.stubEnv('PI_CODING_AGENT_DIR', join(dir, 'agent'));
	vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected HTTP'));
	faults = []; closers = [];
});
afterEach(async () => {
	for (const close of closers.reverse()) await close();
	vi.restoreAllMocks(); vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

/** A real Pi runtime over `manager`, rebuilt by Pi itself on fork, new session and resume, with pi-tuck installed in every session. */
async function runtimeOver(manager: SessionManager) {
	const models = await scriptedModelRuntime(), model = models.getModel('openai-codex', 'gpt-6.1-sol')!;
	const create: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
		const settings = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: true, reserveTokens: 8192, keepRecentTokens: 0 } });
		let handle: Awaited<ReturnType<typeof installCompaction>> | undefined;
		const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: settings, noExtensions: true, noSkills: true, noContextFiles: true,
			noPromptTemplates: true, noThemes: true, systemPrompt: 'D9 lineage check.', extensionFactories: [async pi => {
				handle = await installCompaction(pi, { settings, fail: error => faults.push(String(error)) });
			}] });
		await loader.reload();
		const { session } = await createAgentSession({ cwd, modelRuntime: models, model, thinkingLevel: 'low', sessionManager, settingsManager: settings,
			resourceLoader: loader, tools: ['tuck_recall'], sessionStartEvent });
		closers.push(() => handle?.close());
		await session.bindExtensions({ onError: event => faults.push(event.error) });
		return { session, services: { cwd, agentDir, modelRuntime: models } as never, diagnostics: [], extensionsResult: loader.getExtensions() } as never;
	};
	const runtime = await createAgentSessionRuntime(create, { cwd: dir, agentDir: join(dir, 'agent'), sessionManager: manager });
	closers.push(() => runtime.dispose());
	return runtime;
}
const lineage = (m: SessionManager) => m.getEntries().flatMap(e => e.type === 'custom' && e.customType === LINEAGE_TYPE ? [e.data] : []);
const copied = (m: SessionManager) => hasCopiedHistory(m.getHeader(), m.getEntries());

test('a real in-memory fork writes the lineage entry; the copy stays copied across /reload and a /tree move above the entry', async () => {
	const manager = SessionManager.inMemory(dir);
	const first = say(manager, 'first turn'); reply(manager, 'first answer'); say(manager, 'second turn'); const last = reply(manager, 'second answer');
	const runtime = await runtimeOver(manager);
	expect(lineage(runtime.session.sessionManager)).toEqual([]); // startup writes nothing
	const rootHeader = manager.getHeader()!.id;
	await runtime.fork(last, { position: 'at' });
	const forked = runtime.session.sessionManager;
	expect(forked.getHeader()!.id).not.toBe(rootHeader);
	expect(forked.getHeader()!.parentSession).toBeUndefined(); // an in-memory fork leaves no trace of its own: the entry is the only record
	expect(lineage(forked)).toEqual([{ headerId: forked.getHeader()!.id, inherited: true }]);
	expect(copied(forked)).toBe(true);
	await runtime.session.reload();
	expect(lineage(runtime.session.sessionManager)).toHaveLength(1);
	expect(copied(runtime.session.sessionManager)).toBe(true);
	runtime.session.sessionManager.branch(first);
	expect(runtime.session.sessionManager.getBranch().some(e => e.type === 'custom')).toBe(false);
	expect(copied(runtime.session.sessionManager)).toBe(true);
	expect(faults).toEqual([]);
});

test('an empty fork and an RPC new session with a parent record inherited:false', async () => {
	const manager = SessionManager.inMemory(dir);
	const opening = say(manager, 'opening turn'); reply(manager, 'opening answer');
	const runtime = await runtimeOver(manager);
	await runtime.fork(opening); // before the first message: Pi starts an empty session
	const empty = runtime.session.sessionManager;
	expect(empty.getBranch().some(isCountedMessageEntry)).toBe(false);
	expect(lineage(empty)).toEqual([{ headerId: empty.getHeader()!.id, inherited: false }]);
	expect(copied(empty)).toBe(false);
	await runtime.newSession({ parentSession: join(dir, 'parent.jsonl') });
	const child = runtime.session.sessionManager;
	expect(child.getHeader()!.parentSession).toBe(join(dir, 'parent.jsonl'));
	expect(lineage(child)).toEqual([{ headerId: child.getHeader()!.id, inherited: false }]);
	expect(copied(child)).toBe(false); // its own entry outranks parentSession
	expect(faults).toEqual([]);
});
