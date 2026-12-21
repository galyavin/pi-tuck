import { prepareKeywordQuery, type KeywordMatcher } from "./keyword-query";

/**
 * Wall-clock budget for one search. A normal query over 400 entries takes ~10ms.
 * Aborting loudly beats returning a silently truncated match count.
 *
 * This is a per-entry checkpoint, not a hard per-call ceiling: JavaScript cannot
 * interrupt a running `RegExp.test`, so a single pathological entry still runs to
 * completion and the overshoot is caught on the next iteration. That bounds the
 * damage to one entry instead of the whole corpus, which is the point — the
 * unbounded case was N entries multiplied by the per-entry cost.
 */
const SEARCH_BUDGET_MS = 3000;

const startBudget = (): (() => void) => {
  const deadline = Date.now() + SEARCH_BUDGET_MS;
  return () => {
    if (Date.now() > deadline) {
      throw new Error(
        `Search aborted: query exceeded ${SEARCH_BUDGET_MS}ms on this history. ` +
        "Use more specific words, or read an entry by index.",
      );
    }
  };
};

const BM25_K = 1.2;
const BM25_B = 0.75;
// Keep at most 4 MiB of document/term frequencies per call.
const MAX_FREQUENCIES = 1024 * 1024;

// split(/\s+/).length is one plus the number of whitespace runs, including at the edges.
const documentLength = (text: string): number => {
  let length = 1, inSpace = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const space = code === 32 || (code >= 9 && code <= 13) || (code >= 160 && /\s/.test(text[i]));
    if (space && !inSpace) length++;
    inSpace = space;
  }
  return length;
};

/** Rank already-eligible recall rows; filtering and paging belong to the caller. */
export const rankRecallRows = (rows: readonly { role: string; text: string }[], query: string): number[] => {
  const checkBudget = startBudget();
  const prepared = prepareKeywordQuery(query);
  // DF keys use the original spelling. Exact duplicates share an observation but
  // increment DF and contribute to the score once per position in the query.
  const keys = new Map<string, number>();
  const matchers: KeywordMatcher[] = [], multiplicities: number[] = [];
  const sequence = prepared.terms.map(term => {
    let key = keys.get(term.term);
    if (key === undefined) {
      key = matchers.length;
      keys.set(term.term, key);
      matchers.push(term);
      multiplicities.push(0);
    }
    multiplicities[key]++;
    return key;
  });
  const width = matchers.length, n = rows.length;
  const cachedRows = width ? Math.min(n, Math.floor(MAX_FREQUENCIES / width)) : 0;
  const frequencies = new Uint32Array(cachedRows * width);
  const lengths = new Uint32Array(n), df = new Float64Array(width);
  let totalLength = 0;
  for (let i = 0; i < n; i++) {
    checkBudget();
    const doc = `${rows[i].role} ${rows[i].text} `;
    lengths[i] = documentLength(doc);
    totalLength += lengths[i];
    for (let k = 0; k < width; k++) {
      if (i < cachedRows) {
        const count = matchers[k].count(doc);
        frequencies[i * width + k] = count;
        if (count) df[k] += multiplicities[k];
      } else if (matchers[k].test(doc)) df[k] += multiplicities[k];
    }
  }

  const avgDl = totalLength / Math.max(n, 1);
  const idf = df.map(freq => Math.log((n - freq + 0.5) / (freq + 0.5) + 1));
  const scratch = new Uint32Array(cachedRows < n ? width : 0);
  const scored: Array<{ index: number; score: number }> = [];
  for (let i = 0; i < n; i++) {
    checkBudget();
    const cached = i < cachedRows;
    const counts = cached ? frequencies : scratch;
    const offset = cached ? i * width : 0;
    if (!cached && width) {
      const doc = `${rows[i].role} ${rows[i].text} `;
      for (let k = 0; k < width; k++) counts[k] = matchers[k].count(doc);
    }
    let matched = false, score = 0;
    for (const k of sequence) {
      const tf = counts[offset + k];
      if (!tf) continue;
      matched = true;
      const tfNorm = (tf * (BM25_K + 1)) / (tf + BM25_K * (1 - BM25_B + BM25_B * lengths[i] / avgDl));
      score += idf[k] * tfNorm;
    }
    if (matched) scored.push({ index: i, score });
  }

  // Stable sort keeps source order for tied scores, including duplicate terms.
  scored.sort((a, b) => b.score - a.score);
  // Duplicate terms can make IDF negative. Preserve the original zero-floor
  // selection when a multi-term query also has a positive top score.
  const ranked = prepared.coverageTerms.length >= 2 && (scored[0]?.score ?? 0) > 0
    ? scored.filter((s) => s.score >= 0) : scored;
  return ranked.map((s) => s.index);
};
