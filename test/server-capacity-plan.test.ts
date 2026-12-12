import { expect, test } from 'vitest';
import { harness } from './budget-fixture';
import { requestBytes } from './request-bytes';
import { ServerCapacity } from '../src/server-capacity';

/** A capacity owner whose run snapshot is a fixed verified limit, so planning is exercised without a server. */
class Verified extends ServerCapacity {
 private readonly lowered = new WeakMap<object, object>();
 constructor(private readonly limit: number | undefined) { super({ agentDir: '/nonexistent' }); }
 override async prepare(): Promise<void> {}
 override model<M>(model: M): M {
  if (!model || this.limit === undefined) return model;
  if (!this.lowered.has(model as object)) this.lowered.set(model as object, { ...(model as object), contextWindow: this.limit });
  return this.lowered.get(model as object) as M;
 }
}

const run = async (window: number, capacity?: ServerCapacity) => {
 const requests: unknown[] = [];
 const h = await harness({ at: 'prompt', complete: 60000, limits: { contextWindow: window, maxTokens: 8192 }, host: 0, reserveTokens: 16384, stableHost: true,
  onWire: ctx => requests.push(structuredClone(ctx)), compaction: { capacity } });
 try {
  await h.run();
  expect(h.faults).toEqual([]);
  return { requests: requests.map(r => requestBytes(r, h.dir)), cuts: h.compactions().length, notices: h.notices };
 } finally { await h.cleanup(); }
};

test('a verified window plans exactly as the same window declared', async () => {
 const declared = await run(65536);
 expect(declared.cuts).toBeGreaterThan(0);
 expect((await run(131072)).cuts).toBe(0); // the declared window alone would not cut
 expect(await run(131072, new Verified(65536))).toEqual(declared);
});

test('an owner with nothing verified leaves every request byte-identical', async () => {
 expect(await run(131072, new Verified(undefined))).toEqual(await run(131072));
});
