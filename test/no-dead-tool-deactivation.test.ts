import { expect, test } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// session.setActiveTools does not exist in this Pi: calling it with ?.
// silently does nothing and leaves every tool live. Replay scripts must
// block tools by a method that exists, or hold no tools at all.
const dead = /\.setActiveTools\?\.\(/;
const files = (dir: string): string[] => readdirSync(dir).flatMap(name => {
	const path = join(dir, name);
	return statSync(path).isDirectory() ? (name === 'node_modules' ? [] : files(path)) : /\.ts$/.test(name) ? [path] : [];
});

test('no benchmark script calls the dead setActiveTools?.()', () => {
	const offenders = files('benchmark').filter(path => dead.test(readFileSync(path, 'utf8')));
	expect(offenders).toEqual([]);
});

const refusal = /throw new Error\("This script is retired/;
const piImport = /import\s*\([^)]*@earendil-works\/(?:pi-coding-agent|pi-ai|pi-agent-core)[^)]*\)|from\s*["']@earendil-works\//;

test('every benchmark script that starts an agent refuses to start', () => {
	const starters = files('benchmark').filter(path => readFileSync(path, 'utf8').includes('createAgentSession'));
	const offenders = starters.filter(path => {
		const src = readFileSync(path, 'utf8');
		// parta-build.ts is the one designated session starter: it builds a
		// request file and never prompts, so it is allowed only while it
		// holds no .prompt( call.
		if (path.endsWith('parta-build.ts')) return /\.prompt\(/.test(src);
		const at = src.search(refusal);
		return at < 0 || at > src.search(piImport);
	});
	expect(offenders).toEqual([]);
});
