import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('spend ledger accumulates and enforces the $5 cap', async () => {
  process.env.STT_EVAL_OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-eval-test-'));
  const { totalSpendUsd, addSpend, assertBudget, BUDGET_USD } = await import('../lib/spend.mjs');
  assert.equal(totalSpendUsd(), 0);
  addSpend({ leg: 'a', estUsd: 2.0 });
  addSpend({ leg: 'b', estUsd: 2.5 });
  assert.equal(totalSpendUsd(), 4.5);
  assertBudget(0.4, 'ok-leg'); // 4.9 <= 5.0 — must not throw
  assert.throws(() => assertBudget(0.6, 'too-much'), /BUDGET STOP/);
  assert.equal(BUDGET_USD, 5.0);
  delete process.env.STT_EVAL_OUT;
});
