import assert from 'node:assert/strict';
import test from 'node:test';
import { preflight, handoff } from '../src/preflight.mjs';
import { decide } from '../src/decision.mjs';
import { requiredRepayTinybars } from '../src/shortfall.mjs';

const decision = { verdict: 'REPAY', minRepay: '3380000', reason: 'QUEUED_THREAT_WITHIN_CAP' };
const expected = { debt: '100000000', value: '6800', eta: '1796393084' };
const cap = { consumed: '0', cap: '5000000' };
const now = 1796392900;
const fresh = { debt: '100000000', value: '6800', eta: '1796393084', used: false, queued: true, lastDebtRead: 1796392800 };
const run = (over = {}, d = decision, c = cap) => preflight({ decision: d, expected, reads: { ...fresh, ...over }, nowSeconds: now, cap: c });

test('1 · a fresh read and a live proposal passes', () => {
  const r = run();
  assert.equal(r.ok, true);
  assert.equal(r.amount, '3380000');
});

test('2 · a HOLD decision is never sent', () => {
  const r = run({}, { verdict: 'HOLD', reason: 'ORIGINATION_ONLY_CHANGE' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'NOT_A_REPAY_DECISION');
});

test('3 · debt changed after the decision stops the payment', () => {
  const r = run({ debt: '90000000' });
  assert.equal(r.reason, 'POSITION_CHANGED');
});

test('4 · the queue changing under us stops the payment', () => {
  assert.equal(run({ value: '6600' }).reason, 'QUEUE_VALUE_CHANGED');
  assert.equal(run({ eta: '1796393999' }).reason, 'QUEUE_ETA_CHANGED');
});

test('5 · a stale debt snapshot is refused before signing', () => {
  const r = run({ lastDebtRead: now - 1200 });
  assert.equal(r.reason, 'STALE_DEBT');
  assert.equal(r.ageSeconds, 1200);
});

test('6 · spending past the cumulative cap is refused', () => {
  const r = run({}, decision, { consumed: '3000000', cap: '5000000' });
  assert.equal(r.reason, 'WOULD_EXCEED_CAP');
});

test('7 · a proposal already used cannot be paid twice', () => {
  assert.equal(run({ used: true }).reason, 'PROPOSAL_ALREADY_USED');
});

test('an over-cap decision becomes an explicit human handoff, not an approval', () => {
  const escalate = { verdict: 'ESCALATE', reason: 'ABOVE_CAP', minRepay: '5511323', cap: '5000000' };
  const h = handoff(escalate, { market: '0x48d5bd…', borrower: '0x834E9a…', proposal: 'liquidationThresholdBps=6600', cap: '5000000' });
  assert.equal(h.kind, 'HUMAN_HANDOFF_REQUIRED');
  assert.equal(h.shortfall, '511323');
  assert.equal(h.cap.basis, 'GROSS_CAP');
  assert.match(h.meaning, /no transaction was sent/i);
  assert.match(h.meaning, /deployment, not to the borrower/);
});

test('the handoff reports the advisory, so one tinybar short is not a negative shortfall', () => {
  const required = requiredRepayTinybars({ collateral: 144_930_000n, debt: 100_000_000n, ltBps: 6690, targetHfBps: 10_200 });
  const decision = decide({
    notice: { parameter: 'liquidationThresholdBps', newValue: 6690 },
    onchain: { queued: true, parameter: 'liquidationThresholdBps', value: '6690', eta: 0 },
    position: { collateral: 144_930_000n, debt: 100_000_000n, liquidationThresholdBps: 6690n },
    policy: { maxRepayCap: 5_000_000n, consumed: 5_000_000n - required + 1n, targetHfBps: 10_200, nowSeconds: 1 },
  });
  assert.equal(decision.verdict, 'ESCALATE');
  const h = handoff(decision, { market: '0x48d5bd…', borrower: '0xf7B6…', proposal: 'liquidationThresholdBps=6690' });
  assert.equal(h.shortfall, '1', 'exactly one tinybar, not a negative number');
  assert.equal(h.cap.basis, 'REMAINING_CAP');
  assert.equal(h.cap.available, (required - 1n).toString());
  assert.equal(h.cap.gross, '5000000');
  assert.equal(h.execution, 'NONE');
  assert.equal(h.projection.debtAtAvailableCap, decision.advisory.projectedDebtTinybars);
});
