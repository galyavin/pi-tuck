import { expect, test } from 'vitest';
import { harness } from './budget-fixture';
import { installCompaction } from '../src/compaction';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Api, Model, TranscriptContext } from '@earendil-works/pi-ai';
import { ACT_NOW } from '../src/recovery-turn';

test.each(['prompt', 'tool'] as const)('D6: with auto-compaction disabled native sends above the hard line at %s, and pi-tuck sends the identical request', async at => {
 const run = async (plainPi: boolean) => {
  const h = await harness({ at, complete: 20000, fresh: at === 'tool' ? 30000 : undefined, limits: { contextWindow: 16384, maxTokens: 2048 }, providerWindow: 16384, host: 0, reserveTokens: 0,
   compactionEnabled: false, plainPi, stableHost: true, fingerprintWire: true });
  try {
   await h.run();
   return { requests: h.state.requests, wire: h.state.requestFingerprints, cuts: h.compactions().length, faults: [...h.faults], clips: h.state.clips, notices: h.notices };
  } finally { await h.cleanup(); }
 };
 const native = await run(true);
 expect(native.requests).toBe(at === 'prompt' ? 1 : 2);
 expect(native.cuts).toBe(0);
 expect(native.faults).toEqual([]);
 expect(await run(false)).toEqual(native);
});

// D1: off is off. The handlers are driven directly (the harness does not run before_provider_request), as in the L4 probes.
async function direct() {
 const entries: string[] = [], notices: string[] = [], events: Record<string, ((e: unknown, c: unknown) => unknown)[]> = {};
 const pi = { on: (k: string, f: (e: unknown, c: unknown) => unknown) => { (events[k] ??= []).push(f); }, getActiveTools: () => [], getAllTools: () => [], setActiveTools() {}, registerCommand() {}, registerTool() {},
  appendEntry: (kind: string) => { entries.push(kind); } } as unknown as ExtensionAPI;
 const state = { enabled: true, active: true };
 const handle = await installCompaction(pi, { settings: { getCompactionSettings: () => ({ enabled: state.enabled }) } as never, active: () => state.active });
 const ctx = { model: { api: 'openai-completions', provider: 'fixture', id: 'fixture', reasoning: true, contextWindow: 230000, maxTokens: 65536 }, sessionManager: { getBranch: () => [] },
  hasUI: true, ui: { notify: (m: string) => { notices.push(m); } } } as unknown as ExtensionContext;
 const body = (extra: Record<string, unknown> = {}, last = 'go') => ({ max_completion_tokens: 65536, messages: [{ role: 'user', content: last }], ...extra });
 const request = (payload: unknown = body()) => events.before_provider_request![0]!({ payload }, ctx) as Promise<Record<string, unknown> | undefined>;
 const send = async (name: string, event: unknown) => { for (const f of events[name] ?? []) await f(event, ctx); };
 const length = { message: { role: 'assistant', content: [{ type: 'text', text: 'unfinished' }], stopReason: 'length', usage: { output: 1 } } };
 return { entries, notices, state, handle, ctx, body, request, send, length };
}

test('D1: on, then off in the middle of a request, then off: the request goes out unchanged once off', async () => {
 const d = await direct();
 try {
  expect((await d.request())?.max_completion_tokens).toBe(32768);
  const underway = d.request(); d.state.enabled = false;
  expect(await underway).toBeUndefined();
  expect(await d.request()).toBeUndefined();
  expect(await d.request(d.body({ max_tokens: 65536, chat_template_kwargs: { reasoning_effort: 'high' } }, ACT_NOW))).toBeUndefined();
  d.state.enabled = true; d.state.active = false;
  expect(await d.request()).toBeUndefined();
  d.state.active = true;
  expect((await d.request())?.max_completion_tokens).toBe(32768);
 } finally { await d.handle.close(); }
});

test('D1: the host being inactive during the model-check await passes the request through', async () => {
 const d = await direct();
 try { const underway = d.request(); d.state.active = false; expect(await underway).toBeUndefined(); } finally { await d.handle.close(); }
});

test('D1: a server timing mark seen while off writes nothing to the session', async () => {
 const d = await direct();
 try {
  d.state.enabled = false; d.handle.coldMark()(d.ctx.model as never);
  await d.send('message_end', d.length);
  expect(d.entries).toEqual([]);
  d.state.enabled = true; d.handle.coldMark()(d.ctx.model as never);
  await d.send('message_end', d.length);
  expect(d.entries).toEqual(['pi-tuck-progress-server']);
 } finally { await d.handle.close(); }
});

test('D1: a length stop recorded while off or inactive gives no notice after an active settle', async () => {
 for (const off of ['enabled', 'active'] as const) {
  const d = await direct();
  try {
   d.state[off] = false;
   await d.send('message_end', d.length);
   d.state[off] = true;
   await d.send('agent_settled', {});
   expect(d.notices, off).toEqual([]);
  } finally { await d.handle.close(); }
 }
 const d = await direct();
 try { await d.send('message_end', d.length); await d.send('agent_settled', {}); expect(d.notices).toHaveLength(1); } finally { await d.handle.close(); }
});

test('D1: a cold-cache candidate armed while on is dropped once compaction is switched off', async () => {
 const run = async (flip: boolean) => {
  const h = await harness({ at: 'tool', host: 100, systemTokens: 800, fresh: 2_000, keepRecent: 2_000, complete: 80_000, persist: true, limits: { contextWindow: 131_072, maxTokens: 16_384 },
   reserveTokens: 16_384, cutAtDefault: true, modelApi: 'openai-completions', lean: { kept: 3_000, growth: 0, replies: 9, cached: true },
   compaction: { requestReserve: undefined, cacheSensitiveModels: ['openai-codex/gpt-6.1-sol'] } });
  try {
   const scripted = h.session.agent.streamFunction, armed: boolean[] = []; let n = 0;
   h.session.agent.streamFunction = (m, c, o) => {
    if (++n === 2 && flip) h.settings.applyOverrides({ compaction: { enabled: false } });
    armed.push(Boolean(h.compactionHandle().coldArm(m as Model<Api>, c as TranscriptContext, o?.sessionId)));
    return scripted(m, c, o);
   };
   await h.run();
   return armed;
  } finally { await h.cleanup(); }
 };
 expect((await run(false))[1]).toBe(true);
 expect((await run(true))[1]).toBe(false);
});
