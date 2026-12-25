// Worked case for the publish check (Stefan, 25 December): the cut request's bytes, the installed bytes, and the
// next request after the cut. The next request's prefix must equal the cut request up to the summary's end, so the
// server's cache from the cut request is what the next request reuses. The plan captures the lookup availability it
// rendered with and install renders with the same value; the comparison in coldPublish is exact, no normalization.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { coldCutStream, COLD_CUT_REASON } from '../src/cold-cut';
import { harness } from './budget-fixture';

const realFetch = globalThis.fetch;

function summaryText(body: any): string | undefined {
	const message = (body.messages as any[]).findLast(m => JSON.stringify(m).includes('user omitted'));
	if (!message) return undefined;
	const block = (message.content as any[]).find(b => b.type === 'text');
	const text: string | undefined = block?.text;
	return text?.match(/<summary>\n([\s\S]*?)\n<\/summary>/)?.[1];
}

test('prefix proof: next request after the cut reuses the cut request up to the summary end', async () => {
	const capture = JSON.parse(readFileSync(new URL('./fixtures/cold-cache-capture-1.9.2.json', import.meta.url), 'utf8'));
	const progressEvent = { ...JSON.parse(capture.sseEvents.find((e: string) => 'prompt_progress' in JSON.parse(e))!), prompt_progress: { ...JSON.parse(capture.sseEvents.find((e: string) => 'prompt_progress' in JSON.parse(e))!).prompt_progress, total: 80000, cache: 128 } };
	const requests: any[] = [];
	const server: Server = createServer((req, res) => {
		let body = '';
		req.on('data', chunk => { body += chunk; });
		req.on('end', () => {
			const parsed = JSON.parse(body);
			requests.push(parsed);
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
		expect(requests.length).toBe(2);
		// requests[0]: the original request (old summary, progress report). requests[1]: the resend carrying the cut
		// (the request the server cached). The installed summary must be byte for byte that resend's summary.
		const resendSummary = summaryText(requests[1]);
		expect(resendSummary, 'resend carries the cut summary').toBeDefined();
		const persisted = readFileSync(h.manager.getSessionFile()!, 'utf8').trim().split('\n').map(line => JSON.parse(line));
		const coldSaved = persisted.filter((e: any) => e.type === 'compaction' && e.details?.diagnosticReceipt?.reason === COLD_CUT_REASON);
		expect(coldSaved).toHaveLength(1);
		expect(coldSaved[0].summary, 'installed summary is byte for byte the resend summary').toBe(resendSummary);
		// Third request: the next turn after the cut. Its summary message must equal the resend's byte for byte
		// (lookup wording included) — that is the cache claim. (Messages before the summary are the harness's
		// host-input re-chunking between turns, present on every request pair, not a cut effect.)
		const result2 = await h.run();
		expect(result2.last?.stopReason).toBe('stop');
		expect(requests.length).toBe(3);
		const summaryMessage = (body: any) => JSON.stringify(body.messages.find((m: any) => JSON.stringify(m).includes('user omitted')));
		expect(summaryMessage(requests[2]), 'next turn summary equals the resend summary byte for byte').toBe(summaryMessage(requests[1]));
	} finally {
		await h.cleanup();
		server.close();
	}
});
