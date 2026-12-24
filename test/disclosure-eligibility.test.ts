import { expect, test } from 'vitest';
import { SessionManager, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { fileObservations, isSensitivePath } from '../src/content-observations';
import { actionItems, actionRecords } from '../src/ledger';
import { conversationTokens } from '../src/budget';
import { tuck, tuckObservedDraft } from '../src/tuck';
import { buildGlobalIndexById } from '../src/tuck/core/global-indices';

const assistant = (content: unknown[]) => ({ role: 'assistant' as const, content, stopReason: 'toolUse',
  api: 'openai-responses', provider: 'openai', model: 'm', timestamp: 0,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });

function fixture() {
  const manager = SessionManager.inMemory('/disclosure-eligibility');
  let nextCall = 0;
  const call = (name: string, args: Record<string, unknown>) => {
    const id = `c${nextCall++}`;
    manager.appendMessage(assistant([{ type: 'toolCall', id, name, arguments: args }]) as never);
    return id;
  };
  const result = (toolCallId: string, toolName: string, text: string, isError = false) => manager.appendMessage({
    role: 'toolResult', toolCallId, toolName, timestamp: 0, isError, content: [{ type: 'text', text }],
  });
  const run = (name: string, args: Record<string, unknown>, text = 'ok', isError = false) => result(call(name, args), name, text, isError);
  const observations = (paths: string[]) => {
    const entries = manager.getBranch();
    return fileObservations(new Set(paths), entries, buildGlobalIndexById(entries), new Set());
  };
  const items = () => {
    const entries = manager.getBranch();
    return actionItems(entries, buildGlobalIndexById(entries), () => true, new Set());
  };
  return { manager, call, result, run, observations, items };
}

const SECRET_DEFS = 'export const API_KEY = "sk-live-abcdefgh1234";\nexport const SECRET_TOKEN = "hunter2";\n';

test('isSensitivePath covers the CTO list', () => {
  for (const p of ['secret.txt', 'config/secrets.json', '.env', '.env.local', 'prod.pem', 'server.key', 'cert.p12', 'bundle.pfx',
    'id_rsa', '.ssh/id_ed25519', '.netrc', '.aws/credentials'])
    expect(isSensitivePath(p), p).toBe(true);
  for (const p of ['src/index.ts', 'engine.go', 'home/.ssh/config', '.ssh/known_hosts', 'notes/readme.md'])
    expect(isSensitivePath(p), p).toBe(false);
  // Poppy's rule also flags id_rsa.pub by basename; safe direction.
  expect(isSensitivePath('.ssh/id_rsa.pub')).toBe(true);
});

test('read secret.txt yields no definition excerpt, recent or old', () => {
  const f = fixture();
  f.run('read', { path: 'secret.txt' }, SECRET_DEFS);
  expect(f.observations(['secret.txt']).has('secret.txt')).toBe(false);
  // Old: many intervening reads, still no excerpt.
  for (let i = 0; i < 80; i++) f.run('read', { path: `src/f${i}.ts` }, 'export const x = 1;\n');
  expect(f.observations(['secret.txt']).has('secret.txt')).toBe(false);
});

test('read .env with export const API_KEY yields no excerpt', () => {
  const f = fixture();
  f.run('read', { path: '.env' }, 'export const API_KEY = "sk-live-abcdefgh1234";\n');
  expect(f.observations(['.env']).has('.env')).toBe(false);
});

test('normal source file still renders definitions (control)', () => {
  const f = fixture();
  f.run('read', { path: 'src/engine.ts' }, 'export const Engine = 1;\nexport function run() {}\n');
  const obs = f.observations(['src/engine.ts']);
  expect(obs.has('src/engine.ts')).toBe(true);
  expect(obs.get('src/engine.ts')!.text).toContain('export const Engine');
});

test('credential-shaped content in an innocently named file yields no excerpt', () => {
  const f = fixture();
  f.run('read', { path: 'src/notes.ts' }, 'export const note = "password=hunter2";\n');
  expect(f.observations(['src/notes.ts']).has('src/notes.ts')).toBe(false);
});

test('write to a sensitive path yields no observation', () => {
  const f = fixture();
  f.run('write', { path: 'config/credentials.json', content: 'export const TOKEN = "abc";\n' });
  expect(f.observations(['config/credentials.json']).has('config/credentials.json')).toBe(false);
});

test('bash cat secret.txt yields no output tail, recent or old', () => {
  const f = fixture();
  f.run('bash', { command: 'cat secret.txt' }, 'harmless looking line\nsecond line\nthird line\n');
  expect(f.items().find(i => i.text.includes('cat secret.txt'))!.outputTail).toBeUndefined();
  for (let i = 0; i < 60; i++) f.run('bash', { command: `echo filler ${i}` }, `filler ${i}\n`);
  expect(f.items().find(i => i.text.includes('cat secret.txt'))!.outputTail).toBeUndefined();
});

test('bash with credential-shaped output yields no tail (content gate)', () => {
  const f = fixture();
  f.run('bash', { command: 'cat notes.txt' }, 'api_key=sk-live-abcdefgh1234\nline two\nline three\n');
  expect(f.items()[0]!.outputTail).toBeUndefined();
});

test('bash ordinary output still renders a tail (control)', () => {
  const f = fixture();
  f.run('bash', { command: 'npm test' }, 'Tests: 128 passed\nErrors: 0\n');
  expect(f.items()[0]!.outputTail).toBe('Tests: 128 passed\nErrors: 0');
});

test('carried summary re-applies the guard when room grows', () => {
  const f = fixture();
  f.manager.appendMessage({ role: 'user', content: 'Do the work, then report.', timestamp: 0 } as never);
  f.run('read', { path: 'secret.txt' }, SECRET_DEFS);
  for (let i = 0; i < 200; i++) f.run('bash', { command: `echo filler ${i}` }, `filler ${i} ` + 'y'.repeat(780) + '\n');
  f.manager.appendMessage({ role: 'user', content: 'CURRENT_PROMPT: Preserve this entire input.', timestamp: 0 } as never);
  f.manager.appendMessage(assistant([{ type: 'text', text: 'RECENT_STATE: observed and ready.' }]) as never);
  const ctx = { sessionManager: f.manager, cwd: '/disclosure-eligibility', model: { contextWindow: 131072, maxTokens: 16384 } } as unknown as ExtensionContext;
  const draft = (room: number, previousSummary?: string) => tuckObservedDraft(tuck,
    { branchEntries: f.manager.getBranch(), tokensBefore: conversationTokens(f.manager.buildSessionProjection().messages), previousSummary },
    ctx, 131072 - room, conversationTokens, {}, true);
  const tight = draft(6000);
  if (!tight.compaction) throw new Error(tight.unavailable);
  expect(tight.compaction.summary).not.toContain('sk-live-abcdefgh1234');
  const generous = draft(60000, tight.compaction.summary);
  if (!generous.compaction) throw new Error(generous.unavailable);
  expect(generous.compaction.summary).not.toContain('sk-live-abcdefgh1234');
  expect(generous.compaction.summary).not.toContain('SECRET_TOKEN');
});
