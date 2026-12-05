import assert from 'node:assert/strict';
import test from 'node:test';
import { runProspective, reconcile, ABORT } from '../src/prospective.mjs';
import { buildIntent, buildOutcome } from '../src/hcs-intent.mjs';
import { digest, seal } from '../src/receipt.mjs';
import { consensusTime } from '../src/hcs-adapter.mjs';

const context = {
  network: 'hedera-testnet', topicId: '0.0.999001', payer: '0.0.11726386', submitter: '0.0.11726386',
  market: 'HBAR', contractId: '0.0.11729190', contractEvm: '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d',
  borrower: '0x834e9a0935c9c097bc2702596ffbcf0c15600f41',
  proposal: { key: '0x0aaa3eab', value: '6800', eta: '1796393084' },
  proposalAt: '1796392934.828881153',
  noticeHash: 'aa11', createdAt: '2026-12-05T07:00:00Z', nonce: 'n-1',
};
const decision = { verdict: 'REPAY', reason: 'QUEUED_THREAT_WITHIN_CAP', amount: '3380000', cap: '5000000', targetHfBps: 10_200, expectedDebt: '100000000' };
const freshOk = { ok: true, debt: '100000000', proposal: { value: '6800', eta: '1796393084', used: false }, lastDebtRead: 1, remainingCap: '5000000' };

const repayRecord = {
  result: 'SUCCESS', to: context.contractEvm, contract_id: context.contractId,
  timestamp: '1796392958.744448897', amount: '3380000', value: '33800000000000000',
  calldata: { borrower: context.borrower, key: '0x0aaa3eab', expectedDebt: '100000000', expectedValue: '6800', expectedEta: '1796393084' },
  log: { borrower: context.borrower, amount: '3380000' },
  debtAfter: '96620000',
};

// A fake topic that stores exactly what is submitted, and can be made hostile.
function topic({ failSubmit = null, mutateIntent = null, wrongPayer = false, intentAt = '1796392940.000000001', outcomeAt = '1796393100.000000001' } = {}) {
  const messages = [];
  return {
    messages,
    async submit(body) {
      if (failSubmit === body.kind) throw new Error('network down');
      const copy = JSON.parse(JSON.stringify(body));
      if (body.kind === 'INTENT' && mutateIntent) mutateIntent(copy);
      messages.push({
        topicId: context.topicId,
        sequence: String(messages.length + 1),
        consensusTimestamp: body.kind === 'INTENT' ? intentAt : outcomeAt,
        payerAccountId: wrongPayer ? '0.0.555' : context.payer,
        contents: JSON.stringify(copy),
      });
    },
    async readAll() { return messages; },
  };
}

const payOnce = () => { let n = 0; const fn = async () => { n += 1; return '0xbad4d17b'; }; fn.calls = () => n; return fn; };
const store = () => { const rows = []; return { rows, persist: async (r) => { rows.push(r); } }; };

const base = (over = {}) => ({
  decision, context, hcs: topic(), guards: { recheck: async () => freshOk },
  pay: payOnce(), store: store(), fetchRepay: async () => repayRecord, now: 1764918000000, ...over,
});

test('happy path verifies from records, not from what was submitted', async () => {
  const r = await runProspective(base());
  assert.equal(r.status, 'PENDING_ACTIVATION', JSON.stringify(r));
  assert.equal(r.txHash, '0xbad4d17b');
});

test('HCS intent failure means no payment', async () => {
  const pay = payOnce();
  const r = await runProspective(base({ hcs: topic({ failSubmit: 'INTENT' }), pay }));
  assert.equal(r.code, ABORT.HCS_INTENT_FAILED);
  assert.equal(pay.calls(), 0);
});

test('an honest submit that is not found on the topic blocks payment', async () => {
  const pay = payOnce();
  const hcs = { submit: async () => {}, readAll: async () => [] };
  const r = await runProspective(base({ hcs, pay }));
  assert.equal(r.code, ABORT.INTENT_UNPROVEN);
  assert.equal(pay.calls(), 0);
});

test('a wrong payer on the topic blocks payment', async () => {
  const r = await runProspective(base({ hcs: topic({ wrongPayer: true }) }));
  assert.equal(r.code, ABORT.INTENT_UNPROVEN);
  assert.ok(r.failures.some((f) => f.code === 'WRONG_PAYER'));
});

test('bytes altered on the topic block payment', async () => {
  const r = await runProspective(base({ hcs: topic({ mutateIntent: (m) => { m.amount = '1'; } }) }));
  assert.equal(r.code, ABORT.INTENT_UNPROVEN);
  assert.ok(r.failures.some((f) => f.code === 'INTENT_BYTES_ALTERED'));
});

test('an intent recorded before the queued change blocks payment', async () => {
  const r = await runProspective(base({ hcs: topic({ intentAt: '1796392900.000000000' }) }));
  assert.equal(r.code, ABORT.INTENT_ORDER);
});

test('stale guards after the intent block payment', async () => {
  const pay = payOnce();
  const r = await runProspective(base({ pay, guards: { recheck: async () => ({ ...freshOk, ok: false, reason: 'STALE_DEBT' }) } }));
  assert.equal(r.code, ABORT.STALE_STATE);
  assert.equal(pay.calls(), 0);
});

test('a missing expected debt is refused before signing', async () => {
  const pay = payOnce();
  const r = await runProspective(base({ pay, decision: { ...decision, expectedDebt: undefined } }));
  assert.equal(r.code, ABORT.GUARD_FAILED);
  assert.equal(pay.calls(), 0);
});

test('debt that moved after the intent blocks payment', async () => {
  const pay = payOnce();
  const r = await runProspective(base({ pay, guards: { recheck: async () => ({ ...freshOk, debt: '90000000' }) } }));
  assert.equal(r.code, ABORT.GUARD_FAILED);
  assert.equal(pay.calls(), 0);
});

test('a different market in the record is refused after payment, and reported as paid', async () => {
  const r = await runProspective(base({ fetchRepay: async () => ({ ...repayRecord, to: '0xdead' }) }));
  assert.equal(r.status, 'PAID_BUT_UNPROVEN');
  assert.equal(r.txHash, '0xbad4d17b');
  assert.ok(r.failures.some((f) => f.code === 'WRONG_MARKET_TARGET'));
});

test('wrong debt in the record is refused', async () => {
  const r = await runProspective(base({ fetchRepay: async () => ({ ...repayRecord, calldata: { ...repayRecord.calldata, expectedDebt: '1' } }) }));
  assert.equal(r.status, 'PAID_BUT_UNPROVEN');
});

test('a payment error is reported as unknown, never as not paid', async () => {
  const r = await runProspective(base({ pay: async () => { throw new Error('timeout'); } }));
  assert.equal(r.status, 'UNKNOWN_SEND');
  assert.match(r.note, /do not resend/);
});

test('the hash is persisted before the receipt is read', async () => {
  const s = store();
  await runProspective(base({ store: s }));
  assert.equal(s.rows[0].hash, '0xbad4d17b');
});

test('a failed outcome anchor does not repeat the payment', async () => {
  const pay = payOnce();
  const r = await runProspective(base({ pay, hcs: topic({ failSubmit: 'OUTCOME' }) }));
  assert.equal(r.status, 'OUTCOME_UNANCHORED');
  assert.equal(pay.calls(), 1);
});

test('an outcome recorded before the payment is rejected', async () => {
  const r = await runProspective(base({ hcs: topic({ outcomeAt: '1796392950.000000000' }) }));
  assert.equal(r.status, 'PAID_BUT_UNPROVEN');
  assert.ok(r.failures.some((f) => f.code === 'OUTCOME_BEFORE_PAYMENT'));
});

test('malformed timestamps are rejected, not sorted as zero', async () => {
  const r = await runProspective(base({ hcs: topic({ intentAt: '1796392940' }) }));
  assert.equal(r.status, 'ABORTED');
});

test('an activation record that fails its checks is never VERIFIED', async () => {
  const badActivation = { result: 'FAILED', to: context.contractEvm, timestamp: '1796393096.979205751' };
  const r = await runProspective(base({ fetchActivation: async () => badActivation }));
  assert.equal(r.status, 'PAID_BUT_UNPROVEN');
  assert.ok(r.failures.some((f) => f.code === 'ACTIVATION_NOT_SUCCESS'));
});

test('an activation missing its timestamp is refused, not defaulted', async () => {
  const r = await runProspective(base({ fetchActivation: async () => ({ result: 'SUCCESS', to: context.contractEvm }) }));
  assert.equal(r.status, 'PAID_BUT_UNPROVEN');
  assert.ok(r.failures.some((f) => f.code === 'ACTIVATION_FIELD_MISSING'));
});

test('an activation before the payment is an order violation', async () => {
  const r = await runProspective(base({ fetchActivation: async () => ({ result: 'SUCCESS', to: context.contractEvm, timestamp: '1796392950.000000000' }) }));
  assert.equal(r.status, 'PAID_BUT_UNPROVEN');
  assert.equal(r.code, ABORT.ORDER_VIOLATION);
});

test('a record amount that differs from the intent is refused', async () => {
  const r = await runProspective(base({ fetchRepay: async () => ({ ...repayRecord, amount: '1' }) }));
  assert.equal(r.status, 'PAID_BUT_UNPROVEN');
  assert.ok(r.failures.some((f) => f.code === 'AMOUNT_DIFFERS_FROM_INTENT'));
});

test('a record missing a required field names the field', async () => {
  const r = await runProspective(base({ fetchRepay: async () => ({ ...repayRecord, calldata: { ...repayRecord.calldata, expectedEta: undefined } }) }));
  assert.equal(r.status, 'PAID_BUT_UNPROVEN');
  assert.ok(r.failures.some((f) => f.code === 'REPAY_FIELD_MISSING' && f.field === 'calldata.expectedEta'));
});

test('reconcile never resends and reports what the record shows', async () => {
  const paid = await reconcile('0xbad4d17b', async () => repayRecord, context);
  assert.equal(paid.status, 'PAID_AND_PROVEN');
  const unknown = await reconcile('0xbad4d17b', async () => null, context);
  assert.equal(unknown.status, 'STILL_UNKNOWN');
});

test('consensus timestamps compare exactly', () => {
  assert.equal(consensusTime('1796392934.828881153'), 1796392934828881153n);
  assert.equal(consensusTime('1796392934'), null);
});
