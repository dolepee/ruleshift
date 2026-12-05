import assert from 'node:assert/strict';
import test from 'node:test';
import { capShortfall } from '../src/shortfall.mjs';

const base = { collateral: 144_930_000n, debt: 100_000_000n, nextLtBps: 6690, targetHfBps: 10_200 };

test('a cap that covers the requirement projects the target health factor', () => {
  const r = capShortfall({ ...base, capTinybars: 5_000_000n });
  assert.equal(r.requiredRepayTinybars, '4942971');
  assert.equal(r.capCoversRequired, true);
  assert.equal(r.shortfallTinybars, '0');
  assert.equal(r.execution, 'REPAY_FULL');
  assert.ok(Number(r.projectedHfBps) >= 10_200, `projected ${r.projectedHfBps}`);
});

test('one tinybar short is an exact shortfall and no execution', () => {
  const need = 4_942_971n;
  const r = capShortfall({ ...base, capTinybars: need - 1n });
  assert.equal(r.capCoversRequired, false);
  assert.equal(r.shortfallTinybars, '1');
  assert.equal(r.execution, 'NONE');
  assert.equal(r.reason, 'CAP_BELOW_REQUIRED');
  assert.ok(BigInt(r.projectedHfBps) < 10_200n);
});

test('an exact cap is within the cap', () => {
  const r = capShortfall({ ...base, capTinybars: 4_942_971n });
  assert.equal(r.capCoversRequired, true);
  assert.equal(r.execution, 'REPAY_FULL');
});

test('a zero cap reports the whole requirement as shortfall and pays nothing', () => {
  const r = capShortfall({ ...base, capTinybars: 0n });
  assert.equal(r.shortfallTinybars, '4942971');
  assert.equal(r.projectedDebtTinybars, '100000000');
  assert.equal(r.execution, 'NONE');
});

test('the same inputs always produce the same numbers', () => {
  const a = capShortfall({ ...base, capTinybars: 1_000_000n });
  const b = capShortfall({ ...base, capTinybars: 1_000_000n });
  assert.deepEqual(a, b);
});

test('an absurd threshold is refused rather than guessed', () => {
  assert.throws(() => capShortfall({ ...base, nextLtBps: 10_001, capTinybars: 1n }), /out of range/);
});
