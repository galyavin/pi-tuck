import { afterEach, expect, test, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyPatch, checkModel, editText, findings, serverModel, stripComments, CONFIG_CHECK_ENTRY, serverEfforts, serverEffortsKey, installConfigCheck } from '../src/config-check';
import * as configCheck from '../src/config-check';
import { statusText } from '../src/status';

// Real /v1/models replies: mac-studio recorded 2026-11-20 (only the model entry was logged; the list wrapper is added) and 2026-11-26
// (after its change to a 272k window and two thinking levels), and m5-air recorded 2026-11-26.
const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', name), 'utf8'));
const recorded = fixture('mac-studio-models-20261120.json');
const current = fixture('mac-studio-models-20261126.json');
const m5 = fixture('m5-air-models-20261126.json');
const off = { off: null, minimal: null, low: null, medium: null };
const oldConfig = { id: 'main', name: 'Qwen', contextWindow: 131_072, reasoning: true, thinkingLevelMap: { ...off, high: null, xhigh: 'xhigh', max: null } };

test('reads the window and thinking levels the server reports', () => {
	expect(serverModel(recorded, 'main')).toEqual({ window: 131_072, efforts: ['xhigh'] });
	expect(serverModel(current, 'main')).toEqual({ window: 272_000, efforts: ['high', 'xhigh'] });
	expect(serverModel(m5, 'mba-main')).toEqual({ window: 98_304, efforts: ['high', 'xhigh'] });
	expect(serverModel(current, 'other')).toBeUndefined();
	// n_ctx_train is the training length, not what the server allows.
	expect(serverModel({ data: [{ id: 'x', n_ctx_train: 131_072, meta: { n_ctx_train: 131_072 } }] }, 'x')).toEqual({ window: undefined, efforts: undefined });
	expect(serverModel({ data: [{ id: 'x', n_ctx: 8_192 }] }, 'x')!.window).toBe(8_192);
});

test('the old mac-studio config against the server: a bigger window and an unmapped thinking level', () => {
	const found = findings(oldConfig, serverModel(current, 'main')!);
	expect(found.map(f => f.question)).toEqual([
		'Server allows 272k, config says 131k. Use 272k?',
		'Server thinking levels: high, xhigh; config enables: xhigh. Match the server?',
	]);
	expect(found[0]!.patch).toEqual({ contextWindow: 272_000 });
	expect(found[1]!.patch).toEqual({ thinkingLevelMap: { high: 'high' } });
	expect(found.map(f => f.server)).toEqual(['272000', 'high,xhigh']);
});

test('a config window above the server is unsafe and says so; a matching config finds nothing', () => {
	const [over] = findings({ contextWindow: 272_000, reasoning: true, thinkingLevelMap: { ...off, high: null, xhigh: 'xhigh', max: null } }, serverModel(recorded, 'main')!);
	expect(over!.question).toBe('Config says 272k, but the server allows only 131k: requests past 131k will fail. Use 131k?');
	expect(findings({ contextWindow: 98_304, reasoning: true, thinkingLevelMap: { ...off, high: 'high', xhigh: 'xhigh', max: null } }, serverModel(m5, 'mba-main')!)).toEqual([]);
	expect(findings({ contextWindow: 272_000, reasoning: true, thinkingLevelMap: { ...off, high: 'high', xhigh: 'xhigh', max: null } }, serverModel(current, 'main')!)).toEqual([]);
	// A level the server does not list is turned off; a non-reasoning model's levels are not compared.
	expect(findings({ contextWindow: 131_072, reasoning: true, thinkingLevelMap: { ...off, high: 'high', xhigh: 'xhigh', max: null } }, serverModel(recorded, 'main')!)[0]!.patch)
		.toEqual({ thinkingLevelMap: { high: null } });
	expect(findings({ contextWindow: 131_072, reasoning: false }, serverModel(recorded, 'main')!)).toEqual([]);
});

const temp = () => mkdtempSync(join(tmpdir(), 'pi-tuck-config-'));
const modelsFile = (dir: string, text?: string) => {
	const path = join(dir, 'models.json');
	writeFileSync(path, text ?? JSON.stringify({ providers: {
		'mac-studio': { baseUrl: 'http://studio.test/v1', api: 'openai-completions', apiKey: 'K', models: [{ ...oldConfig, maxTokens: 65_536, compat: { thinkingFormat: 'chat-template' } }] },
		other: { baseUrl: 'http://other.test/v1', models: [{ id: 'keep', contextWindow: 1 }] },
	} }, null, 2) + '\n');
	return path;
};

test('apply: a dated backup next to models.json, then only the reported fields change', () => {
	const dir = temp(), path = modelsFile(dir), before = readFileSync(path, 'utf8');
	const told = applyPatch(path, 'mac-studio', 'main', { contextWindow: 272_000, thinkingLevelMap: { high: 'high' } }, new Date('2026-11-26T05:30:00Z'));
	expect(told).toEqual({ outcome: 'updated', text: `pi-tuck: updated ${path} (backup ${path}.before-pi-tuck-20261126-053000). Restart Pi to use it.` });
	expect(readFileSync(`${path}.before-pi-tuck-20261126-053000`, 'utf8')).toBe(before);
	const after = JSON.parse(readFileSync(path, 'utf8')), was = JSON.parse(before);
	was.providers['mac-studio'].models[0].contextWindow = 272_000;
	was.providers['mac-studio'].models[0].thinkingLevelMap.high = 'high';
	expect(after).toEqual(was);
});

test('apply with comments in models.json: nothing written, the exact edit shown', () => {
	const dir = temp(), text = '// my models\n' + readFileSync(modelsFile(temp()), 'utf8'), path = modelsFile(dir, text);
	const told = applyPatch(path, 'mac-studio', 'main', { contextWindow: 272_000, thinkingLevelMap: { high: 'high' } });
	expect(told.outcome).toBe('edit shown');
	expect(told.text).toBe(`pi-tuck: ${path} has comments, so pi-tuck did not change it. In ${path}, provider "mac-studio", model "main": set thinkingLevelMap.high to "high"; set contextWindow to 272000. Then restart Pi.`);
	expect(readFileSync(path, 'utf8')).toBe(text);
	expect(readdirSync(dir)).toEqual(['models.json']);
	expect(JSON.parse(stripComments('{"a": "x // not a comment", /* b */ "c": 1}'))).toEqual({ a: 'x // not a comment', c: 1 });
	expect(editText('m.json', 'p', 'i', { contextWindow: 5 })).toBe('In m.json, provider "p", model "i": set contextWindow to 5.');
});

const addressing = (path: string) => {
	const file = JSON.parse(readFileSync(path, 'utf8')) as { providers: Record<string, { baseUrl?: string; models: { id?: string; baseUrl?: string }[] }> };
	const provider = file.providers['mac-studio']!;
	return { providerBase: provider.baseUrl, modelBase: provider.models.find(m => m.id === 'main')?.baseUrl };
};

test('5b-1: the provider moved between question and answer: nothing written for either, and the person is told why', () => {
	const dir = temp(), path = modelsFile(dir);
	const asked = addressing(path);
	const moved = JSON.parse(readFileSync(path, 'utf8')) as { providers: Record<string, { baseUrl: string }> };
	moved.providers['mac-studio']!.baseUrl = 'http://other-server.test/v1';
	writeFileSync(path, JSON.stringify(moved, null, 2) + '\n');
	const afterMove = readFileSync(path, 'utf8');
	const refused = applyPatch(path, 'mac-studio', 'main', { contextWindow: 272_000, thinkingLevelMap: { high: 'high' } },
		new Date('2026-11-26T05:31:00Z'), asked);
	expect(refused.outcome).toBe('unchanged');
	expect(refused.text).toMatch(/http:\/\/other-server\.test\/v1/);
	expect(refused.text).toMatch(/http:\/\/studio\.test\/v1/);
	expect(readFileSync(path, 'utf8')).toBe(afterMove);
	expect(readdirSync(dir)).toEqual(['models.json']);
});

test('5b-2: the same addressing at question and answer saves as today', () => {
	const dir = temp(), path = modelsFile(dir);
	const told = applyPatch(path, 'mac-studio', 'main', { contextWindow: 272_000 }, new Date('2026-11-26T05:30:00Z'), addressing(path));
	expect(told.outcome).toBe('updated');
	expect(JSON.parse(readFileSync(path, 'utf8')).providers['mac-studio'].models[0].contextWindow).toBe(272_000);
});

test('5b-4: a model entry carrying its own baseUrl saves when the file addressing is unchanged', () => {
	const dir = temp(), path = modelsFile(dir);
	const file = JSON.parse(readFileSync(path, 'utf8')) as { providers: Record<string, { models: { id: string; baseUrl?: string }[] }> };
	file.providers['mac-studio']!.models[0]!.baseUrl = 'http://model-entry.test/v1';
	writeFileSync(path, JSON.stringify(file, null, 2) + '\n');
	const told = applyPatch(path, 'mac-studio', 'main', { contextWindow: 272_000 }, new Date('2026-11-26T05:30:00Z'), addressing(path));
	expect(told.outcome).toBe('updated');
	expect(JSON.parse(readFileSync(path, 'utf8')).providers['mac-studio'].models[0].contextWindow).toBe(272_000);
});

test('5b-4: a model-entry baseUrl that changes between question and answer refuses the write', () => {
	const dir = temp(), path = modelsFile(dir);
	const file = JSON.parse(readFileSync(path, 'utf8')) as { providers: Record<string, { models: { id: string; baseUrl?: string }[] }> };
	file.providers['mac-studio']!.models[0]!.baseUrl = 'http://model-entry.test/v1';
	writeFileSync(path, JSON.stringify(file, null, 2) + '\n');
	const asked = addressing(path);
	file.providers['mac-studio']!.models[0]!.baseUrl = 'http://other-model.test/v1';
	writeFileSync(path, JSON.stringify(file, null, 2) + '\n');
	const refused = applyPatch(path, 'mac-studio', 'main', { contextWindow: 272_000 }, new Date('2026-11-26T05:31:00Z'), asked);
	expect(refused.outcome).toBe('unchanged');
	expect(JSON.parse(readFileSync(path, 'utf8')).providers['mac-studio'].models[0].contextWindow).toBe(131_072);
});

test('5b-5: comments in models.json: the move is checked first, before the edit-shown branch', () => {
	const dir = temp(), path = modelsFile(dir);
	const asked = addressing(path);
	const commented = '// moved\n' + readFileSync(path, 'utf8').replace('http://studio.test/v1', 'http://other-server.test/v1');
	writeFileSync(path, commented);
	const refused = applyPatch(path, 'mac-studio', 'main', { contextWindow: 272_000 }, new Date('2026-11-26T05:31:00Z'), asked);
	expect(refused.outcome).toBe('unchanged');
	expect(refused.text).not.toContain('has comments');
	expect(readFileSync(path, 'utf8')).toBe(commented);
});

afterEach(() => { vi.restoreAllMocks(); });

function session(dir: string, opts: { hasUI: boolean; answers?: boolean[]; body?: unknown; provider?: string; registry?: unknown; ask?: boolean }) {
	const entries: { customType: string; data: unknown }[] = [], notices: string[] = [], asked: string[] = [], urls: string[] = [], auths: unknown[] = [];
	const answers = [...(opts.answers ?? [])];
	const model = { ...oldConfig, provider: opts.provider ?? 'mac-studio', baseUrl: 'http://studio.test/v1', api: 'openai-completions', maxTokens: 65_536 };
	const ctx = {
		hasUI: opts.hasUI, model,
		modelRegistry: opts.registry ?? { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'K', headers: { 'X-Extra': '1' } }) },
		ui: { confirm: async (_t: string, q: string) => { asked.push(q); return answers.shift() ?? false; }, notify: (m: string) => { notices.push(m); } },
	};
	const pi = { appendEntry: (customType: string, data: unknown) => { entries.push({ customType, data }); } };
	const fetch = (async (url: string, init: { headers: unknown }) => { urls.push(url); auths.push(init.headers); return new Response(JSON.stringify(opts.body ?? current)); }) as never;
	return { run: () => checkModel(pi as never, ctx as never, { agentDir: dir, fetch, now: () => new Date('2026-11-26T05:30:00Z'), ask: opts.ask }), entries, notices, asked, urls, auths };
}

test('without a UI: the findings go to the session and /tuck, nothing to stdout or stderr, nothing written', async () => {
	const dir = temp(), path = modelsFile(dir), before = readFileSync(path, 'utf8');
	const out = vi.spyOn(process.stdout, 'write'), err = vi.spyOn(process.stderr, 'write');
	const s = session(dir, { hasUI: false });
	await s.run();
	expect(out).not.toHaveBeenCalled();
	expect(err).not.toHaveBeenCalled();
	expect(s.urls).toEqual(['http://studio.test/v1/models']);
	expect(s.auths).toEqual([{ Authorization: 'Bearer K', 'X-Extra': '1' }]);
	expect(s.entries).toEqual([{ customType: CONFIG_CHECK_ENTRY, data: { model: 'mac-studio/main', outcome: 'not asked (no UI)',
		lines: ['Server allows 272k, config says 131k. Use 272k.', 'Server thinking levels: high, xhigh; config enables: xhigh. Match the server.'] } }]);
	expect(readFileSync(path, 'utf8')).toBe(before);
	// The act-now request reads the listed efforts (1.11.0).
	expect(serverEfforts.get(serverEffortsKey('mac-studio/main', 'http://studio.test/v1'))).toEqual(['high', 'xhigh']);
	const status = statusText({ version: '1.6.0', active: true, branch: s.entries.map(e => ({ type: 'custom', ...e })), cutAt: undefined });
	expect(status).toContain('models.json check for mac-studio/main (not asked (no UI)):\n  Server allows 272k, config says 131k. Use 272k.\n  Server thinking levels');
});

test('with a UI: yes edits models.json and says restart; no is remembered for that server value only', async () => {
	const dir = temp(), path = modelsFile(dir);
	const first = session(dir, { hasUI: true, answers: [true, false] });
	await first.run();
	expect(first.asked).toHaveLength(2);
	expect(JSON.parse(readFileSync(path, 'utf8')).providers['mac-studio'].models[0].contextWindow).toBe(272_000);
	expect(first.notices).toEqual([`pi-tuck: updated ${path} (backup ${path}.before-pi-tuck-20261126-053000). Restart Pi to use it.`]);
	expect(JSON.parse(readFileSync(join(dir, 'pi-tuck.json'), 'utf8'))).toEqual({ configCheck: { 'mac-studio/main': { thinking: [{ value: 'high,xhigh', base: 'http://studio.test/v1' }] } } });
	expect(first.entries.at(-1)!.data).toMatchObject({ outcome: 'updated' });
	// The session still runs on the old window, so the window is asked again; the declined thinking levels are not.
	const second = session(dir, { hasUI: true, answers: [false] });
	await second.run();
	expect(second.asked).toEqual(['Server allows 272k, config says 131k. Use 272k?']);
	expect(JSON.parse(readFileSync(join(dir, 'pi-tuck.json'), 'utf8'))).toEqual({ configCheck: { 'mac-studio/main': { thinking: [{ value: 'high,xhigh', base: 'http://studio.test/v1' }], window: [{ value: '272000', base: 'http://studio.test/v1' }] } } });
	const third = session(dir, { hasUI: true });
	await third.run();
	expect(third.asked).toEqual([]);
	// A new server value asks again.
	const changed = { object: 'list', data: [{ ...current.data[0], max_model_len: 200_000, reasoning: { efforts: ['xhigh', 'max'] } }] };
	const fourth = session(dir, { hasUI: true, body: changed });
	await fourth.run();
	expect(fourth.asked).toHaveLength(2);
});

test('5b-1 end to end: the provider moves to server B between question and answer: nothing written, person told why', async () => {
	const dir = temp(), path = modelsFile(dir);
	const notices: string[] = [];
	const model = { ...oldConfig, provider: 'mac-studio', baseUrl: 'http://studio.test/v1', api: 'openai-completions', maxTokens: 65_536 };
	const ctx = {
		hasUI: true, model,
		modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'K', headers: {} }) },
		ui: {
			confirm: async () => {
				const moved = JSON.parse(readFileSync(path, 'utf8')) as { providers: Record<string, { baseUrl: string }> };
				moved.providers['mac-studio']!.baseUrl = 'http://other-server.test/v1';
				writeFileSync(path, JSON.stringify(moved, null, 2) + '\n');
				return true;
			},
			notify: (m: string) => { notices.push(m); },
		},
	};
	const fetch = (async () => new Response(JSON.stringify(current))) as never;
	await checkModel({ appendEntry: () => {} } as never, ctx as never, { agentDir: dir, fetch, now: () => new Date('2026-11-26T05:30:00Z') });
	const after = JSON.parse(readFileSync(path, 'utf8'));
	expect(after.providers['mac-studio'].baseUrl).toBe('http://other-server.test/v1');
	expect(after.providers['mac-studio'].models[0].contextWindow).toBe(131_072);
	expect(readdirSync(dir)).toEqual(['models.json']);
	expect(notices).toHaveLength(1);
	expect(notices[0]).toMatch(/http:\/\/other-server\.test\/v1/);
	expect(notices[0]).toMatch(/http:\/\/studio\.test\/v1/);
});

async function runCheck(dir: string, baseUrl: string, answers: boolean[], opts: { hasUI?: boolean; onConfirm?: () => void; body?: unknown } = {}) {
	const path = join(dir, 'models.json'), notices: string[] = [], asked: string[] = [];
	const queue = [...answers];
	const model = { ...oldConfig, provider: 'mac-studio', baseUrl, api: 'openai-completions', maxTokens: 65_536 };
	const ctx = {
		hasUI: opts.hasUI ?? true, model,
		modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'K', headers: {} }) },
		ui: { confirm: async (_t: string, q: string) => { asked.push(q); opts.onConfirm?.(); return queue.shift() ?? false; },
			notify: (m: string) => { notices.push(m); } },
	};
	const fetch = (async () => new Response(JSON.stringify(opts.body ?? current))) as never;
	await checkModel({ appendEntry: () => {} } as never, ctx as never, { agentDir: dir, fetch, now: () => new Date('2026-11-26T05:30:00Z') });
	return { path, notices, asked };
}
const moveProvider = (path: string, baseUrl: string) => {
	const file = JSON.parse(readFileSync(path, 'utf8')) as { providers: Record<string, { baseUrl: string }> };
	file.providers['mac-studio']!.baseUrl = baseUrl;
	writeFileSync(path, JSON.stringify(file, null, 2) + '\n');
};

test('5b-3: a no is scoped to its server: B asks after A declined, a fresh no on B quiets B alone', async () => {
	const dir = temp(), path = modelsFile(dir);
	const first = await runCheck(dir, 'http://studio.test/v1', [false, false]);
	expect(first.asked).toHaveLength(2);
	const stored = JSON.parse(readFileSync(join(dir, 'pi-tuck.json'), 'utf8')) as { configCheck: Record<string, Record<string, { value: string; base: string }[]>> };
	expect(stored.configCheck['mac-studio/main']!.window[0]!.base).toBe('http://studio.test/v1');
	moveProvider(path, 'http://other-server.test/v1');
	const second = await runCheck(dir, 'http://other-server.test/v1', [false, false]);
	expect(second.asked).toHaveLength(2);
	const afterB = JSON.parse(readFileSync(join(dir, 'pi-tuck.json'), 'utf8')) as { configCheck: Record<string, Record<string, { value: string; base: string }[]>> };
	expect(afterB.configCheck['mac-studio/main']!.window).toEqual(expect.arrayContaining([{ value: '272000', base: 'http://other-server.test/v1' }]));
	const third = await runCheck(dir, 'http://other-server.test/v1', []);
	expect(third.asked).toEqual([]);
	moveProvider(path, 'http://studio.test/v1');
	const fourth = await runCheck(dir, 'http://studio.test/v1', []);
	expect(fourth.asked).toEqual([]);
});

test('5b-6: an addressless no from an older version silences nothing; the fresh no is saved for this server only', async () => {
	const dir = temp(), path = modelsFile(dir);
	writeFileSync(join(dir, 'pi-tuck.json'), JSON.stringify({ cutAt: 0.8, configCheck: { 'mac-studio/main': { window: '272000' } } }, null, 2) + '\n');
	const first = await runCheck(dir, 'http://studio.test/v1', [false]);
	expect(first.asked).toHaveLength(2);
	const stored = JSON.parse(readFileSync(join(dir, 'pi-tuck.json'), 'utf8')) as { cutAt: number; configCheck: Record<string, Record<string, unknown>> };
	expect(stored.cutAt).toBe(0.8);
	expect(stored.configCheck['mac-studio/main']!.window).toEqual([{ value: '272000', base: 'http://studio.test/v1' }]);
	// Headless: an addressless no leaves pi-tuck.json alone.
	const dir2 = temp(); modelsFile(dir2);
	writeFileSync(join(dir2, 'pi-tuck.json'), JSON.stringify({ configCheck: { 'mac-studio/main': { window: '272000' } } }, null, 2) + '\n');
	const headless = await runCheck(dir2, 'http://studio.test/v1', [], { hasUI: false });
	expect(headless.asked).toEqual([]);
	expect(JSON.parse(readFileSync(join(dir2, 'pi-tuck.json'), 'utf8'))).toEqual({ configCheck: { 'mac-studio/main': { window: '272000' } } });
});

test('5b-7: answers are validated before anything is saved: a move voids a no alone and a mixed yes/no', async () => {
	const dir = temp(), path = modelsFile(dir);
	const moved = await runCheck(dir, 'http://studio.test/v1', [false], { onConfirm: () => moveProvider(path, 'http://other-server.test/v1') });
	expect(moved.asked).toHaveLength(2);
	expect(existsSync(join(dir, 'pi-tuck.json'))).toBe(false);
	expect(JSON.parse(readFileSync(path, 'utf8')).providers['mac-studio'].models[0].contextWindow).toBe(131_072);
	expect(moved.notices).toHaveLength(1);
	const dir2 = temp(), path2 = modelsFile(dir2);
	const mixed = await runCheck(dir2, 'http://studio.test/v1', [true, false], { onConfirm: () => moveProvider(path2, 'http://other-server.test/v1') });
	expect(mixed.asked).toHaveLength(2);
	expect(existsSync(join(dir2, 'pi-tuck.json'))).toBe(false);
	expect(JSON.parse(readFileSync(path2, 'utf8')).providers['mac-studio'].models[0].contextWindow).toBe(131_072);
});

test('5b-8: the file moves to server B during the fetch: the yes is refused, nothing written', async () => {
	const dir = temp(), path = modelsFile(dir);
	const model = { ...oldConfig, provider: 'mac-studio', baseUrl: 'http://studio.test/v1', api: 'openai-completions', maxTokens: 65_536 };
	const ctx = { hasUI: true, model, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'K', headers: {} }) },
		ui: { confirm: async () => true, notify: () => {} } };
	const fetch = (async () => { moveProvider(path, 'http://other-server.test/v1'); return new Response(JSON.stringify(current)); }) as never;
	await checkModel({ appendEntry: () => {} } as never, ctx as never, { agentDir: dir, fetch });
	expect(JSON.parse(readFileSync(path, 'utf8')).providers['mac-studio'].models[0].contextWindow).toBe(131_072);
	expect(readdirSync(dir)).toEqual(['models.json']);
});

test('5b-9: a sign-in override switches the effective server during confirm: the yes is refused', async () => {
	const dir = temp(), path = modelsFile(dir);
	const model = { ...oldConfig, provider: 'mac-studio', baseUrl: 'http://studio.test/v1', api: 'openai-completions', maxTokens: 65_536 };
	let calls = 0;
	const ctx = { hasUI: true, model,
		modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'K', headers: {}, ...(calls++ ? { baseUrl: 'http://other-server.test/v1' } : {}) }) },
		ui: { confirm: async () => true, notify: () => {} } };
	const fetch = (async () => new Response(JSON.stringify(current))) as never;
	await checkModel({ appendEntry: () => {} } as never, ctx as never, { agentDir: dir, fetch });
	expect(JSON.parse(readFileSync(path, 'utf8')).providers['mac-studio'].models[0].contextWindow).toBe(131_072);
});

test('5b-10: the model entry is removed during a no: pi-tuck.json records nothing', async () => {
	const dir = temp(), path = modelsFile(dir);
	const model = { ...oldConfig, provider: 'mac-studio', baseUrl: 'http://studio.test/v1', api: 'openai-completions', maxTokens: 65_536 };
	const ctx = { hasUI: true, model, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'K', headers: {} }) },
		ui: { confirm: async () => { const file = JSON.parse(readFileSync(path, 'utf8')); file.providers['mac-studio'].models = []; writeFileSync(path, JSON.stringify(file, null, 2) + '\n'); return false; }, notify: () => {} } };
	const fetch = (async () => new Response(JSON.stringify(current))) as never;
	await checkModel({ appendEntry: () => {} } as never, ctx as never, { agentDir: dir, fetch });
	expect(existsSync(join(dir, 'pi-tuck.json'))).toBe(false);
});

test('5b-12: the file moves inside the final lookup after a no: nothing is recorded', async () => {
	const dir = temp(), path = modelsFile(dir);
	const model = { ...oldConfig, provider: 'mac-studio', baseUrl: 'http://studio.test/v1', api: 'openai-completions', maxTokens: 65_536 };
	let calls = 0;
	const ctx = { hasUI: true, model,
		modelRegistry: { getApiKeyAndHeaders: async () => { if (++calls === 2) moveProvider(path, 'http://other-server.test/v1'); return { ok: true, apiKey: 'K', headers: {} }; } },
		ui: { confirm: async () => false, notify: () => {} } };
	const fetch = (async () => new Response(JSON.stringify(current))) as never;
	await checkModel({ appendEntry: () => {} } as never, ctx as never, { agentDir: dir, fetch });
	expect(existsSync(join(dir, 'pi-tuck.json'))).toBe(false);
});

test('5b-13: the file moves inside the final lookup after a mixed yes/no: nothing is written', async () => {
	const dir = temp(), path = modelsFile(dir);
	const model = { ...oldConfig, provider: 'mac-studio', baseUrl: 'http://studio.test/v1', api: 'openai-completions', maxTokens: 65_536 };
	let calls = 0;
	const answers = [true, false];
	const ctx = { hasUI: true, model,
		modelRegistry: { getApiKeyAndHeaders: async () => { if (++calls === 2) moveProvider(path, 'http://other-server.test/v1'); return { ok: true, apiKey: 'K', headers: {} }; } },
		ui: { confirm: async () => answers.shift() ?? false, notify: () => {} } };
	const fetch = (async () => new Response(JSON.stringify(current))) as never;
	await checkModel({ appendEntry: () => {} } as never, ctx as never, { agentDir: dir, fetch });
	expect(existsSync(join(dir, 'pi-tuck.json'))).toBe(false);
	expect(JSON.parse(readFileSync(path, 'utf8')).providers['mac-studio'].models[0].contextWindow).toBe(131_072);
});

test('5b-14: a sign-in-only move names the resolved servers, old and new', async () => {
	const dir = temp(); modelsFile(dir);
	const model = { ...oldConfig, provider: 'mac-studio', baseUrl: 'http://studio.test/v1', api: 'openai-completions', maxTokens: 65_536 };
	let calls = 0;
	const notices: string[] = [];
	const ctx = { hasUI: true, model,
		modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'K', headers: {}, ...(calls++ ? { baseUrl: 'http://other-server.test/v1' } : {}) }) },
		ui: { confirm: async () => false, notify: (m: string) => { notices.push(m); } } };
	const fetch = (async () => new Response(JSON.stringify(current))) as never;
	await checkModel({ appendEntry: () => {} } as never, ctx as never, { agentDir: dir, fetch });
	expect(notices).toHaveLength(1);
	expect(notices[0]).toMatch(/http:\/\/other-server\.test\/v1/);
	expect(notices[0]).toMatch(/http:\/\/studio\.test\/v1/);
	expect(notices[0]).not.toMatch(/now points at http:\/\/studio\.test\/v1, but the answer was asked of http:\/\/studio\.test\/v1/);
});

test('5b-11: serverEfforts is readable under the model baseUrl, trailing slash and all', async () => {
	const dir = temp(), path = modelsFile(dir);
	const model = { ...oldConfig, provider: 'mac-studio', baseUrl: 'http://studio.test/v1/', api: 'openai-completions', maxTokens: 65_536 };
	const ctx = { hasUI: false, model, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'K', headers: {} }) }, ui: { notify: () => {} } };
	const fetch = (async () => new Response(JSON.stringify(current))) as never;
	await checkModel({ appendEntry: () => {} } as never, ctx as never, { agentDir: dir, fetch });
	expect(serverEfforts.get(serverEffortsKey('mac-studio/main', 'http://studio.test/v1/'))).toEqual(['high', 'xhigh']);
	expect(serverEfforts.get(serverEffortsKey('mac-studio/main', 'http://studio.test/v1'))).toEqual(['high', 'xhigh']);
});

test('5b-8b: the file names server B while the loaded model runs on A: no question, nothing saved', async () => {
	const dir = temp(), path = modelsFile(dir);
	moveProvider(path, 'http://other-server.test/v1');
	const asked: string[] = [];
	const model = { ...oldConfig, provider: 'mac-studio', baseUrl: 'http://studio.test/v1', api: 'openai-completions', maxTokens: 65_536 };
	const ctx = { hasUI: true, model, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'K', headers: {} }) },
		ui: { confirm: async (_t: string, q: string) => { asked.push(q); return true; }, notify: () => {} } };
	const fetch = (async () => new Response(JSON.stringify(current))) as never;
	await checkModel({ appendEntry: () => {} } as never, ctx as never, { agentDir: dir, fetch });
	expect(asked).toEqual([]);
	expect(JSON.parse(readFileSync(path, 'utf8')).providers['mac-studio'].models[0].contextWindow).toBe(131_072);
	expect(existsSync(join(dir, 'pi-tuck.json'))).toBe(false);
});

test('5b-9b: a sign-in move during confirm names the resolved servers, old and new', async () => {
	const dir = temp(), path = modelsFile(dir);
	const model = { ...oldConfig, provider: 'mac-studio', baseUrl: 'http://studio.test/v1', api: 'openai-completions', maxTokens: 65_536 };
	const notices: string[] = [];
	let calls = 0;
	const ctx = { hasUI: true, model,
		modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'K', headers: {}, ...(calls++ ? { baseUrl: 'http://other-server.test/v1' } : {}) }) },
		ui: { confirm: async () => true, notify: (m: string) => { notices.push(m); } } };
	const fetch = (async () => new Response(JSON.stringify(current))) as never;
	await checkModel({ appendEntry: () => {} } as never, ctx as never, { agentDir: dir, fetch });
	expect(notices).toHaveLength(1);
	expect(notices[0]).toContain('http://other-server.test/v1');
	expect(notices[0]).toContain('http://studio.test/v1');
	expect(notices[0]).toMatch(/resolved server is now/);
});

test('modelCheck off: no question even with a UI; the findings still go to the session and the efforts are read', async () => {
	const dir = temp(), path = modelsFile(dir), before = readFileSync(path, 'utf8');
	const s = session(dir, { hasUI: true, ask: false });
	await s.run();
	expect(s.asked).toEqual([]);
	expect(s.entries.at(-1)!.data).toMatchObject({ model: 'mac-studio/main', outcome: 'not asked (modelCheck off)' });
	expect(readFileSync(path, 'utf8')).toBe(before);
	expect(existsSync(join(dir, 'pi-tuck.json'))).toBe(false);
	expect(serverEfforts.get(serverEffortsKey('mac-studio/main', 'http://studio.test/v1'))).toEqual(['high', 'xhigh']);
});

test('a remembered no keeps the rest of pi-tuck.json', async () => {
	const dir = temp();
	modelsFile(dir);
	writeFileSync(join(dir, 'pi-tuck.json'), JSON.stringify({ cutAt: 0.8 }));
	await session(dir, { hasUI: true, answers: [false, false] }).run();
	expect(JSON.parse(readFileSync(join(dir, 'pi-tuck.json'), 'utf8'))).toEqual({ cutAt: 0.8, configCheck: { 'mac-studio/main': { window: [{ value: '272000', base: 'http://studio.test/v1' }], thinking: [{ value: 'high,xhigh', base: 'http://studio.test/v1' }] } } });
});

test('no request for a provider outside models.json, or on a Pi without request auth for extensions', async () => {
	const dir = temp();
	modelsFile(dir);
	const builtIn = session(dir, { hasUI: false, provider: 'openai' });
	await builtIn.run();
	expect(builtIn.urls).toEqual([]);
	const oldPi = session(dir, { hasUI: false, registry: {} });
	await oldPi.run();
	expect(oldPi.urls).toEqual([]);
	const noFile = session(temp(), { hasUI: false });
	await noFile.run();
	expect(noFile.urls).toEqual([]);
});

test('the check started at session start stays pending until the server answers; the act-now request can wait for it', async () => {
	serverEfforts.clear();
	const dir = temp(); modelsFile(dir);
	let answer!: () => void;
	const fetch = (async () => { await new Promise<void>(r => { answer = r; }); return new Response(JSON.stringify(current)); }) as never;
	const handlers: Record<string, (event: unknown, ctx: unknown) => void> = {};
	const pi = { on: (name: string, handler: (event: unknown, ctx: unknown) => void) => { handlers[name] = handler; }, appendEntry: () => {} };
	installConfigCheck(pi as never, { agentDir: dir, fetch });
	const model = { ...oldConfig, provider: 'mac-studio', baseUrl: 'http://studio.test/v1', api: 'openai-completions', maxTokens: 65_536 };
	handlers.session_start!({}, { hasUI: false, model, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'K' }) } });
	const pending = configCheck.pendingCheck;
	expect(pending).toBeInstanceOf(Promise);
	expect(serverEfforts.has(serverEffortsKey('mac-studio/main', 'http://studio.test/v1'))).toBe(false);
	await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
	answer();
	await pending;
	expect(serverEfforts.get(serverEffortsKey('mac-studio/main', 'http://studio.test/v1'))).toEqual(['high', 'xhigh']);
	expect(configCheck.pendingCheck).toBeUndefined();
});

test('a request waits for the server data, never for the question to the user', async () => {
	serverEfforts.clear();
	const dir = temp(); modelsFile(dir);
	const fetch = (async () => new Response(JSON.stringify(current))) as never;
	const handlers: Record<string, (event: unknown, ctx: unknown) => void> = {};
	const pi = { on: (name: string, handler: (event: unknown, ctx: unknown) => void) => { handlers[name] = handler; }, appendEntry: () => {} };
	installConfigCheck(pi as never, { agentDir: dir, fetch });
	const model = { ...oldConfig, provider: 'mac-studio', baseUrl: 'http://studio.test/v1', api: 'openai-completions', maxTokens: 65_536 };
	let asked = false;
	handlers.session_start!({}, { hasUI: true, model, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'K' }) },
		ui: { confirm: () => { asked = true; return new Promise<boolean>(() => {}); }, notify: () => {} } }); // the user never answers
	await configCheck.pendingCheck;
	expect(serverEfforts.get(serverEffortsKey('mac-studio/main', 'http://studio.test/v1'))).toEqual(['high', 'xhigh']); // the non-Ollama effort data path still feeds requests
	await vi.waitFor(() => expect(asked).toBe(true));
	expect(configCheck.pendingCheck).toBeUndefined();
});
