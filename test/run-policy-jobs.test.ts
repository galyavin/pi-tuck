import { expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { installRunPolicy } from '../src/run-policy';

// Real processes. Background jobs belong to the session generation that started them (run-policy.ts): a shutdown or a notice reaches only that generation.
// Ported from the independent review's ownership and lifetime cases (2026-12-12).
type Hooks = Record<string, (event: unknown, ctx?: unknown) => void>;
type Tool = { execute: (id: string, input: { command: string }, ...rest: unknown[]) => Promise<{ content: { text: string }[] }> };
const host = () => {
	const hooks: Hooks = {}, notices: { code: number | null; signal: string | null }[] = [];
	let tool: Tool | undefined;
	installRunPolicy({ on: (name: string, fn: Hooks[string]) => { hooks[name] = fn; }, registerTool: (t: Tool) => { tool = t; },
		sendMessage: (m: { details: { code: number | null; signal: string | null } }) => { notices.push(m.details); } } as unknown as ExtensionAPI);
	hooks.session_start!({}, { mode: 'rpc' });
	return { hooks, notices, tool: () => tool! };
};
const sandbox = async (deadline: string, body: () => Promise<void>) => {
	const dir = mkdtempSync(join(tmpdir(), 'softjob-'));
	vi.stubEnv('TMPDIR', dir); vi.stubEnv('PI_RUN_POLICY', '0'); vi.stubEnv('PI_SOFTJOB_DEADLINE_S', deadline);
	try { await body(); } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
};

test.each([false, true])('a second host shutting down does not touch the first host job (shutdown %s)', shutdown => sandbox('0.05', async () => {
	const a = host(), b = host();
	const result = await a.tool().execute('job-a', { command: 'sleep 0.45 && printf "complete\\n"' });
	expect(result.content[0]!.text).toContain('Still running');
	if (shutdown) b.hooks.session_shutdown!({ reason: 'quit' });
	await vi.waitFor(() => expect(a.notices.length).toBe(1), { timeout: 3000, interval: 50 });
	expect(a.notices[0]).toMatchObject({ code: 0, signal: null });
	expect(b.notices).toHaveLength(0);
}));

test('the same instance switching sessions before the child ends sends no notice to the new session', () => sandbox('0.03', async () => {
	const h = host();
	const r = await h.tool().execute('A', { command: 'sleep 0.40' });
	expect(r.content[0]!.text).toContain('Still running');
	h.hooks.session_shutdown!({ reason: 'switch' });
	h.hooks.session_start!({}, { mode: 'rpc' });
	await new Promise(done => setTimeout(done, 800));
	expect(h.notices).toEqual([]);
}));
