// Byte identity with the recorded build (the port: main + the L8/L9 repairs): a warm request and an ordinary cold cut send the same wire bodies,
// save the same session file, and the reopened session's next request is the same. The fixture was recorded by this file with its imports
// pointed at a 276f829 tree (COLD_GOLDEN_WRITE=1 writes it); here it runs on the current tree and compares. The fixture keeps the digest of the
// normalized record (about 1.7 MB); the record itself goes to .cache/, so a mismatch can be diffed against one recorded on 276f829.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { coldCutStream } from '../src/cold-cut';
import { harness } from './budget-fixture';

const FIXTURE = new URL('./fixtures/cold-cut-golden.json', import.meta.url), RECORD = new URL('../.cache/cold-cut-golden/', import.meta.url);
const OPTIONS = {
	at: 'tool', host: 100, systemTokens: 800, fresh: 2000, keepRecent: 2000, complete: 80000, persist: true,
	limits: { contextWindow: 131072, maxTokens: 16384 }, reserveTokens: 16384, cutAtDefault: true, modelApi: 'openai-completions',
	lean: { kept: 3000, growth: 0, replies: 9, cached: true }, compaction: { requestReserve: undefined, cacheSensitiveModels: ['openai-codex/gpt-6.1-sol'] },
};

/** Ids (entries, the session) become #n in order of first use; times, durations, the build hash and the temporary folder are dropped. */
function normalize(value: unknown, dir: string) {
	const ids = new Map<string, string>();
	const walk = (v: any, key?: string): any => {
		if (Array.isArray(v)) return v.map(x => walk(x));
		if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'timestamp').map(([k, x]) => [k, walk(x, k)]));
		if (key === 'build') return '<build>'; // the source hash: it differs between the two trees by construction
		if (key === 'durationMs') return '<ms>';
		if (typeof v === 'string' && (key && /(^id$|Id$|^boundary$|^prompt_cache_key$)/.test(key) || /^[0-9a-f]{8}$|^[0-9a-f-]{36}$/.test(v))) { if (!ids.has(v)) ids.set(v, `#${ids.size}`); return ids.get(v); }
		// Entry and receipt ids are also embedded inside summary text and typedActions JSON: mask every 8-hex token
		// in order of first use, so the digest does not depend on the run's random ids.
		return typeof v === 'string' ? v.split(dir).join('<dir>').replace(/\b[0-9a-f]{8}\b/g, m => { if (!ids.has(m)) ids.set(m, `#${ids.size}`); return ids.get(m)!; }) : v;
	};
	return walk(value);
}

async function scenario(cache: number) {
	const h = await harness(OPTIONS as any);
	try {
		const original = h.session.agent.streamFunction;
		const wire: unknown[] = [];
		let count = 0;
		const adapter = (m: any, c: any, o: any) => streamSimple({ ...m, baseUrl: 'https://local.invalid/v1' }, c, { ...o, apiKey: 'stub', maxRetries: 0,
			fetch: async (_url: unknown, req: any) => {
				const body = JSON.parse(req.body);
				wire.push(body);
				const events: unknown[] = [];
				if (body.return_progress) events.push({ prompt_progress: { total: 80000, cache }, choices: [] });
				events.push({ choices: [{ index: 0, delta: { role: 'assistant', content: 'finished' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5000, completion_tokens: 2, total_tokens: 5002 } });
				return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
			} } as any);
		const native = (m: any, c: any, o: any) => {
			if (++count === 1) { void o?.onProviderStreamEvent?.({ timings: { prompt_n: 1, cache_n: 1 } }, m); return original(m, c, o); }
			return adapter(m, c, o);
		};
		h.session.agent.streamFunction = coldCutStream(native as any, h.compactionHandle().coldArm, h.compactionHandle().coldMark);
		const r = await h.run();
		const file = h.manager.getSessionFile()!;
		const saved = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
		await h.coldResume();
		const before = wire.length;
		h.session.agent.streamFunction = adapter as any;
		await h.run();
		return normalize({ cuts: r.cuts, stop: r.last?.stopReason, wire: wire.slice(0, before), saved, next: wire.slice(before) }, h.dir);
	} finally { await h.cleanup(); }
}

test('byte identity with 276f829: a warm request and an ordinary cold cut, their session file, and the next request after a reopen', async () => {
	const now = { warm: await scenario(80000), cold: await scenario(0) };
	expect([now.warm.cuts, now.cold.cuts, now.warm.stop, now.cold.stop]).toEqual([0, 1, 'stop', 'stop']);
	const record = JSON.stringify(now, null, 1) + '\n', digest = { sha256: createHash('sha256').update(record).digest('hex'), bytes: record.length };
	const write = process.env.COLD_GOLDEN_WRITE === '1';
	mkdirSync(RECORD, { recursive: true });
	writeFileSync(new URL(write ? 'recorded.json' : 'actual.json', RECORD), record);
	if (write || !existsSync(FIXTURE)) {
		expect(write, 'the fixture is written only on purpose').toBe(true);
		writeFileSync(FIXTURE, JSON.stringify(digest) + '\n');
	}
	expect(digest, 'diff .cache/cold-cut-golden/actual.json against a recorded.json from 276f829').toEqual(JSON.parse(readFileSync(FIXTURE, 'utf8')));
});
