// Offline old-vs-new comparison for the repeated-order fix.
// For each compaction in the held copies, rebuild the branch from the
// parentId chain, then call tierSections on the pre-trim prefix at the
// recorded boundary and context window, with the compaction's parent
// protected (the live call's protected set). Compare Tier 1 only.
// Usage: jiti measure-repeat.mjs <old-src-dir> <new-src-dir> <copies-dir>
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const [oldDir, newDir, copiesDir] = process.argv.slice(2);
const oldT = await import(join(oldDir, 'tiers.ts'));
const newT = await import(join(newDir, 'tiers.ts'));

const decodeTier1 = (out) => {
	const at = out.indexOf('Tier1: ');
	if (at < 0) return null;
	const rest = out.slice(at + 'Tier1: '.length);
	const end = rest.indexOf('\nTier2: ');
	const raw = end < 0 ? rest : rest.slice(0, end);
	return raw.replace(/\\n/g, '\n').replace(/\\\\/g, '\\').replace(/\\r/g, '\r');
};
const tier1Lines = (out) => {
	const d = decodeTier1(out);
	if (d === null) return [];
	return d.split('\n').slice(1).filter(l => l.startsWith('#'));
};
const estTokens = s => Math.ceil(s.length / 4);

const files = readdirSync(copiesDir).filter(f => f.endsWith('.jsonl')).sort();
let trims = 0, withDup = 0;
let movedTotal = 0, lostTotal = 0, gainedTotal = 0;
let tokOldSum = 0, tokNewSum = 0;
let reversedOld = 0, reversedNew = 0;
const reversedExamples = [];

for (const file of files) {
	const entries = readFileSync(join(copiesDir, file), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
	const byId = new Map(entries.map(e => [e.id, e]));
	for (const comp of entries.filter(e => e.type === 'compaction')) {
		const receipt = comp.details?.diagnosticReceipt;
		const boundaryId = receipt?.boundary;
		const window = receipt?.settings?.contextWindow ?? 230000;
		if (!boundaryId || !byId.has(boundaryId)) continue;
		// Rebuild the branch: ancestors of the compaction's parent, in chain order.
		const chain = [];
		let cur = byId.get(comp.parentId);
		while (cur) { chain.unshift(cur); cur = cur.parentId ? byId.get(cur.parentId) : undefined; }
		const keptFrom = chain.findIndex(e => e.id === boundaryId);
		if (keptFrom < 0) continue;
		const protectedIds = new Set([comp.parentId]);
		const oldOut = oldT.tierSections(chain, keptFrom, protectedIds, window);
		const newOut = newT.tierSections(chain, keptFrom, protectedIds, window);
		const oldLines = tier1Lines(oldOut), newLines = tier1Lines(newOut);
		const oldIds = oldLines.map(l => l.split(':')[0].slice(1)), newIds = newLines.map(l => l.split(':')[0].slice(1));
		trims++;
		tokOldSum += estTokens(decodeTier1(oldOut) ?? '');
		tokNewSum += estTokens(decodeTier1(newOut) ?? '');
		const oldPos = new Map(oldIds.map((id, i) => [id, i]));
		for (let i = 0; i < newIds.length; i++) if (oldPos.has(newIds[i]) && oldPos.get(newIds[i]) !== i) movedTotal++;
		for (const id of oldIds) if (!newIds.includes(id)) lostTotal++;
		for (const id of newIds) if (!oldIds.includes(id)) gainedTotal++;
		// Last-visible-order reversal: for each text with >=2 listed copies,
		// is the last rendered line for that text the true last occurrence?
		const listed = chain.slice(0, keptFrom).filter(e => e.type === 'message' && e.message?.role === 'user' && !protectedIds.has(e.id));
		const textOf = m => typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.filter(b => b?.type === 'text').map(b => String(b.text ?? '')).filter(Boolean).join('\n') : '';
		const byText = new Map();
		for (const e of listed) { const t = textOf(e.message); if (t) { if (!byText.has(t)) byText.set(t, []); byText.get(t).push(e.id); } }
		const dupTexts = [...byText.entries()].filter(([, ids]) => ids.length > 1);
		if (dupTexts.length) withDup++;
		// Last rendered occurrence per text: last rendered line whose id is
		// one of the text's occurrence ids (clipping-safe).
		const lastRenderedId = (lines, ids) => {
			let found = null;
			for (const l of lines) { const id = l.split(':')[0].slice(1); if (ids.includes(id)) found = id; }
			return found;
		};
		for (const [text, ids] of dupTexts) {
			const trueLast = ids[ids.length - 1];
			const o = lastRenderedId(oldLines, ids);
			if (o && o !== trueLast) reversedOld++;
			const n = lastRenderedId(newLines, ids);
			if (n && n !== trueLast) {
				reversedNew++;
				if (reversedExamples.length < 5) reversedExamples.push(`${file} ${comp.id} text=${JSON.stringify(text.slice(0, 60))} rendered=${n} trueLast=${trueLast}`);
			}
		}
	}
}
console.log(JSON.stringify({
	trims, trimsWithDuplicateUserTexts: withDup,
	linesMovedTotal: movedTotal,
	messagesLostOldToNew: lostTotal,
	messagesGainedOldToNew: gainedTotal,
	tier1TokensOld: tokOldSum, tier1TokensNew: tokNewSum,
	tier1TokensDelta: tokNewSum - tokOldSum,
	reversedLastVisibleOld: reversedOld,
	reversedLastVisibleNew: reversedNew,
	reversedExamplesNew: reversedExamples,
}, null, 2));
