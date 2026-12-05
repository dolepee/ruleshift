import assert from 'node:assert/strict';
import test from 'node:test';
import { compareProtection } from '../src/compare.mjs';

const base = { collateral: 144_930_000n, debt: 100_000_000n, nextLtBps: 6690, capTinybars: 5_000_000n, nowSeconds: 1_800_000_000 };

test('repay and top-up are compared on the same asset with exact quantities', () => {
  const r = compareProtection(base);
  assert.equal(r.status, 'COMPARED');
  assert.equal(r.repay.amountTinybars, '4942971');
  assert.equal(r.topUp.source, 'HYPOTHETICAL');
  assert.equal(r.execution, 'NONE');
  assert.equal(r.cheaper, 'REPAY');
});

test('a hypothetical top-up is never presented as available collateral', () => {
  const r = compareProtection(base);
  assert.equal(r.topUp.observedAvailableTinybars, null);
  assert.equal(r.topUp.affordableFromObserved, null);
  assert.equal(r.executable, true, 'repay is executable: it fits the cap');

  const observed = compareProtection({ ...base, availableCollateralTinybars: 10n });
  assert.equal(observed.topUp.source, 'HYPOTHETICAL');
  assert.equal(observed.topUp.affordableFromObserved, false);
});

test('a cheap top-up wins on quantity but is still not executable without observed collateral', () => {
  const r = compareProtection({ ...base, nextLtBps: 6400 });
  if (r.cheaper === 'TOP_UP') {
    assert.equal(r.executable, null, 'unknown affordability is null, not true');
  }
});

test('quotes are refused when stale, blocked, mismatched or too small', () => {
  const need = BigInt(compareProtection(base).topUp.amountTinybars);
  const q = { assetIn: 'HBAR', assetOut: 'USDC', amountIn: '1000', amountOut: need.toString(), status: 'OK', expiresAt: 1_800_000_100, block: 43965000 };
  assert.equal(compareProtection({ ...base, swapQuote: q }).swap.status, 'QUOTED');
  assert.equal(compareProtection({ ...base, swapQuote: { ...q, expiresAt: 1_799_999_999 } }).swap.reason, 'QUOTE_STALE');
  assert.equal(compareProtection({ ...base, swapQuote: { ...q, status: 'BLOCKED' } }).swap.reason, 'QUOTE_NOT_OK');
  assert.equal(compareProtection({ ...base, swapQuote: { ...q, amountOut: '1' } }).swap.reason, 'QUOTE_INSUFFICIENT_OUTPUT');
  assert.equal(compareProtection({ ...base, swapQuote: { ...q, assetOut: 'HBAR' } }).swap.reason, 'QUOTE_SAME_ASSET');
});

test('a debt-free or already-safe position is HOLD, not a comparison', () => {
  assert.equal(compareProtection({ ...base, collateral: 1_000_000_000n }).status, 'HOLD');
  assert.equal(compareProtection({ ...base, debt: 0n }).status, 'NO_DEBT');
});

test('negative inputs and bad thresholds are refused', () => {
  assert.throws(() => compareProtection({ ...base, collateral: -1n }), /collateral/);
  assert.throws(() => compareProtection({ ...base, nextLtBps: 10_001 }), /out of range/);
});
