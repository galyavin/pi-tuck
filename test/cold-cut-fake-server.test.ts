// Cold-trim proof through the real adapter against a local fake HTTP server (Stefan, 25 December):
// the server stands in for the engine and answers the cut request with a cache-miss progress report and a 2xx.
// The progress event is the first prompt_progress from a real capture (test/fixtures/cold-cache-capture-1.9.2.json:
// live Studio engine, Splash 1.9.2, one request after the switch with caches empty; cache 128 of total 14571).
// Adapter path is a parameter: PI_AI_ADAPTER_PATH (default: the pi-ai this build links). CI runs it on the build
// adapter; the release gate runs it on the adapter inside the installed Pi (1.11.0).
/* eslint-disable @typescript-eslint/no-explicit-any */
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { coldCutStream } from '../src/cold-cut';
import { COLD_CUT_REASON } from '../src/cold-cut';
import { harness } from './budget-fixture';

const ADAPTER_PATH = process.env.PI_AI_ADAPTER_PATH ?? '@earendil-works/pi-ai/api/openai-completions';
const realFetch = globalThis.fetch; // captured before the harness mocks global fetch; the adapter gets it explicitly
const capture = JSON.parse(readFileSync(new URL('./fixtures/cold-cache-capture-1.9.2.json', import.meta.url), 'utf8'));
// The capture's event shape (field names, processed, time_ms) with this scenario's numbers: total 80000, cache 128 (a miss).
const progressEvent = { ...JSON.parse(capture.sseEvents.find((e: string) => 'prompt_progress' in JSON.parse(e))!), prompt_progress: { ...JSON.parse(capture.sseEvents.find((e: string) => 'prompt_progress' in JSON.parse(e))!).prompt_progress, total: 80000, cache: 128 } };

function adapterVersion(path: string): string {
	if (!path.startsWith('/')) return 'package:' + path;
	let dir = dirname(fileURLToPath(path.startsWith('file:') ? path : 'file://' + path));
	for (;;) {
		try {
			const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
			if (pkg.name === '@earendil-works/pi-ai') return `${pkg.name}@${pkg.version}`;
		} catch { /* keep walking */ }
		const parent = dirname(dir);
		if (parent === dir) return 'unknown';
		dir = parent;
	}
}

test('fake server: real adapter, cache-miss progress, 2xx: session id present, callback fires, cold trim armed, accepted and recorded', async () => {
	console.log('cold-cut fake-server test: adapter', ADAPTER_PATH, 'version', adapterVersion(ADAPTER_PATH));
	const { streamSimple } = await import(ADAPTER_PATH) as any;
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
	const h = await harness({
		at: 'tool', host: 100, systemTokens: 800, fresh: 2000, keepRecent: 2000, complete: 80000, persist: true,
		limits: { contextWindow: 131072, maxTokens: 16384 }, reserveTokens: 16384, cutAtDefault: true, modelApi: 'openai-completions',
		lean: { kept: 3000, growth: 0, replies: 9, cached: true },
		compaction: { requestReserve: undefined, cacheSensitiveModels: ['openai-codex/gpt-6.1-sol'] },
	} as any);
	try {
		const original = h.session.agent.streamFunction;
		let count = 0;
		const sessionIds: (string | undefined)[] = [];
		const native = (m: any, c: any, o: any) => {
			const num = ++count;
			sessionIds.push(o?.sessionId);
			if (num === 1) { void o?.onProviderStreamEvent?.({ timings: { prompt_n: 1, cache_n: 1 } }, m); return original(m, c, o); }
			return streamSimple({ ...m, baseUrl }, c, { ...o, apiKey: 'stub', maxRetries: 0, fetch: realFetch });
		};
		const wrap = coldCutStream(native as any, h.compactionHandle().coldArm, h.compactionHandle().coldMark);
		h.session.agent.streamFunction = (m, c, o) => wrap(m, c, o);
		const result = await h.run();
		const persisted = readFileSync(h.manager.getSessionFile()!, 'utf8').trim().split('\n').map(line => JSON.parse(line));
		const coldSaved = persisted.filter((e: any) => e.type === 'compaction' && e.details?.diagnosticReceipt?.reason === COLD_CUT_REASON);
		expect(sessionIds.every(id => typeof id === 'string' && id.length > 0), 'session id present on every request').toBe(true);
		expect(requests.length).toBe(2);
		expect(requests[0].return_progress).toBe(true); // the cut request asks for progress reports
		expect(requests[1].return_progress).toBeUndefined(); // the resend after install does not
		expect(result.last?.stopReason).toBe('stop');
		expect(coldSaved).toHaveLength(1);
	} finally {
		await h.cleanup();
		server.close();
	}
});
