import assert from 'node:assert/strict';
import test from 'node:test';
import { decide, REPAY, HOLD, ESCALATE } from '../src/decision.mjs';
import { preflight } from '../src/preflight.mjs';

const collateral = 1_449_300_000_000_000_000n;
const debt = 1_000_000_000_000_000_000n;
const notice = { parameter: 'liquidationThresholdBps', newValue: 6800 };
const onchain = { queued: true, parameter: 'liquidationThresholdBps', value: 6800, eta: 1_799_999_000 };
const position = { collateral, debt, liquidationThresholdBps: 7200 };
const exact = 33_800_000_000_000_000n; // the amount the recorded run paid

test('exactly the required amount is authorised', () => {
  const d = decide({ notice, onchain, position, policy: { maxRepayCap: exact, nowSeconds: 1_800_000_000 } });
  assert.equal(d.verdict, REPAY);
  assert.equal(d.minRepay, exact.toString());
});

test('a cap one tinybar lower escalates instead of paying', () => {
  const d = decide({ notice, onchain, position, policy: { maxRepayCap: exact - 1n, nowSeconds: 1_800_000_000 } });
  assert.equal(d.verdict, ESCALATE);
  assert.equal(d.reason, 'ABOVE_CAP');
});

test('one tinybar already spent makes the cumulative cap refuse', () => {
  const r = preflight({
    decision: { verdict: REPAY, minRepay: exact.toString() },
    expected: { debt: debt.toString(), value: '6800', eta: '1799999000' },
    reads: { debt: debt.toString(), value: '6800', eta: '1799999000', used: false, queued: true, lastDebtRead: 1_800_000_000 },
    nowSeconds: 1_800_000_000,
    cap: { consumed: '1', cap: exact.toString() },
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'WOULD_EXCEED_CAP');
});

test('a healthy loan after the change is never paid', () => {
  const safe = { collateral: collateral * 2n, debt, liquidationThresholdBps: 7200 };
  const d = decide({ notice, onchain, position: safe, policy: { maxRepayCap: exact, nowSeconds: 1_800_000_000 } });
  assert.equal(d.verdict, HOLD);
});
