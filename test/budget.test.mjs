import assert from 'node:assert/strict';
import test from 'node:test';
import { planBudget, hbarToTinybars, HBAR_TINYBARS } from '../src/budget.mjs';

const base = {
  maxFeeHbar: '1', repayTinybars: '3380000', hcsMessages: 2,
  hcsFeeHbar: '0.05', evmMaxFeeHbar: '0.5', headroomHbar: '0.1', topicSetupHbar: '0',
};

test('the aggregate includes every planned line', () => {
  const b = planBudget(base);
  const total = b.lines.reduce((sum, line) => sum + BigInt(line.tinybars), 0n);
  assert.equal(total, 73380000n);
  assert.equal(b.totalHbar, '0.7338');
  assert.equal(b.purchase, 'none');
  assert.deepEqual(b.lines.map((l) => l.name), ['topic/setup', 'HCS messages (2)', 'repayment value', 'EVM maximum fee', 'headroom']);
});

test('the repayment value is part of the ceiling, not outside it', () => {
  // 0.0338 + 0.10 + 0.50 + 0.10 = 0.7338
  assert.equal(planBudget({ ...base, maxFeeHbar: '0.75' }).totalHbar, '0.7338');
  assert.throws(() => planBudget({ ...base, maxFeeHbar: '0.7' }), /aggregate budget/);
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
  assert.throws(() => planBudget({ ...base, repayTinybars: '0' }), /positive/);
  assert.throws(() => planBudget({ ...base, maxFeeHbar: '0' }), /greater than zero/);
});

test('tinybar conversion rounds up, so a ceiling never under-counts', () => {
  assert.equal(hbarToTinybars('0.05'), 5000000n);
  assert.equal(hbarToTinybars('0.000000001'), 1n);
  assert.equal(HBAR_TINYBARS, 100000000n);
});
