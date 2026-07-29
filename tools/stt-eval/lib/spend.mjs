// Append-only budget ledger. Every paid leg MUST assertBudget() before and addSpend() after.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const BUDGET_USD = 5.0;
export const GRW_USD_PER_MIN = 0.017;
export const DG_USD_PER_MIN = 0.0077; // nova-3 English LIST rate (cap-safe; promo rates exist but are limited-time)

export function outRoot() {
  return process.env.STT_EVAL_OUT || '/tmp/stt-eval';
}

// Durable-ledger rule: the $5-cap ledger lives OFF /tmp (a /tmp wipe must never reset
// the cap or the spend history); STT_EVAL_OUT (tests) sandboxes it instead.
function spendPath() {
  if (process.env.STT_EVAL_OUT) return path.join(process.env.STT_EVAL_OUT, 'spend.jsonl');
  return path.join(os.homedir(), '.local', 'state', 'stt-eval', 'spend.jsonl');
}

export function totalSpendUsd() {
  if (!fs.existsSync(spendPath())) return 0;
  return fs.readFileSync(spendPath(), 'utf8')
    .split('\n').filter(Boolean)
    .map((l) => JSON.parse(l).estUsd || 0)
    .reduce((a, b) => a + b, 0);
}

export function assertBudget(nextUsd, leg) {
  const total = totalSpendUsd();
  if (total + nextUsd > BUDGET_USD) {
    throw new Error(
      `BUDGET STOP: leg "${leg}" would cost ~$${nextUsd.toFixed(2)} on top of ` +
      `$${total.toFixed(2)} already spent (cap $${BUDGET_USD.toFixed(2)}). Leg skipped.`);
  }
}

export function addSpend(entry) {
  fs.mkdirSync(path.dirname(spendPath()), { recursive: true });
  fs.appendFileSync(spendPath(), JSON.stringify({ tWall: Date.now(), ...entry }) + '\n');
}
