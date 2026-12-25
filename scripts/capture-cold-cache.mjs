// One real cold-cache wire capture from the Studio engine, for the fake-server fixture.
// Usage: node scripts/capture-cold-cache.mjs <out.json> <engine-label>
// Reads the mac-studio provider from ~/.pi/agent/models.json (apiKey is a `!cat` command there).
// Sends one request with return_progress set the way cold-cut.ts sets it, through pi-ai's
// openai-completions adapter, and records the raw request body and raw SSE response.
import { readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';

const [out, engineLabel] = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(process.env.HOME + '/.pi/agent/models.json', 'utf8'));
const provider = cfg.providers['mac-studio'];
const spec = provider.models.find(m => m.id === 'main');
const apiKey = provider.apiKey.startsWith('!') ? execSync(provider.apiKey.slice(1), { encoding: 'utf8' }).trim() : provider.apiKey;

const model = {
	id: spec.id, name: spec.name, api: provider.api, provider: 'mac-studio',
	baseUrl: provider.baseUrl, reasoning: spec.reasoning, input: spec.input,
	contextWindow: spec.contextWindow, maxTokens: spec.maxTokens, cost: spec.cost,
	thinkingLevelMap: spec.thinkingLevelMap, compat: spec.compat,
};

const filler = ('The quick brown fox jumps over the lazy dog. '.repeat(120) + '\n').repeat(12);
const context = {
	systemPrompt: 'You are a test harness. Answer briefly.',
	messages: [{ role: 'user', content: filler + '\nReply with the single word: captured', timestamp: Date.now() }],
	tools: [],
};

let requestBody = null;
const events = [];
const captureFetch = async (url, init) => {
	requestBody = JSON.parse(init.body);
	const res = await fetch(url, init);
	const text = await res.text();
	for (const line of text.split('\n')) if (line.startsWith('data:')) events.push(line.slice(5).trim());
	return new Response(text, { status: res.status, headers: res.headers });
};

const stream = streamSimple(model, context, {
	apiKey, maxRetries: 0, fetch: captureFetch,
	onPayload: (payload) => { if (payload && typeof payload === 'object' && payload.stream === true) payload.return_progress = true; },
});
for await (const event of stream) { /* drain */ }
const result = await stream.result();

writeFileSync(out, JSON.stringify({
	source: 'live Studio engine, one request after the Splash switch (caches empty)',
	engine: engineLabel,
	capturedAt: new Date().toISOString(),
	model: { id: model.id, api: model.api, baseUrl: model.baseUrl },
	request: requestBody,
	sseEvents: events,
	stopReason: result.stopReason,
}, null, 1) + '\n');
console.log('captured', events.length, 'events, stopReason', result.stopReason, '->', out);
