import assert from 'node:assert/strict';
import test from 'node:test';
import { runProspective, ABORT } from '../src/prospective.mjs';
import { buildIntent, buildOutcome, verifyLink, verifyOrder, intentDigest } from '../src/hcs-intent.mjs';

const context = {
  network: 'hedera-testnet', topicId: '0.0.999001', submitter: '0xAGENT',
  market: 'HBAR', contractId: '0.0.11729190',
  borrower: '0x834E9a0935c9C097bC2702596FfbC60f15600f41'.toLowerCase(),
  proposal: { key: '0x0aaa3eab', value: '6800', eta: '1796393084' },
  proposalAt: '1796392934.828881153', activationAt: '1796393096.979205751',
  noticeHash: 'aa11', createdAt: '2026-12-05T07:00:00Z', nonce: 'n-1',
};
const decision = { verdict: 'REPAY', reason: 'QUEUED_THREAT_WITHIN_CAP', amount: '3380000', cap: '5000000', targetHfBps: 10_200, expectedDebt: '100000000' };
const freshOk = { ok: true, debt: '100000000', proposal: { value: '6800', eta: '1796393084', used: false }, lastDebtRead: 'now' };

function hcs({ failOnIntent = false, failOnOutcome = false, ats = {} } = {}) {
  const calls = [];
  return {
    calls,
    async submit(topicId, message) {
      const body = JSON.parse(message);
      calls.push(body.kind);
      if (body.kind === 'INTENT' && failOnIntent) throw new Error('network down');
      if (body.kind === 'OUTCOME' && failOnOutcome) throw new Error('network down');
      return { at: body.kind === 'INTENT' ? (ats.intent ?? '1796392940.000000001') : (ats.outcome ?? '1796393100.000000001') };
    },
  };
}

const tx = { hash: '0xbad4d17b', amount: '3380000', repaid: { borrower: context.borrower, amount: '3380000' }, debtAfter: '96620000', at: '1796392958.744448897' };
const payOnce = () => { let n = 0; return { calls: () => n, fn: async () => { n += 1; return tx; } }; };

test('happy path: intent, guard re-read, one payment, outcome, strict order', async () => {
  const p = payOnce();
  const r = await runProspective({ decision, context, hcs: hcs(), guards: { recheck: async () => freshOk }, pay: p.fn });
  assert.equal(r.status, 'VERIFIED', JSON.stringify(r));
  assert.deepEqual(r.link ?? {}, {});
  assert.equal(p.calls(), 1);
});

test('HCS intent failure means no payment at all', async () => {
  const p = payOnce();
  const h = hcs({ failOnIntent: true });
  const r = await runProspective({ decision, context, hcs: h, guards: { recheck: async () => freshOk }, pay: p.fn });
  assert.equal(r.status, 'ABORTED');
  assert.equal(r.code, ABORT.HCS_INTENT_FAILED);
  assert.equal(p.calls(), 0);
  assert.deepEqual(h.calls, ['INTENT']);
});

test('stale state after the intent stops the payment', async () => {
  const p = payOnce();
  const r = await runProspective({
    decision, context, hcs: hcs(), pay: p.fn,
    guards: { recheck: async () => ({ ...freshOk, ok: false, reason: 'STALE_DEBT' }) },
  });
  assert.equal(r.code, ABORT.STALE_STATE);
  assert.equal(p.calls(), 0);
});

test('a queue that changed after the intent stops the payment', async () => {
  const p = payOnce();
  const r = await runProspective({
    decision, context, hcs: hcs(), pay: p.fn,
    guards: { recheck: async () => ({ ...freshOk, proposal: { value: '6600', eta: '1796393084', used: false } }) },
  });
  assert.equal(r.code, ABORT.GUARD_FAILED);
  assert.equal(p.calls(), 0);
});

test('a failed outcome anchor never retries the payment', async () => {
  const p = payOnce();
  const r = await runProspective({ decision, context, hcs: hcs({ failOnOutcome: true }), guards: { recheck: async () => freshOk }, pay: p.fn });
  assert.equal(r.status, 'OUTCOME_UNANCHORED');
  assert.equal(p.calls(), 1, 'the payment happened once and was not repeated');
  assert.match(r.note, /not re-paid/);
});

test('an activation that precedes the payment is an order violation', async () => {
  const p = payOnce();
  const bad = { ...context, activationAt: '1796392950.000000000' };
  const r = await runProspective({ decision, context: bad, hcs: hcs(), guards: { recheck: async () => freshOk }, pay: p.fn });
  assert.equal(r.code, ABORT.ORDER_VIOLATION);
});

test('the outcome only links to its own intent and transaction', () => {
  const intent = buildIntent({ ...context, amount: decision.amount, cap: decision.cap, decision });
  const outcome = buildOutcome({ intent, tx, observedAt: '2026-12-05T07:00:00Z' });
  assert.equal(verifyLink(outcome, intent, tx).ok, true);

  const otherIntent = buildIntent({ ...context, nonce: 'n-2', amount: decision.amount, cap: decision.cap, decision });
  assert.equal(verifyLink(outcome, otherIntent, tx).ok, false);

  const otherTx = { ...tx, hash: '0xdead' };
  assert.equal(verifyLink(outcome, intent, otherTx).ok, false);
});

test('intent digest binds the amounts and the queue', () => {
  const a = buildIntent({ ...context, amount: '3380000', cap: '5000000', decision });
  const b = buildIntent({ ...context, amount: '3380001', cap: '5000000', decision });
  assert.notEqual(intentDigest(a), intentDigest(b));
});

test('order needs all four timestamps, in strict sequence', () => {
  assert.equal(verifyOrder({ proposalAt: '1.000000001', intentAt: '2.000000001', repayAt: '3.000000001', activationAt: '4.000000001' }).ok, true);
  assert.equal(verifyOrder({ proposalAt: '1.000000001', intentAt: '3.000000001', repayAt: '2.000000001', activationAt: '4.000000001' }).ok, false);
  assert.equal(verifyOrder({ proposalAt: '1.000000001', intentAt: null, repayAt: '3.000000001', activationAt: '4.000000001' }).ok, false);
});
