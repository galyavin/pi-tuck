import { expect, test } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness } from './budget-fixture';
import { requestBytes } from './request-bytes';
import { ServerCapacity } from '../src/server-capacity';

// llama.cpp's refusal as real Pi's openai-completions stream exposes it (captured from llama-server on bee, 2026-12-12, 2,048-token context).
const LLAMA_REFUSAL = '400 {"error":{"code":400,"message":"request (18919 tokens) exceeds the available context size (2048 tokens), try increasing it","type":"exceed_context_size_error","n_prompt_tokens":18919,"n_ctx":2048}}';

/** The real owner, against a fake server, for the harness model defined as a models.json openai-completions provider. */
const owner = (root: string, servingContextLength?: number) => {
 const dir = mkdtempSync(join(tmpdir(), 'pi-tuck-capacity-plan-'));
 writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { 'openai-codex': { baseUrl: 'http://ollama.test:11434/v1', api: 'openai-completions', models: [{ id: 'gpt-6.1-sol' }] } } }));
 const calls: string[] = [];
 const fetchImpl = (async (url: string) => {
  calls.push(url);
  return url.endsWith('/api/show') ? new Response(JSON.stringify({ serving_context_length: servingContextLength })) : new Response(root);
 }) as unknown as typeof fetch;
 return { calls, capacity: new ServerCapacity({ agentDir: dir, fetch: fetchImpl }) };
};

type Extra = Partial<Parameters<typeof harness>[0]>;
const run = async (window: number, capacity?: ServerCapacity, extra: Extra = {}) => {
 const requests: unknown[] = [];
 const h = await harness({ at: 'prompt', complete: 60000, limits: { contextWindow: window, maxTokens: 8192 }, host: 0, reserveTokens: 16384, stableHost: true,
  modelApi: 'openai-completions', onWire: ctx => requests.push(structuredClone(ctx)), compaction: { capacity }, ...extra });
 try {
  await h.run();
  // Tier lines quote fresh entry ids; normalize them so two runs of the same input compare byte-identical.
  const normalized = (text: string) => text.replace(/#[0-9a-f]{6,10}:/g, '#ID:').replace(/\(source [0-9a-f]{6,10}\)/g, '(source ID)');
  return { requests: requests.map(r => normalized(requestBytes(r, h.dir))), cuts: h.compactions().length, faults: [...h.faults], notices: [...h.notices] };
 } finally { await h.cleanup(); }
};

test('a verified Ollama window plans exactly as the same window declared, through the real owner', async () => {
 const declared = await run(65536);
 expect(declared.cuts).toBeGreaterThan(0);
 expect(declared.faults).toEqual([]);
 expect((await run(131072)).cuts).toBe(0); // the declared window alone would not cut
 const { calls, capacity } = owner('Ollama is running', 65536);
 expect(await run(131072, capacity)).toEqual(declared);
 expect(calls.filter(c => c.endsWith('/api/show')).length).toBeGreaterThan(0); // the harness model keeps its catalogue base URL
});

test('refusing servers stay byte-identical: the captured llama.cpp 400 with the owner present', async () => {
 const refusing: Extra = { providerWindow: 49152, rejectOverWindow: true, rejectWith: LLAMA_REFUSAL };
 const { calls, capacity } = owner('llama.cpp server');
 const today = await run(131072, undefined, refusing);
 expect(today.notices.join('\n') + today.faults.join('\n')).not.toBe('');
 expect(await run(131072, capacity, refusing)).toEqual(today);
 expect(calls.map(c => new URL(c).pathname.endsWith('/api/show'))).toEqual([false]); // the root once: not Ollama, so nothing else
});

test('a verified window too small to plan in is stated, not run with one-token replies', async () => {
 const { capacity } = owner('Ollama is running', 4096);
 const small = await run(131072, capacity);
 expect(small.requests).toEqual([]);
 expect(small.faults.join('\n')).toMatch(/cannot fit|exceed/);
 expect(small).toEqual(await run(4096));
});
