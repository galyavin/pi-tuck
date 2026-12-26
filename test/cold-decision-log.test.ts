// The cold decision is written to the session log beside the model bans: one entry per cold cut, with
// total, cache, charge and the result. A recorded entry replayed through the predicate gives the recorded
// result; changing one input flips it (must-fail).
/* eslint-disable @typescript-eslint/no-explicit-any */
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { coldCutStream } from '../src/cold-cut';
import { harness } from './budget-fixture';

const realFetch = globalThis.fetch;

test('cold-decision log entry replays through the predicate; one changed input flips the result', async () => {
	const capture = JSON.parse(readFileSync(new URL('./fixtures/cold-cache-capture-1.9.2.json', import.meta.url), 'utf8'));
	const progressEvent = { ...JSON.parse(capture.sseEvents.find((e: string) => 'prompt_progress' in JSON.parse(e))!), prompt_progress: { ...JSON.parse(capture.sseEvents.find((e: string) => 'prompt_progress' in JSON.parse(e))!).prompt_progress, total: 80000, cache: 128 } };
	const server: Server = createServer((req, res) => {
		let body = '';
		req.on('data', chunk => { body += chunk; });
		req.on('end', () => {
			const parsed = JSON.parse(body);
			const events: unknown[] = [];
			if (parsed.return_progress) events.push(progressEvent);
			events.push({ choices: [{ index: 0, delta: { role: 'assistant', content: 'finished' }, finish_reason: 'stop' }],
				usage: { prompt_tokens: 80000, completion_tokens: 2, total_tokens: 80002 } });
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.end(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n');
		});
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const baseUrl = `http://127.0.0.1:${(server.address() as any).port}/v1`;
	const { streamSimple } = await import('@earendil-works/pi-ai/api/openai-completions') as any;
	const h = await harness({
		at: 'tool', host: 100, systemTokens: 800, fresh: 2000, keepRecent: 2000, complete: 80000, persist: true,
		limits: { contextWindow: 131072, maxTokens: 16384 }, reserveTokens: 16384, cutAtDefault: true, modelApi: 'openai-completions',
		lean: { kept: 3000, growth: 0, replies: 9, cached: true },
		compaction: { requestReserve: undefined, cacheSensitiveModels: ['openai-codex/gpt-6.1-sol'] },
	} as any);
	try {
		const original = h.session.agent.streamFunction;
		let count = 0;
		const native = (m: any, c: any, o: any) => {
			if (++count === 1) { void o?.onProviderStreamEvent?.({ timings: { prompt_n: 1, cache_n: 1 } }, m); return original(m, c, o); }
			return streamSimple({ ...m, baseUrl }, c, { ...o, apiKey: 'stub', maxRetries: 0, fetch: realFetch });
		};
		h.session.agent.streamFunction = (m, c, o) => coldCutStream(native as any, h.compactionHandle().coldArm, h.compactionHandle().coldMark)(m, c, o);
		const result = await h.run();
		expect(result.last?.stopReason).toBe('stop');
		const persisted = readFileSync(h.manager.getSessionFile()!, 'utf8').trim().split('\n').map(line => JSON.parse(line));
		const entries = persisted.filter((e: any) => e.type === 'custom' && e.customType === 'pi-tuck-cold-decision');
		expect(entries).toHaveLength(1);
		const d = entries[0].data;
		expect(d.total).toBe(80000);
		expect(d.cache).toBe(128);
		expect(typeof d.charge).toBe('number');
		// Replay through the predicate: the recorded inputs give the recorded result.
		const predicate = (x: { total: number; cache: number; charge: number }) => (x.total - x.cache > x.charge ? 'cut' : 'dropped');
		expect(predicate(d)).toBe(d.result);
		expect(d.result).toBe('cut');
		// Must-fail: one input changed (cache raised to total) flips the replayed result.
		expect(predicate({ ...d, cache: d.total })).toBe('dropped');
	} finally {
		await h.cleanup();
		server.close();
	}
});
