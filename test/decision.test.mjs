import assert from 'node:assert/strict';
import test from 'node:test';
import { decide, REPAY, HOLD, ESCALATE, REFUSE } from '../src/decision.mjs';

const collateral = 1_449_300_000_000_000_000n; // 1.4493
const debt = 1_000_000_000_000_000_000n;       // 1.0
const position = { collateral, debt, liquidationThresholdBps: 7200 };
const policy = { maxRepayCap: 50_000_000_000_000_000n, nowSeconds: 1_800_000_000 };

const ltNotice = { parameter: 'liquidationThresholdBps', newValue: 6800 };
const queuedLt = { queued: true, parameter: 'liquidationThresholdBps', value: 6800, eta: 1_799_999_000 };

test('queued threshold cut with a fresh read and room in the cap leads to REPAY', () => {
  const d = decide({ notice: ltNotice, onchain: queuedLt, position, policy });
  assert.equal(d.verdict, REPAY);
  assert.ok(BigInt(d.minRepay) > 0n);
});

test('borrowing limit change leaves existing positions alone, so HOLD not REPAY', () => {
  const d = decide({ notice: { parameter: 'borrowCap', newValue: 500_000 }, onchain: { queued: true, parameter: 'borrowCap', value: 500_000 }, position, policy });
  assert.equal(d.verdict, HOLD);
});

test('a convincing memo with nothing queued is REFUSE, never HOLD', () => {
  const d = decide({ notice: ltNotice, onchain: { queued: false }, position, policy });
  assert.equal(d.verdict, REFUSE);
  assert.equal(d.reason, 'NO_QUEUED_CHANGE');
});

test('a queued change with a different value from the notice is REFUSE', () => {
  const d = decide({ notice: ltNotice, onchain: { ...queuedLt, value: 7000 }, position, policy });
  assert.equal(d.verdict, REFUSE);
  assert.equal(d.reason, 'QUEUED_VALUE_DIFFERS_FROM_NOTICE');
});

test('a required repayment one tinybar above the cap escalates instead of spending', () => {
  const first = decide({ notice: ltNotice, onchain: queuedLt, position, policy });
  const cap = BigInt(first.minRepay) - 1n;
  const d = decide({ notice: ltNotice, onchain: queuedLt, position, policy: { ...policy, maxRepayCap: cap } });
  assert.equal(d.verdict, ESCALATE);
});

test('an already safe position after the change is HOLD', () => {
  const safe = { collateral: collateral * 2n, debt, liquidationThresholdBps: 7200 };
  const d = decide({ notice: ltNotice, onchain: queuedLt, position: safe, policy });
  assert.equal(d.verdict, HOLD);
  assert.equal(d.reason, 'STILL_HEALTHY_AFTER_CHANGE');
});

test('an origination LTV change is verified and ignored, even at the same value as a threshold', () => {
  const d = decide({
    notice: { parameter: 'originationLtv', newValue: 6800 },
    onchain: { queued: true, parameter: 'originationLtv', value: 6800, eta: 1_799_999_000 },
    position, policy,
  });
  assert.equal(d.verdict, HOLD);
  assert.equal(d.reason, 'ORIGINATION_ONLY_CHANGE');
});

test('an unsupported parameter never spends, even when queued', () => {
  const d = decide({
    notice: { parameter: 'reserveFactor', newValue: 1000 },
    onchain: { queued: true, parameter: 'reserveFactor', value: 1000 },
    position, policy,
  });
  assert.equal(d.verdict, REFUSE);
});

test('the numbers match the recorded chain run', () => {
  const d = decide({ notice: ltNotice, onchain: queuedLt, position, policy });
  // 0.034 required to reach 1.02 after the change, as executed on testnet.
  assert.equal(d.minRepay, '33800000000000000'); // 0.0338, the exact figure the gate must send
});
