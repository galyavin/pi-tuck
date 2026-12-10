import { afterEach, expect, test } from 'vitest';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { installRunPolicy } from '../src/run-policy';

const platform = process.platform;
afterEach(() => { Object.defineProperty(process, 'platform', { value: platform }); });

function install(as: NodeJS.Platform) {
	Object.defineProperty(process, 'platform', { value: as });
	const calls: string[] = [];
	const pi = { on: (name: string) => { calls.push(`on:${name}`); }, registerTool: () => { calls.push('registerTool'); } } as unknown as ExtensionAPI;
	installRunPolicy(pi);
	return calls;
}

test('Windows keeps stock bash: the soft deadline installs nothing on win32', () => {
	expect(install('win32')).toEqual([]);
});

test('macOS and Linux install the soft deadline', () => {
	expect(install('linux')).toContain('on:session_start');
	expect(install('darwin')).toContain('on:session_start');
});
