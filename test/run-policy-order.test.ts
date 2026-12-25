import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// Ordering of a soft-deadline job's events, with a fake child and fake time (run-policy.ts). Ported from stress/job-order.test.ts, plus the lifecycle cases.
const mock = vi.hoisted(() => ({ spawn: vi.fn(), log: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: mock.spawn, execFileSync: () => '' }));
vi.mock('node:fs', () => ({ mkdirSync: () => {}, createWriteStream: mock.log, readFileSync: () => '' }));
vi.mock('@earendil-works/pi-coding-agent', () => ({
	createBashToolDefinition: (_cwd: string, opts: { operations: unknown }) => opts.operations,
	createLocalBashOperations: () => ({ exec: () => { throw new Error('stock'); } }),
	getShellConfig: () => ({ shell: 'fake', args: [] }),
}));
import { installRunPolicy } from '../src/run-policy';

type Op = { exec: (command: string, cwd: string, opts: { onData: (b: Buffer) => void; signal?: AbortSignal; timeout?: number; env?: unknown }) => Promise<{ exitCode: number | null }> };
type Child = EventEmitter & { pid?: number; stdout: PassThrough; stderr: PassThrough };
let kill: ReturnType<typeof vi.spyOn>;
let nextPid = 100;
beforeEach(() => {
	vi.useFakeTimers(); vi.stubEnv('PI_RUN_POLICY', '0'); vi.stubEnv('PI_SOFTJOB_DEADLINE_S', '1');
	kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); mock.spawn.mockReset(); mock.log.mockReset(); });

const fakeChild = (pid?: number | null) => Object.assign(new EventEmitter(), { pid: pid === null ? undefined : pid ?? nextPid++, stdout: new PassThrough(), stderr: new PassThrough() }) as Child;
const fakeLog = () => { const log = new PassThrough(); return Object.assign(log, { ended: vi.spyOn(log, 'end') }); };
const host = () => {
	const events: Record<string, (e: unknown, ctx?: unknown) => void> = {}, notices: { content: string }[] = [];
	let op: Op | undefined;
	installRunPolicy({ on: (n: string, f: (e: unknown, ctx?: unknown) => void) => { events[n] = f; }, registerTool: (t: Op) => { op = t; },
		sendMessage: (m: { content: string }) => { notices.push(m); } } as unknown as ExtensionAPI);
	events.session_start!({}, { mode: 'rpc' });
	return { events, notices, op: () => op!, shutdown: () => events.session_shutdown!({}) };
};
const start = (h: ReturnType<typeof host>, ctl = new AbortController(), child = fakeChild(), log = fakeLog()) => {
	mock.spawn.mockReturnValueOnce(child); mock.log.mockReturnValueOnce(log);
	let text = '';
	const result = h.op().exec('cmd', '.', { onData: b => { text += String(b); }, signal: ctl.signal }).then(r => r.exitCode, () => -1);
	return { child, log, ctl, result, text: () => text };
};
const kills = () => kill.mock.calls.length;

test.each(['abort', 'shutdown', 'abort-shutdown'])('%s before the deadline: no still-running text, no notice, one kill, one foreground failure, one cleanup', async order => {
	const h = host(), j = start(h);
	await vi.advanceTimersByTimeAsync(999);
	if (order.includes('abort')) j.ctl.abort();
	if (order.includes('shutdown')) h.shutdown();
	await vi.advanceTimersByTimeAsync(10);
	j.child.emit('exit', null, 'SIGKILL'); await vi.advanceTimersByTimeAsync(200);
	expect(await j.result).not.toBe(0);
	expect(j.text()).not.toContain('Still running');
	expect([h.notices.length, kills(), j.log.ended.mock.calls.length]).toEqual([0, 1, 1]);
});

test('the deadline first keeps its behaviour: still running, then abort changes nothing, one notice', async () => {
	const h = host(), j = start(h);
	await vi.advanceTimersByTimeAsync(1009);
	j.ctl.abort();
	j.child.emit('exit', 0, null); await vi.advanceTimersByTimeAsync(200);
	expect(await j.result).toBe(0);
	expect(j.text()).toContain('Still running');
	expect([h.notices.length, kills(), j.log.ended.mock.calls.length]).toEqual([1, 0, 1]);
});

test('exit before the deadline: a plain foreground result, no timer left, no notice', async () => {
	const h = host(), j = start(h);
	await vi.advanceTimersByTimeAsync(500);
	j.child.emit('exit', 3, null); await vi.advanceTimersByTimeAsync(200);
	expect(await j.result).toBe(3);
	expect(vi.getTimerCount()).toBe(0);
	await vi.advanceTimersByTimeAsync(5000);
	expect([j.text(), h.notices.length, j.log.ended.mock.calls.length]).toEqual(['', 0, 1]);
});

test('a job that outlives the deadline sends its notice to the live generation once', async () => {
	const h = host(), j = start(h);
	await vi.advanceTimersByTimeAsync(1100);
	expect(await j.result).toBe(0);
	j.child.emit('exit', 0, null); await vi.advanceTimersByTimeAsync(200);
	expect(h.notices).toHaveLength(1);
	expect(h.notices[0]!.content).toContain('Full log:');
});

test('shutdown after the exit but inside the 150 ms drain drops the notice; after the drain the notice was already sent', async () => {
	for (const wait of [50, 200]) {
		const h = host(), j = start(h);
		await vi.advanceTimersByTimeAsync(1100);
		j.child.emit('exit', 0, null); await vi.advanceTimersByTimeAsync(wait);
		h.shutdown(); await vi.advanceTimersByTimeAsync(300);
		expect(h.notices.length, `shutdown ${wait} ms after exit`).toBe(wait === 50 ? 0 : 1);
	}
});

test('a background job killed by shutdown sends no notice when it exits', async () => {
	const h = host(), j = start(h);
	await vi.advanceTimersByTimeAsync(1100);
	h.shutdown();
	j.child.emit('exit', null, 'SIGKILL'); await vi.advanceTimersByTimeAsync(200);
	expect([h.notices.length, kills()]).toEqual([0, 1]);
});

test('shutdown twice, or in a mode that never started a session, does nothing the second time', async () => {
	const h = host(), j = start(h);
	h.shutdown(); h.shutdown();
	expect(kills()).toBe(1);
	j.child.emit('exit', null, 'SIGKILL'); await vi.advanceTimersByTimeAsync(200);
	const print = host(); print.events.session_start!({}, { mode: 'print' });
	expect(() => { print.shutdown(); print.shutdown(); }).not.toThrow();
});

test('a tool call into a retired generation is refused before anything starts', async () => {
	const h = host(), op = h.op();
	h.shutdown();
	await expect(op.exec('cmd', '.', { onData: () => {} })).rejects.toThrow('ended');
	expect(mock.spawn).not.toHaveBeenCalled();
});

test('a second host shutting down leaves the first host job alone', async () => {
	const a = host(), j = start(a), b = host();
	b.shutdown();
	expect(kills()).toBe(0);
	a.shutdown();
	expect(kills()).toBe(1);
	j.child.emit('exit', null, 'SIGKILL'); await vi.advanceTimersByTimeAsync(200);
});

test('a spawn that throws after the log exists closes the log once and rejects', async () => {
	const h = host(), log = fakeLog();
	mock.log.mockReturnValueOnce(log); mock.spawn.mockImplementationOnce(() => { throw new Error('spawn blew up'); });
	await expect(h.op().exec('cmd', '.', { onData: () => {} })).rejects.toThrow('spawn blew up');
	expect(log.ended).toHaveBeenCalledTimes(1);
	h.shutdown();
	expect(kills()).toBe(0);
});

test.each([true, false])('a failed spawn (no pid, pipes %s): the real error is heard, the log closes once, nothing is registered or signalled', async pipes => {
	const h = host(), child = fakeChild(null), log = fakeLog();
	if (!pipes) Object.assign(child, { stdout: null, stderr: null });
	mock.spawn.mockReturnValueOnce(child); mock.log.mockReturnValueOnce(log);
	const outcome = h.op().exec('cmd', '.', { onData: () => {} }).then(() => 'ok', (e: Error) => e.message);
	expect(child.listenerCount('error')).toBeGreaterThan(0);
	expect(vi.getTimerCount()).toBe(0);
	h.shutdown(); // arrives before the error event
	child.emit('error', new Error('spawn EMFILE'));
	child.emit('error', new Error('again'));
	expect(await outcome).toBe('spawn EMFILE');
	expect([log.ended.mock.calls.length, kills()]).toEqual([1, 0]);
});

test('an error on a started child leaves it in the kill set until it exits', async () => {
	const h = host(), live = start(h);
	live.child.emit('error', new Error('kill failed'));
	expect(live.log.ended).not.toHaveBeenCalled();
	h.shutdown();
	expect(kills()).toBe(1);
	live.child.emit('exit', null, 'SIGKILL'); await vi.advanceTimersByTimeAsync(200);
	expect(live.log.ended).toHaveBeenCalledTimes(1);
});

test('a log that fails is dropped once: the job goes on, and the model is not pointed at a missing file', async () => {
	const h = host(), j = start(h);
	j.log.emit('error', new Error('ENOSPC'));
	j.child.stdout.write('late output');
	await vi.advanceTimersByTimeAsync(1100);
	expect(await j.result).toBe(0);
	expect(j.text()).toContain('Log unavailable, the temp folder could not be written.');
	expect(j.text()).not.toContain('Full log');
	j.child.emit('exit', 0, null); await vi.advanceTimersByTimeAsync(200);
	expect(h.notices[0]!.content).toContain('Log unavailable, the temp folder could not be written.');
	expect(j.log.ended).not.toHaveBeenCalled();
	expect(kills()).toBe(0);
});

test('the process-exit sweep reaches the jobs of every live generation, and not a retired one twice', async () => {
	const on = vi.spyOn(process, 'on');
	vi.resetModules();
	const fresh = (await import('../src/run-policy')).installRunPolicy;
	const hosts = [0, 1].map(() => {
		const events: Record<string, (e: unknown, c?: unknown) => void> = {}; let op: Op | undefined;
		fresh({ on: (n: string, f: (e: unknown, c?: unknown) => void) => { events[n] = f; }, registerTool: (t: Op) => { op = t; }, sendMessage: () => {} } as unknown as ExtensionAPI);
		events.session_start!({}, { mode: 'rpc' });
		return { events, op: op! };
	});
	for (const h of hosts) { mock.spawn.mockReturnValueOnce(fakeChild()); mock.log.mockReturnValueOnce(fakeLog()); void h.op.exec('cmd', '.', { onData: () => {} }); }
	const sweep = on.mock.calls.find(c => c[0] === 'exit')![1] as () => void;
	hosts[1]!.events.session_shutdown!({});
	expect(kills()).toBe(1);
	sweep();
	expect(kills()).toBe(2);
});
