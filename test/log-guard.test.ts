import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { makeGeneration, softOperations } from '../src/run-policy';

// A temp folder that cannot be written (the pi-softjob directory exists but is read-only) makes the log
// stream error. Without a handler that error is uncaught and ends Pi; with the guard the command still
// runs, its output still reaches the agent, and the notices say the log is unavailable instead of naming it.

const deadTmp = () => {
	const base = mkdtempSync(join(tmpdir(), 'pi-tuck-logdead-'));
	const dir = join(base, 'pi-softjob');
	mkdirSync(dir);
	chmodSync(dir, 0o500);
	return { base, dir };
};
const cleanup = ({ base, dir }: { base: string; dir: string }) => {
	chmodSync(dir, 0o700);
	rmSync(base, { recursive: true, force: true });
};
const fakePi = () => {
	const sent: { content: string }[] = [];
	return { pi: { sendMessage: (m: { content: string }) => { sent.push(m); } } as never, sent };
};

test('a log stream error in the foreground does not end the call and output still arrives', async () => {
	const t = deadTmp();
	const prev = process.env.TMPDIR;
	process.env.TMPDIR = t.base;
	try {
		const { pi } = fakePi();
		const ops = softOperations(pi, 10_000, makeGeneration());
		const received: Buffer[] = [];
		const result = await ops.exec('printf hello-log', process.cwd(), { onData: (d: Buffer) => received.push(d) } as never);
		expect(result.exitCode).toBe(0);
		expect(Buffer.concat(received).toString()).toContain('hello-log');
	} finally {
		if (prev === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prev;
		cleanup(t);
	}
});

test('a log stream error after the deadline names no full log in the deadline note or the finish notice', async () => {
	const t = deadTmp();
	const prev = process.env.TMPDIR;
	process.env.TMPDIR = t.base;
	try {
		const { pi, sent } = fakePi();
		const ops = softOperations(pi, 50, makeGeneration());
		const received: Buffer[] = [];
		const result = await ops.exec('sleep 0.4; printf late-output', process.cwd(), { onData: (d: Buffer) => received.push(d) } as never);
		expect(result.exitCode).toBe(0);
		const note = Buffer.concat(received).toString();
		expect(note).toContain('Log unavailable, the temp folder could not be written.');
		expect(note).not.toContain('Full log:');
		// The job ends after the deadline: the finish notice must not present a partial file as the last lines.
		for (let i = 0; i < 50 && sent.length === 0; i++) await new Promise(r => setTimeout(r, 100));
		expect(sent.length).toBe(1);
		expect(sent[0]!.content).toContain('Log unavailable, the temp folder could not be written.');
		expect(sent[0]!.content).not.toContain('Full log:');
		expect(sent[0]!.content).not.toContain('Last lines of output');
	} finally {
		if (prev === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prev;
		cleanup(t);
	}
});

test('a TMPDIR below a regular file does not throw: the command returns exit code 0 with its output', async () => {
	const base = mkdtempSync(join(tmpdir(), 'pi-tuck-mkdir-'));
	const blocker = join(base, 'blocker');
	writeFileSync(blocker, 'x');
	const prev = process.env.TMPDIR;
	process.env.TMPDIR = join(blocker, 'nested');
	try {
		const { pi } = fakePi();
		const ops = softOperations(pi, 5000, makeGeneration());
		const received: Buffer[] = [];
		const result = await ops.exec('printf mkdir-output', process.cwd(), { onData: (d: Buffer) => received.push(d) } as never);
		expect(result.exitCode).toBe(0);
		expect(Buffer.concat(received).toString()).toContain('mkdir-output');
	} finally {
		if (prev === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prev;
		rmSync(base, { recursive: true, force: true });
	}
});
