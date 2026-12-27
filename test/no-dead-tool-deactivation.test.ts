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

test('every benchmark script that starts an agent refuses to start', () => {
	const starters = files('benchmark').filter(path => readFileSync(path, 'utf8').includes('createAgentSession'));
	const offenders = starters.filter(path => !readFileSync(path, 'utf8').includes('This script is retired'));
	expect(offenders).toEqual([]);
});
