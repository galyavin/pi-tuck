import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { actionItems } from './ledger';
import { buildGlobalIndexById } from './tuck/core/global-indices';

/** Typed facts recorded at cut creation. No payloads, no prose, no wire text. */
export interface ActionFact {
  kind: 'action';
  sourceIndex?: number;
  toolCallId: string;
  producerId: string;
  resultId?: string;
  resolvable: boolean;
  failed: boolean;
  /** Producer and result each occur exactly once by toolCallId at selection. */
  unique: boolean;
  text: string;
  outputTail?: string;
}

export interface MarkerFact {
  kind: 'files' | 'kept-read';
  sourceIndex?: number;
  entryId: string;
  text: string;
}

export interface OmissionFact {
  kind: 'omission';
  role: 'user' | 'assistant' | 'toolResult';
  count: number;
  sourceRange?: { start: number; end: number };
  identities: { sourceIndex?: number; entryId: string }[];
}

export type TypedFact = ActionFact | MarkerFact | OmissionFact;

/** Selection: one index pass over pre-cut source. Records ids only. */
export function selectActionFacts(source: readonly SessionEntry[], entries: readonly SessionEntry[]): ActionFact[] {
  const indices = buildGlobalIndexById(entries);
  const failed = new Set(source.flatMap(e => e.type === 'message' && e.message.role === 'toolResult' && e.message.isError ? [e.message.toolCallId] : []));
  const items = actionItems(source, indices, () => true, failed);
  // Locate producer/result entries by toolCallId in the same pass, counting
  // occurrences so duplicates are recorded, never silently collapsed.
  const producers = new Map<string, string>();
  const producerCounts = new Map<string, number>();
  const results = new Map<string, SessionEntry>();
  const resultCounts = new Map<string, number>();
  for (const e of source) if (e.type === 'message') {
    if (e.message.role === 'assistant') for (const part of e.message.content) if (part.type === 'toolCall') {
      producers.set(part.id, e.id); producerCounts.set(part.id, (producerCounts.get(part.id) ?? 0) + 1);
    }
    if ((e.message as any).role === 'toolResult') { results.set((e.message as any).toolCallId, e); resultCounts.set((e.message as any).toolCallId, (resultCounts.get((e.message as any).toolCallId) ?? 0) + 1); }
  }
  const resultByIndex = new Map<number, SessionEntry>();
  for (const e of results.values()) { const idx = indices.get(e.id); if (idx !== undefined) resultByIndex.set(idx, e); }
  const facts: ActionFact[] = [];
  for (const item of items) {
    // actionItems carries sourceIndex only; recover the call id from the result entry.
    const result = item.sourceIndex !== undefined ? resultByIndex.get(item.sourceIndex) : undefined;
    if (!result || result.type !== 'message') continue;
    const producerId = producers.get((result.message as any).toolCallId);
    if (!producerId) continue;
    facts.push({ kind: 'action', ...(item.sourceIndex !== undefined ? { sourceIndex: item.sourceIndex } : {}),
      toolCallId: (result.message as any).toolCallId, producerId, resultId: result.id,
      resolvable: item.resolvable, failed: item.failed,
      unique: producerCounts.get((result.message as any).toolCallId) === 1 && resultCounts.get((result.message as any).toolCallId) === 1,
      text: item.text, ...(item.outputTail ? { outputTail: item.outputTail } : {}) });
  }
  return facts;
}

export const FACTS_VERSION = 1;

export function serializeFacts(facts: readonly TypedFact[], boundaryId?: string): string {
  return JSON.stringify({ version: FACTS_VERSION, ...(boundaryId !== undefined ? { boundaryId } : {}), facts });
}

/** Parse a stored facts payload, preserving the cut boundary id it was
 * selected for, so a pending cut can never inherit another cut's facts. */
export function parseFactsStore(json: string): { facts: TypedFact[]; boundaryId?: string } | undefined {
  try {
    const parsed = JSON.parse(json);
    if (typeof parsed !== 'object' || parsed === null || parsed.version !== FACTS_VERSION || !Array.isArray(parsed.facts) || !parsed.facts.every(isFact)) return undefined;
    if (parsed.boundaryId !== undefined && typeof parsed.boundaryId !== 'string') return undefined;
    return { facts: parsed.facts as TypedFact[], ...(typeof parsed.boundaryId === 'string' ? { boundaryId: parsed.boundaryId } : {}) };
  } catch { return undefined; }
}

const isFact = (v: unknown): v is TypedFact => {
  if (typeof v !== 'object' || v === null) return false;
  const f = v as Record<string, unknown>;
  if (f.kind === 'action') return typeof f.toolCallId === 'string' && typeof f.producerId === 'string' && typeof f.resolvable === 'boolean' && typeof f.failed === 'boolean' && typeof f.unique === 'boolean' && typeof f.text === 'string' && (f.sourceIndex === undefined || typeof f.sourceIndex === 'number') && (f.resultId === undefined || typeof f.resultId === 'string');
  if (f.kind === 'files' || f.kind === 'kept-read') return typeof f.entryId === 'string' && typeof f.text === 'string' && (f.sourceIndex === undefined || typeof f.sourceIndex === 'number');
  if (f.kind === 'omission') return typeof f.count === 'number' && Array.isArray(f.identities) && (f.role === 'user' || f.role === 'assistant' || f.role === 'toolResult');
  return false;
};

export function deserializeFacts(json: string): TypedFact[] | undefined {
  return parseFactsStore(json)?.facts;
}

/** Omission facts: tool results in the pre-cut source that are not listed as actions. */
export function selectOmissionFacts(source: readonly SessionEntry[], entries: readonly SessionEntry[], listedSourceIndexes: ReadonlySet<number>): OmissionFact[] {
  const indices = buildGlobalIndexById(entries);
  const identities: { sourceIndex?: number; entryId: string }[] = [];
  for (const e of source) if (e.type === 'message' && e.message.role === 'toolResult') {
    const idx = indices.get(e.id);
    if (idx === undefined || !listedSourceIndexes.has(idx)) identities.push(idx !== undefined ? { sourceIndex: idx, entryId: e.id } : { entryId: e.id });
  }
  if (!identities.length) return [];
  const range = identities.flatMap(i => i.sourceIndex !== undefined ? [i.sourceIndex] : []);
  return [{ kind: 'omission', role: 'toolResult', count: identities.length, ...(range.length ? { sourceRange: { start: Math.min(...range), end: Math.max(...range) } } : {}), identities }];
}

/** Section markers as typed rows: files from ledger items, kept-read from a kept entry. */
export function selectMarkerFacts(files: readonly { path: string; operation: string; sourceIndex?: number; recallEntryId?: string }[], keptRead?: { entryId: string; text: string; sourceIndex?: number }): MarkerFact[] {
  const out: MarkerFact[] = files.filter(f => f.recallEntryId).map(f => ({ kind: 'files' as const, ...(f.sourceIndex !== undefined ? { sourceIndex: f.sourceIndex } : {}), entryId: f.recallEntryId!, text: `${f.operation} ${f.path}` }));
  if (keptRead) out.push({ kind: 'kept-read', ...(keptRead.sourceIndex !== undefined ? { sourceIndex: keptRead.sourceIndex } : {}), entryId: keptRead.entryId, text: keptRead.text });
  return out;
}

export interface RenderContext {
  lookupAvailable: boolean;
  /** Entry ids edited (context_edit targets) on the effective branch. */
  editedIds: ReadonlySet<string>;
  /** Entry ids that are not unique on the effective branch (duplicates). */
  duplicateIds?: ReadonlySet<string>;
}

const locator = (fact: ActionFact | MarkerFact, ctx: RenderContext, proven: boolean) =>
  fact.sourceIndex === undefined ? '' : proven && ctx.lookupAvailable
    ? ` (output: tuck_recall {"index":${fact.sourceIndex}})`
    : ` (output: source {"index":${fact.sourceIndex}})`;

function proven(fact: ActionFact, ctx: RenderContext): boolean {
  if (!fact.unique || !fact.resultId || ctx.editedIds.has(fact.resultId) || ctx.editedIds.has(fact.producerId)) return false;
  if (ctx.duplicateIds?.has(fact.resultId) || ctx.duplicateIds?.has(fact.producerId)) return false;
  return fact.resolvable;
}

/** The one permission-aware renderer, used for pricing and delivery alike. */
export function renderActionFacts(facts: readonly TypedFact[], ctx: RenderContext): string {
  const lines: string[] = [];
  for (const fact of facts) {
    if (fact.kind === 'action') {
      lines.push(`- ${fact.text}${fact.failed ? ' (failed)' : ''}${locator(fact, ctx, proven(fact, ctx))}`);
    } else if (fact.kind === 'omission') {
      const range = fact.sourceRange ? ` #${fact.sourceRange.start}-#${fact.sourceRange.end}` : '';
      lines.push(`${fact.role} omitted ${fact.count}${range}: ${ctx.lookupAvailable
        ? 'Count is omitted units of this role in the index range; read originals with tuck_recall.'
        : 'Count is omitted units of this role in the index range; history lookup is unavailable in this request.'}`);
    } else {
      const ok = !ctx.editedIds.has(fact.entryId) && !ctx.duplicateIds?.has(fact.entryId);
      lines.push(fact.kind === 'files'
        ? `Files: - ${fact.text}${fact.sourceIndex !== undefined ? (ok && ctx.lookupAvailable ? ` (tuck_recall {"index":${fact.sourceIndex}})` : ` (source {"index":${fact.sourceIndex}})`) : ''}`
        : `Kept-read: ${fact.text}`);
    }
  }
  return lines.join('\n');
}

/** Replace only the generated Actions block (anchored on its heading) with a
 * facts render; every other byte of the summary is preserved. Returns the
 * input unchanged when no Actions heading exists. */
export function renderActionsIntoSummary(summary: string, facts: readonly TypedFact[], ctx: RenderContext): string {
  const lines = summary.split('\n');
  const start = lines.findIndex(l => l.startsWith('Actions:'));
  if (start < 0) return summary;
  let end = start + 1;
  while (end < lines.length && (lines[end]!.startsWith('- ') || lines[end]!.startsWith('Actions: +'))) end++;
  const rendered = renderActionFacts(facts.filter(f => f.kind === 'action'), ctx).split('\n');
  return [...lines.slice(0, start + 1), ...rendered, ...lines.slice(end)].join('\n');
}

/** Price exactly what delivery renders: render once, measure the rendered string. */
export function priceRendered(facts: readonly TypedFact[], ctx: RenderContext, measure: (text: string) => number): number {
  return measure(renderActionFacts(facts, ctx));
}

/** Entry ids involved in duplicate producer/result occurrences on a branch. */
export function duplicateIdsOnBranch(branch: readonly SessionEntry[]): Set<string> {
  const producerCounts = new Map<string, number>();
  const resultCounts = new Map<string, number>();
  const producerIds = new Map<string, string[]>();
  const resultIds = new Map<string, string[]>();
  for (const e of branch) if (e.type === 'message') {
    if (e.message.role === 'assistant') for (const part of e.message.content) if (part.type === 'toolCall') {
      producerCounts.set(part.id, (producerCounts.get(part.id) ?? 0) + 1);
      producerIds.set(part.id, [...(producerIds.get(part.id) ?? []), e.id]);
    }
    if ((e.message as any).role === 'toolResult') {
      resultCounts.set((e.message as any).toolCallId, (resultCounts.get((e.message as any).toolCallId) ?? 0) + 1);
      resultIds.set((e.message as any).toolCallId, [...(resultIds.get((e.message as any).toolCallId) ?? []), e.id]);
    }
  }
  const dup = new Set<string>();
  for (const [id, n] of producerCounts) if (n > 1) for (const entryId of producerIds.get(id) ?? []) dup.add(entryId);
  for (const [id, n] of resultCounts) if (n > 1) for (const entryId of resultIds.get(id) ?? []) dup.add(entryId);
  return dup;
}

/** Render every fact kind into its generated section of a summary, preserving
 * all other bytes. Actions go under the Actions: heading; omissions replace
 * generated omission lines of the same role; files/kept-read markers replace
 * their generated marker lines. Dialogue lines are never touched. */
export function renderAllFactsIntoSummary(summary: string, facts: readonly TypedFact[], ctx: RenderContext): string {
  // Transcript-format summaries are owned by the native projection path;
  // facts rendering applies to the Actions:-block format only.
  if (summary.startsWith('TUCK-TRANSCRIPT/')) return renderActionsIntoSummary(summary, facts, ctx);
  let out = renderActionsIntoSummary(summary, facts, ctx);
  const lines = out.split('\n');
  const omissions = facts.filter((f): f is OmissionFact => f.kind === 'omission');
  const renderedOmissions = new Map<string, string>();
  for (const o of omissions) {
    const range = o.sourceRange ? ` #${o.sourceRange.start}-#${o.sourceRange.end}` : '';
    renderedOmissions.set(o.role, `${o.role} omitted ${o.count}${range}: ${ctx.lookupAvailable
      ? 'Count is omitted units of this role in the index range; read originals with tuck_recall.'
      : 'Count is omitted units of this role in the index range; history lookup is unavailable in this request.'}`);
  }
  out = lines.map(line => {
    const m = /^(user|assistant|toolResult) omitted \d+/.exec(line);
    if (m && renderedOmissions.has(m[1]!)) return renderedOmissions.get(m[1]!)!;
    // Any generated omission line (exact generated sentence) gets denial
    // guidance even without a stored fact for its role.
    if (!ctx.lookupAvailable && m && line.endsWith('read originals with tuck_recall.'))
      return line.replace('read originals with tuck_recall.', 'history lookup is unavailable in this request.');
    return line;
  }).join('\n');
  const markers = facts.filter((f): f is MarkerFact => f.kind === 'files' || f.kind === 'kept-read');
  if (markers.length) {
    const rendered = renderActionFacts(markers, ctx);
    const markerLines = new Set(markers.map(f => f.kind === 'files' ? 'Files:' : 'Kept-read:'));
    out = out.split('\n').filter(line => ![...markerLines].some(prefix => line.startsWith(prefix))).join('\n');
    out = out.replace(/^(Actions:.*?)(\n\n|\n---)/ms, `$1\n${rendered}$2`);
  }
  return out;
}

import { parseRecords, serializeRecords, splitSummary, type TranscriptRecord } from './tuck/core/transcript';

/** Record-level rendering for TUCK-TRANSCRIPT summaries: parse, verify the
 * parse round-trips byte-for-byte, replace only owned generated records
 * (Actions items, Files items, omission reasons) from facts, and
 * re-serialize. Any failure leaves the summary untouched. */
export function renderTranscriptFacts(summary: string, facts: readonly TypedFact[], ctx: RenderContext): string {
  const split = splitSummary(summary);
  if (!split) return summary;
  let records: TranscriptRecord[];
  try { records = parseRecords(split.body, split.version); } catch { return summary; }
  if (serializeRecords(records) !== split.body) return summary; // lossy parse: fail closed
  const actionsByIndex = new Map<number, ActionFact>();
  for (const f of facts) if (f.kind === 'action' && f.sourceIndex !== undefined) actionsByIndex.set(f.sourceIndex, f);
  const filesByIndex = new Map<number, MarkerFact>();
  for (const f of facts) if (f.kind === 'files' && f.sourceIndex !== undefined) filesByIndex.set(f.sourceIndex, f);
  const omissions = facts.filter((f): f is OmissionFact => f.kind === 'omission');
  const suffixFrom = (text: string, marker: string) => {
    const at = text.indexOf(marker);
    return at < 0 ? '' : text.slice(at);
  };
  const out = records.map(record => {
    if (record.kind === 'section' && record.title === 'Actions' && record.sourceIndex !== undefined) {
      const fact = actionsByIndex.get(record.sourceIndex);
      // Only rewrite the record this fact was generated from: duplicate
      // source indices must not cross-contaminate distinct records.
      if (!fact || !record.text.startsWith(`- ${fact.text}`)) return record;
      // Allowed + proven: the stored form may be a draft-time denial; upgrade a
      // source-form locator back to lookup form, and keep an entryId form as-is.
      if (proven(fact, ctx) && ctx.lookupAvailable) {
        if (!record.text.includes(` (output: source {"index":${fact.sourceIndex}})`)) return record;
        const tail = suffixFrom(record.text, ' (output tail):');
        return { ...record, text: `- ${fact.text}${fact.failed ? ' (failed)' : ''} (output: tuck_recall {"index":${fact.sourceIndex}})${tail}` };
      }
      const loc = ` (output: source {"index":${fact.sourceIndex}})`;
      const tail = suffixFrom(record.text, ' (output tail):');
      return { ...record, text: `- ${fact.text}${fact.failed ? ' (failed)' : ''}${loc}${tail}` };
    }
    if (record.kind === 'section' && record.title === 'Files' && record.sourceIndex !== undefined) {
      const fact = filesByIndex.get(record.sourceIndex);
      if (!fact || !record.text.startsWith(`- ${fact.text}`)) return record;
      const ok = !ctx.editedIds.has(fact.entryId) && !ctx.duplicateIds?.has(fact.entryId);
      if (ok && ctx.lookupAvailable) {
        if (!record.text.includes(` (source {"index":${fact.sourceIndex}})`)) return record;
        return { ...record, text: `- ${fact.text} (tuck_recall {"index":${fact.sourceIndex}})${suffixFrom(record.text, ' (definitions as of')}` };
      }
      return { ...record, text: `- ${fact.text} (source {"index":${fact.sourceIndex}})${suffixFrom(record.text, ' (definitions as of')}` };
    }
    if (record.kind === 'omission' && record.role !== undefined && ctx.lookupAvailable &&
        record.reason.endsWith('history lookup is unavailable in this request.')) {
      // A draft-time denial upgrades back when this request can use the lookup.
      return { ...record, reason: record.reason.replace('history lookup is unavailable in this request.', 'read originals with tuck_recall.') };
    }
    if (record.kind === 'omission' && record.role !== undefined && !ctx.lookupAvailable &&
        record.reason.endsWith('read originals with tuck_recall.')) {
      // Generated omission guidance only: the exact generated sentence is
      // rewritten under denial, whether or not a matching fact was stored.
      return { ...record, reason: record.reason.replace('read originals with tuck_recall.', 'history lookup is unavailable in this request.') };
    }
    return record;
  });
  const header = summary.slice(0, summary.indexOf('\n') + 1);
  return header + serializeRecords(out) + split.closing;
}
