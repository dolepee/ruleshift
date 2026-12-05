import assert from 'node:assert/strict';
import test from 'node:test';
import { compareProtection } from '../src/compare.mjs';

const base = { collateral: 144_930_000n, debt: 100_000_000n, nextLtBps: 6690, capTinybars: 5_000_000n, nowSeconds: 1_800_000_000 };

test('the reported case: repay is cheaper but blocked, top-up is feasible', () => {
  const r = compareProtection({ ...base, nextLtBps: 6200, walletCollateralTinybars: 25_000_000n });
  assert.equal(r.repay.amountTinybars, '11905295');
  assert.equal(r.repay.withinCap, false);
  assert.equal(r.topUp.amountTinybars, '19586130');
  assert.equal(r.topUp.affordable, true);
  assert.deepEqual(r.cheapest, { action: 'REPAY', amountTinybars: '11905295' });
  assert.deepEqual(r.feasible, { action: 'TOP_UP', amountTinybars: '19586130', basis: 'WITHIN_OBSERVED_WALLET_COLLATERAL' });
  assert.equal(r.recommendation, 'CHEAPEST_INFEASIBLE_TAKE_FEASIBLE');
  assert.equal(r.execution, 'NONE');
});

test('no feasible option is a human review, not a recommendation', () => {
  const r = compareProtection({ ...base, nextLtBps: 6200, walletCollateralTinybars: 1_000n });
  assert.equal(r.feasible, null);
  assert.equal(r.recommendation, 'HUMAN_REVIEW');
  assert.equal(r.humanReview.requiredRepayTinybars, '11905295');
  assert.equal(r.humanReview.shortfallTinybars, undefined);
  assert.equal(r.humanReview.availableCapTinybars, '5000000');
});

test('unknown wallet collateral cannot be called feasible', () => {
  const r = compareProtection({ ...base, nextLtBps: 6200 });
  assert.equal(r.topUp.affordable, null);
  assert.equal(r.assumptions.walletCollateral, 'UNKNOWN');
  assert.equal(r.recommendation, 'HUMAN_REVIEW');
});

test('the cheapest repay within cap is recommended directly', () => {
  const r = compareProtection(base);
  assert.deepEqual(r.cheapest, { action: 'REPAY', amountTinybars: '4942971' });
  assert.deepEqual(r.feasible, { action: 'REPAY', amountTinybars: '4942971', basis: 'WITHIN_REPAY_CAP' });
  assert.equal(r.recommendation, 'TAKE_CHEAPEST_FEASIBLE');
});

test('marginal quantities are scaled, not silently zero', () => {
  const r = compareProtection(base);
  assert.equal(r.marginalPerMillionTinybars.repay, '96');
  assert.equal(r.marginalPerMillionTinybars.topUp, '66');
});

test('quotes are refused when stale, blocked, mismatched or too small', () => {
  const need = BigInt(compareProtection(base).topUp.amountTinybars);
  const q = { assetIn: 'HBAR', assetOut: 'USDC', amountIn: '1000', amountOut: need.toString(), status: 'OK', expiresAt: 1_800_000_100, block: 43965000 };
  assert.equal(compareProtection({ ...base, swapQuote: q }).swap.status, 'QUOTED');
  assert.equal(compareProtection({ ...base, swapQuote: { ...q, expiresAt: 1_799_999_999 } }).swap.reason, 'QUOTE_STALE');
  assert.equal(compareProtection({ ...base, swapQuote: { ...q, status: 'BLOCKED' } }).swap.reason, 'QUOTE_NOT_OK');
  assert.equal(compareProtection({ ...base, swapQuote: { ...q, amountOut: '1' } }).swap.reason, 'QUOTE_INSUFFICIENT_OUTPUT');
});

test('a debt-free or already-safe position is HOLD', () => {
  assert.equal(compareProtection({ ...base, collateral: 1_000_000_000n }).status, 'HOLD');
  assert.equal(compareProtection({ ...base, debt: 0n }).status, 'NO_DEBT');
});
