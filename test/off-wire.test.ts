import { expect, test } from 'vitest';
import { SessionManager, SettingsManager, convertToLlm, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream, type Api, type Model } from '@earendil-works/pi-ai';
import { COLD_SERVER_ENTRY, installCompaction } from '../src/compaction';
import { coldCutStream } from '../src/cold-cut';

// Port of stefan's l4wire.mjs: a switch-off while the payload is being built leaves the payload without return_progress.
const model = { api: 'openai-completions', provider: 'fixture', id: 'fixture', contextWindow: 230000, maxTokens: 65536, reasoning: true } as unknown as Model<Api>;

async function wired(armSaved: boolean, flipDuringPayload: 'off' | 'on' | undefined) {
 const manager = SessionManager.inMemory(process.cwd()), events: Record<string, ((e: unknown, c: unknown) => unknown)[]> = {};
 const pi = { on: (k: string, f: (e: unknown, c: unknown) => unknown) => { (events[k] ??= []).push(f); }, registerCommand() {}, registerTool() {}, getSettings: () => ({}), getAllTools: () => [], getActiveTools: () => [], setActiveTools() {},
  appendEntry: (k: string, d: unknown) => manager.appendCustomEntry(k, d) } as unknown as ExtensionAPI;
 const ctx = { cwd: process.cwd(), abort() {}, model, sessionManager: manager, getSystemPrompt: () => 'system', ui: { notify() {} } } as unknown as ExtensionContext;
 const send = async (k: string, d: unknown) => { for (const f of events[k] ?? []) await f(d, ctx); };
 const settings = SettingsManager.inMemory({ compaction: { enabled: flipDuringPayload !== 'on', reserveTokens: 32768, keepRecentTokens: 20000 } });
 const h = await installCompaction(pi, { settings });
 try {
  await send('session_start', { type: 'session_start', reason: 'resume' });
  const answer = { role: 'assistant', content: [{ type: 'text', text: 'ok' }], provider: model.provider, model: model.id, api: model.api, stopReason: 'stop', timestamp: 0,
   usage: { input: 100, output: 1, cacheRead: 9900, cacheWrite: 0, totalTokens: 10001, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  for (let i = 0; i < 6; i++) { manager.appendMessage({ role: 'user', content: 'hi', timestamp: 0 }); manager.appendMessage(answer as never); }
  if (armSaved) manager.appendCustomEntry(COLD_SERVER_ENTRY, { provider: model.provider, id: model.id, api: model.api });
  const messages = [{ role: 'user' as const, content: 'go', timestamp: 0 }];
  await send('agent_start', {}); await send('context_with_system', { messages });
  let pending: Promise<unknown> | undefined;
  const native = (m: Model<Api>, _c: unknown, o: { onPayload: (p: unknown, m: Model<Api>) => Promise<unknown> }) => {
   const res = createAssistantMessageEventStream();
   const raw = { stream: true, max_completion_tokens: 65536, messages };
   pending = o.onPayload(raw, m).then(v => { res.push({ type: 'done', reason: 'stop', message: answer as never }); res.end(); return v ?? raw; });
   return res;
  };
  const request = (payload: unknown) => events.before_provider_request![0]!({ payload }, ctx);
  const stream = coldCutStream(native as never, (m, c, session) => h.coldArm(m, c, session), h.coldMark);
  const result = stream(model, { messages: convertToLlm(messages) } as never, { onPayload: request, sessionId: manager.getSessionId() } as never);
  if (flipDuringPayload === 'off') settings.applyOverrides({ compaction: { enabled: false } });
  if (flipDuringPayload === 'on') settings.applyOverrides({ compaction: { enabled: true } });
  const wire = await pending as Record<string, unknown>;
  for await (const _ of result) { void _; }
  return wire;
 } finally { await h.close(); }
}

test('wire: switched off while the payload is built, the stream is sent without return_progress (and with the cap unchanged by pi-tuck)', async () => {
 const wire = await wired(true, 'off');
 expect(wire).not.toHaveProperty('return_progress');
 expect(wire.max_completion_tokens).toBe(65536);
});

test('wire: on throughout, an armed saved-server request asks for progress reports', async () => {
 expect(await wired(true, undefined)).toHaveProperty('return_progress', true);
});

test('wire: off at the start and switched on while the payload is built, the request was never armed and goes out plain', async () => {
 const wire = await wired(true, 'on');
 expect(wire).not.toHaveProperty('return_progress');
});
