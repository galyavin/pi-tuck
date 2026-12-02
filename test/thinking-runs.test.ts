import { expect, test } from 'vitest';
import { asSent } from '../src/clip';

const assistant = (thinking: string, thinkingSignature?: string) =>
	({ role: 'assistant', content: [{ type: 'thinking', thinking, thinkingSignature }, { type: 'text', text: 'ok ✓ ✓ ✓' }] });

test('replayed plain thinking says each run of one repeated symbol once; text, signed thinking and runs under five stay as recorded', () => {
	const run = assistant('Sent ✓ ✓ ✓ ✓ ✓ ✓.\n\nrow 11 ✓✓✓✓✓ → next → → → → → done ✓✓✓ match ✓ ✓ ✓ ✓ and ... --- ===', 'reasoning_content');
	const [sent] = asSent([run], new Map()) as typeof run[];
	expect(sent.content[0]).toEqual({ type: 'thinking', thinkingSignature: 'reasoning_content', thinking: 'Sent ✓.\n\nrow 11 ✓ → next → done ✓✓✓ match ✓ ✓ ✓ ✓ and ... --- ===' });
	expect(sent.content[1]).toBe(run.content[1]);
	expect(run.content[0].thinking).toContain('✓ ✓ ✓ ✓ ✓ ✓');
	for (const signature of ['reasoning', 'reasoning_text'])
		expect((asSent([assistant('a ✓ ✓ ✓ ✓ ✓', signature)], new Map())[0] as typeof run).content[0].thinking).toBe('a ✓');
});

test('the same array when nothing changes: no run, signed or unsigned thinking, or a run outside thinking', () => {
	const messages = [
		assistant('plain reasoning without a run ✓ ✓ ✓ ✓', 'reasoning_content'),
		assistant('✓ ✓ ✓ ✓ ✓', 'EqQBCkgIARABGAIiQL...signed'),
		assistant('✓ ✓ ✓ ✓ ✓'),
		{ role: 'user', content: '✓ ✓ ✓ ✓ ✓' },
	];
	expect(asSent(messages, new Map())).toBe(messages);
});

test('only the message with a run is replaced', () => {
	const keep = assistant('fine', 'reasoning_content'), run = assistant('x ✔ ✔ ✔ ✔ ✔', 'reasoning_content');
	const sent = asSent([keep, run], new Map());
	expect(sent[0]).toBe(keep);
	expect(sent[1]).not.toBe(run);
});
