// The cold-cut receipt must hold what the decision used (Stefan, 26 December): total, cache and charge,
// so a recorded cold cut can be re-decided from the record alone.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { coldCutStream, COLD_CUT_REASON } from '../src/cold-cut';
import { harness } from './budget-fixture';

const realFetch = globalThis.fetch;

test('cold-cut receipt records total, cache and charge', async () => {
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
		const coldSaved = persisted.filter((e: any) => e.type === 'compaction' && e.details?.diagnosticReceipt?.reason === COLD_CUT_REASON);
		expect(coldSaved).toHaveLength(1);
		const decision = coldSaved[0].details.diagnosticReceipt.coldDecision;
		expect(decision.total).toBe(80000);
		expect(decision.cache).toBe(128);
		expect(typeof decision.charge).toBe('number');
		expect(decision.total - decision.cache).toBeGreaterThan(decision.charge);
	} finally {
		await h.cleanup();
		server.close();
	}
});
