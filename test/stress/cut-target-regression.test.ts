import { test } from 'vitest';
// Pin the facts-delta residual: at setup 60000 / window 1000000 the offer's facts store renders one token more
// than the calibration drafts priced, so the cut overshoots its planning target by 1. The target is a planning cap
// (the hard window check stays exact); the strict rule allows 16 tokens and this cell must stay within it. Run only this cell, strictly.
process.env.STRESS = '1';
process.env.STRESS_STRICT = '1';
process.env.STRESS_ONLY = 'setup 60000 at window 1000000';
test('setup 60000 at window 1000000 keeps every cut within its carried target', { timeout: 0 }, async () => {
  const { runSettingsStress } = await import('./settings-grid');
  await runSettingsStress();
});
