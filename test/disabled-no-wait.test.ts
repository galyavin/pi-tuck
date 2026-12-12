import { expect, test, vi } from 'vitest';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

// The models.json check can stay pending for a long time (it asks a question). With compaction off, a request must not wait on it.
vi.mock('../src/config-check', async importOriginal => ({ ...await importOriginal<typeof import('../src/config-check')>(), pendingCheck: new Promise<void>(() => {}) }));

test('D1: with compaction off a request does not wait for the model check; with it on, it does', async () => {
 const { installCompaction } = await import('../src/compaction');
 const events: Record<string, ((e: unknown, c: unknown) => unknown)[]> = {};
 const pi = { on: (k: string, f: (e: unknown, c: unknown) => unknown) => { (events[k] ??= []).push(f); }, getActiveTools: () => [], getAllTools: () => [], setActiveTools() {}, registerCommand() {}, registerTool() {}, appendEntry() {} } as unknown as ExtensionAPI;
 let enabled = false;
 const handle = await installCompaction(pi, { settings: { getCompactionSettings: () => ({ enabled }) } as never });
 const ctx = { model: { api: 'openai-completions', provider: 'f', id: 'f', reasoning: true, contextWindow: 230000, maxTokens: 65536 }, sessionManager: { getBranch: () => [] } } as unknown as ExtensionContext;
 const request = () => Promise.race([events.before_provider_request![0]!({ payload: { max_completion_tokens: 65536, messages: [{ role: 'user', content: 'go' }] } }, ctx), new Promise(resolve => setTimeout(() => resolve('waiting'), 50))]);
 try {
  expect(await request()).toBeUndefined();
  enabled = true;
  expect(await request()).toBe('waiting');
 } finally { await handle.close(); }
});
