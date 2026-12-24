import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { loadRecording } from '../benchmark/replay/lib';

const msg = (id: string, parentId: string | null, message: Record<string, unknown>) =>
	({ type: 'message', id, parentId, timestamp: 0, message });
const user = (id: string, parentId: string | null, text: string) =>
	msg(id, parentId, { role: 'user', content: [{ type: 'text', text }], timestamp: 0 });
const call = (id: string, parentId: string | null, callId: string) =>
	msg(id, parentId, { role: 'assistant', stopReason: 'toolUse',
		content: [{ type: 'toolCall', id: callId, name: 'bash', arguments: { command: 'true' } }], timestamp: 0 });
const result = (id: string, parentId: string | null, callId: string) =>
	msg(id, parentId, { role: 'toolResult', toolCallId: callId, toolName: 'bash', isError: false,
		content: [{ type: 'text', text: 'ok' }], timestamp: 0 });

test('loadRecording leaves out a message removed by a context_edit, links stay in one line', () => {
	const dir = mkdtempSync(join(tmpdir(), 'replay-lib-'));
	const path = join(dir, 'session.jsonl');
	const lines = [
		{ type: 'session', id: 'h', parentId: null, cwd: '/tmp', timestamp: 0 },
		user('u1', 'h', 'start'),
		call('a1', 'u1', 'c1'),
		result('r1', 'a1', 'c1'),
		{ type: 'context_edit', id: 'e1', parentId: 'r1', targetId: 'a1', replacement: null, timestamp: 0 },
		user('u2', 'e1', 'continue'),
	];
	writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
	const rec = loadRecording(path);
	expect(rec.entries.map(e => e.id)).toEqual(['u1', 'r1', 'u2']);
	expect(rec.entries.map(e => e.parentId)).toEqual([null, 'u1', 'r1']);
});

test('loadRecording stops on a context_edit that replaces text', () => {
	const dir = mkdtempSync(join(tmpdir(), 'replay-lib-'));
	const path = join(dir, 'session.jsonl');
	const lines = [
		{ type: 'session', id: 'h', parentId: null, cwd: '/tmp', timestamp: 0 },
		user('u1', 'h', 'start'),
		{ type: 'context_edit', id: 'e1', parentId: 'u1', targetId: 'u1', replacement: { content: 'edited' }, timestamp: 0 },
	];
	writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
	expect(() => loadRecording(path)).toThrow(/context_edit replaces text/);
});

test('loadRecording keeps only the active branch when a side branch was given up', () => {
	const dir = mkdtempSync(join(tmpdir(), 'replay-lib-'));
	const path = join(dir, 'session.jsonl');
	const lines = [
		{ type: 'session', id: 'h', parentId: null, cwd: '/tmp', timestamp: 0 },
		user('u1', 'h', 'start'),
		call('a1', 'u1', 'c1'),
		// Side branch (given up): user, another call, its result.
		user('u2', 'a1', 'interruption'),
		call('a2', 'u2', 'c2'),
		result('r2', 'a2', 'c2'),
		// Active branch: the result of c1 follows its call directly.
		result('r1', 'a1', 'c1'),
		user('u3', 'r1', 'continue'),
	];
	writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
	const rec = loadRecording(path);
	expect(rec.entries.map(e => e.id)).toEqual(['u1', 'a1', 'r1', 'u3']);
	// The active branch is re-linked linearly.
	expect(rec.entries.map(e => e.parentId)).toEqual([null, 'u1', 'a1', 'r1']);
});
