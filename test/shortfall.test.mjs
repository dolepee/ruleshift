import assert from 'node:assert/strict';
import test from 'node:test';
import { capShortfall, requiredRepayTinybars } from '../src/shortfall.mjs';
import { decide, REPAY, ESCALATE } from '../src/decision.mjs';

const POSITION = { collateral: 144_930_000n, debt: 100_000_000n, liquidationThresholdBps: 6690n };
const cap = 5_000_000n;

test('the helper reproduces the decision engine exactly on the reported case', () => {
  // Decision: floor(100000001 * 6800 / 10200) = 66666667 -> repay 33333333.
  const d = decide({
    notice: { parameter: 'liquidationThresholdBps', newValue: 6800 },
    onchain: { queued: true, parameter: 'liquidationThresholdBps', value: '6800', eta: 0 },
    position: { collateral: 100_000_001n, debt: 100_000_000n, liquidationThresholdBps: 6800n },
    policy: { maxRepayCap: 1_000_000_000n, targetHfBps: 10_200, nowSeconds: 1 },
  });
  const h = capShortfall({ collateral: 100_000_001n, debt: 100_000_000n, nextLtBps: 6800, capTinybars: 1_000_000_000n });
  assert.equal(d.verdict, REPAY);
  assert.equal(d.minRepay, '33333333');
  assert.equal(h.requiredRepayTinybars, d.minRepay, 'helper and decision must not drift');
});

test('parity holds across a range of positions and thresholds', () => {
  const cases = [
    [144_930_000n, 100_000_000n, 6690],
    [144_930_000n, 100_000_000n, 6800],
    [1n, 1n, 5000],
    [999_999_999n, 123_456_789n, 6100],
    [100_000_001n, 100_000_000n, 6800],
  ];
  for (const [C, D, lt] of cases) {
    const d = decide({
      notice: { parameter: 'liquidationThresholdBps', newValue: lt },
      onchain: { queued: true, parameter: 'liquidationThresholdBps', value: String(lt), eta: 0 },
      position: { collateral: C, debt: D, liquidationThresholdBps: BigInt(lt) },
      policy: { maxRepayCap: 10n ** 12n, targetHfBps: 10_200, nowSeconds: 1 },
    });
    const h = capShortfall({ collateral: C, debt: D, nextLtBps: lt, capTinybars: 10n ** 12n });
    if (d.verdict === REPAY) assert.equal(h.requiredRepayTinybars, d.minRepay, `${C}/${D}/${lt}`);
  }
});

test('the remaining cap is used, not the gross cap', () => {
  const need = 4_942_971n;
  const gross = capShortfall({ collateral: POSITION.collateral, debt: POSITION.debt, nextLtBps: 6690, capTinybars: need + 1_000_000n });
  assert.equal(gross.execution, 'REPAY_WITHIN_CAP');
  const spent = capShortfall({
    collateral: POSITION.collateral, debt: POSITION.debt, nextLtBps: 6690,
    capTinybars: need + 1_000_000n, consumedTinybars: 1_000_000n,
  });
  assert.equal(spent.availableCapTinybars, need.toString());
  assert.equal(spent.capCoversRequired, true, 'exactly the remaining cap is still enough');

  const oneShort = capShortfall({
    collateral: POSITION.collateral, debt: POSITION.debt, nextLtBps: 6690,
    capTinybars: need + 1_000_000n, consumedTinybars: 1_000_001n,
  });
  assert.equal(oneShort.shortfallTinybars, '1');
  assert.equal(oneShort.execution, 'NONE');
});

test('a shortfall pays nothing and never claims a execution', () => {
  const r = capShortfall({ collateral: POSITION.collateral, debt: POSITION.debt, nextLtBps: 6690, capTinybars: 1_000_000n });
  assert.equal(r.execution, 'NONE');
  assert.equal(r.reason, 'CAP_BELOW_REQUIRED');
  assert.ok(BigInt(r.projectedHfBps) < 10_200n);
  assert.match(r.note, /No partial repayment/);
});

test('negative inputs are refused rather than interpreted', () => {
  assert.throws(() => capShortfall({ collateral: -1n, debt: 1n, nextLtBps: 6690, capTinybars: 1n }), /collateral/);
  assert.throws(() => capShortfall({ collateral: 1n, debt: -1n, nextLtBps: 6690, capTinybars: 1n }), /debt/);
  assert.throws(() => capShortfall({ collateral: 1n, debt: 1n, nextLtBps: 6690, capTinybars: -1n }), /cap/);
});

test('the escalate response carries the advisory without changing the verdict', () => {
  const d = decide({
    notice: { parameter: 'liquidationThresholdBps', newValue: 6200 },
    onchain: { queued: true, parameter: 'liquidationThresholdBps', value: '6200', eta: 0 },
    position: { collateral: POSITION.collateral, debt: POSITION.debt, liquidationThresholdBps: 6200n },
    policy: { maxRepayCap: cap, targetHfBps: 10_200, nowSeconds: 1 },
  });
  assert.equal(d.verdict, ESCALATE);
  assert.equal(d.reason, 'ABOVE_CAP');
  assert.ok(d.advisory, 'an advisory is attached');
  assert.equal(d.advisory.requiredRepayTinybars, d.minRepay);
  assert.equal(d.advisory.execution, 'NONE');
  assert.equal(d.advisory.shortfallTinybars, (BigInt(d.minRepay) - cap).toString());
});

test('the decision and the advisory share one function, not two copies', () => {
  const cases = [[144_930_000n, 100_000_000n, 6690], [100_000_001n, 100_000_000n, 6800], [5n, 9n, 7000]];
  for (const [C, D, lt] of cases) {
    const shared = requiredRepayTinybars({ collateral: C, debt: D, ltBps: lt, targetHfBps: 10_200 });
    const d = decide({
      notice: { parameter: 'liquidationThresholdBps', newValue: lt },
      onchain: { queued: true, parameter: 'liquidationThresholdBps', value: String(lt), eta: 0 },
      position: { collateral: C, debt: D, liquidationThresholdBps: BigInt(lt) },
      policy: { maxRepayCap: 10n ** 12n, targetHfBps: 10_200, nowSeconds: 1 },
    });
    if (d.verdict === REPAY) assert.equal(d.minRepay, shared.toString(), `${C}/${D}/${lt}`);
  }
});

test('a verified consumed snapshot moves the gate to the remaining cap', () => {
  const required = requiredRepayTinybars({ collateral: POSITION.collateral, debt: POSITION.debt, ltBps: 6690, targetHfBps: 10_200 });
  const base = {
    notice: { parameter: 'liquidationThresholdBps', newValue: 6690 },
    onchain: { queued: true, parameter: 'liquidationThresholdBps', value: '6690', eta: 0 },
    position: { collateral: POSITION.collateral, debt: POSITION.debt, liquidationThresholdBps: 6690n },
  };
  // remaining exactly equals the requirement
  const exact = decide({ ...base, policy: { maxRepayCap: 5_000_000n, consumed: 5_000_000n - required, targetHfBps: 10_200, nowSeconds: 1 } });
  assert.equal(exact.verdict, REPAY, JSON.stringify(exact));
  assert.equal(exact.minRepay, required.toString());

  // one tinybar less remaining escalates on the remaining cap
  const short = decide({ ...base, policy: { maxRepayCap: 5_000_000n, consumed: 5_000_000n - required + 1n, targetHfBps: 10_200, nowSeconds: 1 } });
  assert.equal(short.verdict, ESCALATE);
  assert.equal(short.reason, 'ABOVE_REMAINING_CAP');
  assert.equal(short.advisory.capBasis, 'REMAINING_CAP');
  assert.equal(short.advisory.availableCapTinybars, (required - 1n).toString());
  assert.equal(short.advisory.shortfallTinybars, '1');
  assert.equal(short.advisory.execution, 'NONE');
});

test('without a snapshot the advisory says gross, not remaining', () => {
  const d = decide({
    notice: { parameter: 'liquidationThresholdBps', newValue: 6200 },
    onchain: { queued: true, parameter: 'liquidationThresholdBps', value: '6200', eta: 0 },
    position: { collateral: POSITION.collateral, debt: POSITION.debt, liquidationThresholdBps: 6200n },
    policy: { maxRepayCap: 5_000_000n, targetHfBps: 10_200, nowSeconds: 1 },
  });
  assert.equal(d.verdict, ESCALATE);
  assert.equal(d.reason, 'ABOVE_CAP');
  assert.equal(d.advisory.capBasis, 'GROSS_CAP');
});
