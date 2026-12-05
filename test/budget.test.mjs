import assert from 'node:assert/strict';
import test from 'node:test';
import { planBudget, hbarToTinybars, HBAR_TINYBARS, OPERATOR_BOUNDS } from '../src/budget.mjs';

const base = {
  maxFeeHbar: '1', repayTinybars: '3380000', hcsMessages: 2,
  hcsFeeHbar: '0.05', evmMaxFeeHbar: '0.5', headroomHbar: '0.1',
};

test('the aggregate includes every planned line, including owner-side setup', () => {
  const b = planBudget(base);
  const total = b.lines.reduce((sum, line) => sum + BigInt(line.tinybars), 0n);
  assert.equal(total, 98380000n);
  assert.equal(b.totalHbar, '0.9838');
  assert.equal(b.operatorTotalHbar, '0.25');
  assert.equal(b.payerTotalHbar, '0.7338');
  assert.equal(b.purchase, 'none');
  assert.deepEqual(b.lines.map((l) => l.name), [
    'topic creation', 'queue/setup (propose)', 'debt refresh (setPosition)', 'activation (activate)',
    'HCS messages (2)', 'repayment value', 'EVM maximum fee', 'headroom',
  ]);
});

test('setup is never a silent zero: the default plan carries the published bounds', () => {
  const b = planBudget(base);
  assert.deepEqual(b.operatorBounds, OPERATOR_BOUNDS);
  for (const line of b.operatorLines) assert.notEqual(line.hbar, '0', `${line.name} defaulted to a free line`);
});

test('a reuse may plan a smaller owner-side figure, but never above the bound', () => {
  const reuse = planBudget({ ...base, topicSetupHbar: '0', queueSetupHbar: '0.01', debtRefreshHbar: '0.02', activationHbar: '0.02' });
  assert.equal(reuse.totalHbar, '0.7838');
  assert.throws(() => planBudget({ ...base, topicSetupHbar: '0.11' }), (error) => {
    assert.equal(error.code, 'OPERATOR_COST_UNBOUNDED');
    return true;
  });
  assert.throws(() => planBudget({ ...base, queueSetupHbar: '0.06' }), /published bound/);
  assert.throws(() => planBudget({ ...base, debtRefreshHbar: '0.06' }), /published bound/);
  assert.throws(() => planBudget({ ...base, activationHbar: '0.06' }), /published bound/);
});

test('the repayment value is part of the all-in ceiling, not outside it', () => {
  assert.equal(planBudget(base).totalHbar, '0.9838');
  assert.throws(() => planBudget({ ...base, maxFeeHbar: '0.98' }), /aggregate budget/);
});

test('a ceiling that only covers fees, not the payment, is refused', () => {
  assert.throws(() => planBudget({ ...base, maxFeeHbar: '0.2' }), (error) => {
    assert.equal(error.code, 'BUDGET_EXCEEDED');
    assert.ok(error.breakdown.lines.some((line) => line.name === 'repayment value'));
    return true;
  });
});

test('a negative or non-finite line is refused rather than defaulted', () => {
  assert.throws(() => planBudget({ ...base, headroomHbar: '-1' }), /non-negative/);
  assert.throws(() => planBudget({ ...base, evmMaxFeeHbar: 'lots' }), /non-negative/);
  assert.throws(() => planBudget({ ...base, topicSetupHbar: '-0.1' }), /non-negative/);
  assert.throws(() => planBudget({ ...base, repayTinybars: '0' }), /positive/);
  assert.throws(() => planBudget({ ...base, maxFeeHbar: '0' }), /greater than zero/);
});

test('tinybar conversion rounds up, so a ceiling never under-counts', () => {
  assert.equal(hbarToTinybars('0.05'), 5000000n);
  assert.equal(hbarToTinybars('0.000000001'), 1n);
  assert.equal(HBAR_TINYBARS, 100000000n);
});
