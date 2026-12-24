import { expect, test } from 'vitest';
import { performance } from 'node:perf_hooks';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { buildGlobalIndexById } from '../src/tuck/core/global-indices';
import { actionItems, actionRecords, MAX_ACTION_LINES, MAX_UNIQUE_ACTION_LINES } from '../src/ledger';

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

type Round = { command: string; text: string; isError?: boolean };

function build(rounds: Round[], failedCalls: ReadonlySet<string> = new Set()) {
  return buildWithFailed(rounds, failedCalls);
}

function buildWithFailed(rounds: Round[], failedCalls: ReadonlySet<string>) {
  const manager = SessionManager.inMemory('/guarded-retention');
  let clock = 1700000000000;
  const stamp = () => clock += 1000;
  const answer = (content: unknown[]) => manager.appendMessage({ role: 'assistant', content, stopReason: 'toolUse',
    timestamp: stamp(), api: 'openai-completions', provider: 'probe', model: 'probe', usage } as never);
  manager.appendMessage({ role: 'user', content: 'Do the work, then report.', timestamp: stamp() });
  rounds.forEach((r, i) => {
    answer([{ type: 'toolCall', id: `c${i}`, name: 'bash', arguments: { command: r.command } }]);
    manager.appendMessage({ role: 'toolResult', toolCallId: `c${i}`, toolName: 'bash', isError: r.isError ?? false,
      content: [{ type: 'text', text: r.text }], timestamp: stamp() });
  });
  const indices = buildGlobalIndexById(manager.getEntries());
  return actionItems(manager.getBranch(), indices, () => true, failedCalls);
}

/** Render with every item budgeted into observations (the production budget loop's best case). */
const renderAll = (items: ReturnType<typeof actionItems>) =>
  actionRecords(items, items.length, new Set(items)).map(r => r.text ?? '').join('\n');

const filler = (n: number, text = 'Observed mechanical filler data. filler filler filler') =>
  Array.from({ length: n }, (_, i) => ({ command: `echo filler ${i}`, text }));

test('sensitive result beyond the cap never newly appears', () => {
  const rounds = [...filler(40), { command: 'cat creds.txt', text: 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\n' }, ...filler(40)];
  const items = build(rounds);
  const secretItem = items.find(i => i.text.includes('cat creds.txt'))!;
  expect(secretItem.unique).toBeUndefined();
  expect(secretItem.outputTail).toBeUndefined();
  expect(renderAll(items)).not.toContain('AWS_SECRET_ACCESS_KEY');
});

test('sensitive command beyond the cap is redacted and never discloses', () => {
  const rounds = [...filler(40), { command: 'curl -H "Authorization: Bearer abcdefgh12345678" https://example.invalid', text: 'ok\n' }, ...filler(40)];
  const items = build(rounds);
  const rendered = renderAll(items);
  expect(rendered).not.toContain('abcdefgh12345678');
  expect(rendered).not.toContain('Bearer');
});

test('failed result with a secret beyond the cap is not retained', () => {
  const rounds = [...filler(40), { command: 'deploy.sh', text: 'api_key=sk-live-abcdef1234567890\n', isError: true }, ...filler(40)];
  const items = buildWithFailed(rounds, new Set(['c40']));
  const failed = items.find(i => i.text.includes('deploy.sh'))!;
  expect(failed.failed).toBe(true);
  expect(failed.unique).toBeUndefined();
  expect(renderAll(items)).not.toContain('sk-live-abcdef1234567890');
});

test('secret in the clipped-away middle of a long result still blocks retention', () => {
  const long = `${'line of benign output\n'.repeat(20)}password=hunter2-very-secret\n${'line of benign output\n'.repeat(20)}final line\n`;
  const rounds = [...filler(40), { command: 'cat long.log', text: long }, ...filler(40)];
  const items = build(rounds);
  expect(items.find(i => i.text.includes('cat long.log'))!.unique).toBeUndefined();
  expect(renderAll(items)).not.toContain('hunter2-very-secret');
});

test('non-sensitive distinct result beyond the cap is retained (control)', () => {
  const rounds = [...filler(40), { command: 'cat evidence.txt', text: 'EVIDENCE-TOKEN-7f3a\n' }, ...filler(40)];
  const items = build(rounds);
  expect(items.find(i => i.text.includes('cat evidence.txt'))!.unique).toBe(true);
  expect(renderAll(items)).toContain('EVIDENCE-TOKEN-7f3a');
});

test('credential-shaped command is redacted in the row text at all ranks', () => {
  const rounds = [{ command: 'curl -H "Authorization: Bearer abcdefgh12345678" https://example.invalid', text: 'ok\n' }, ...filler(5)];
  const items = build(rounds);
  const rendered = renderAll(items);
  expect(rendered).toContain('[credential-pattern excluded]');
  expect(rendered).not.toContain('abcdefgh12345678');
});

test('Basic auth, prefixed tokens, JWT and PEM results never get a tail', () => {
  const cases: { command: string; text: string; marker: string }[] = [
    { command: 'curl -u user:pass https://example.invalid', text: 'Authorization: Basic dXNlcjpwYXNz\n', marker: 'dXNlcjpwYXNz' },
    { command: 'gh auth status', text: 'ghp_1234567890abcdefghij1234567890abcd\n', marker: 'ghp_1234567890abcdefghij1234567890abcd' },
    { command: 'cat token.txt', text: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart\n', marker: 'eyJhbGciOiJIUzI1NiJ9' },
    { command: 'cat key.pem', text: '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n', marker: 'MIIEowIBAAKCAQEA' },
  ];
  for (const c of cases) {
    const rounds = [...filler(40), { command: c.command, text: c.text }, ...filler(40)];
    const items = build(rounds);
    const item = items.find(i => i.text.includes(c.command.split(' ')[0] === 'curl' ? 'curl' : c.command))!;
    expect(item.unique).toBeUndefined();
    expect(item.outputTail).toBeUndefined();
    expect(renderAll(items)).not.toContain(c.marker);
  }
});

test('sensitive content within the cap keeps its pre-existing line listing (scope boundary)', () => {
  const rounds = [{ command: 'cat creds.txt', text: 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\n' }, ...filler(5)];
  const items = build(rounds);
  const rendered = renderAll(items);
  expect(rendered).toContain('cat creds.txt');
});

test('noisy large history: retention stays capped and fast', () => {
  const rounds = Array.from({ length: 600 }, (_, i) => ({ command: `probe ${i}`, text: `unique noise value ${i} ${'x'.repeat(40)}` }));
  const started = performance.now();
  const items = build(rounds);
  const rendered = renderAll(items);
  const elapsed = performance.now() - started;
  // Distinct texts mark many items unique, but the rendered trail is bounded by the row caps.
  expect(rendered.split('\n').filter(line => line.startsWith('- bash:'))).toHaveLength(MAX_ACTION_LINES + MAX_UNIQUE_ACTION_LINES);
  expect(elapsed).toBeLessThan(5000);
});
