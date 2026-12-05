// Independent proof. Nothing here trusts the caller: records are read from the
// mirror node and compared against the intent bytes and the market's own events.

import { digest } from './receipt.mjs';
import { consensusTime } from './hcs-adapter.mjs';

const TINYBAR = 10n ** 10n;
const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** Find the intent message on the trusted topic, by bytes and digest. */
export function findIntentRecord(intent, records, { topicId, payer }) {
  const failures = [];
  const body = JSON.parse(JSON.stringify(intent));
  const candidates = records.filter((r) => {
    try { return JSON.parse(r.contents).kind === 'INTENT'; } catch { return false; }
  });
  const match = candidates.find((r) => {
    try { return JSON.parse(r.contents).digest === intent.digest; } catch { return false; }
  });
  if (!match) return { ok: false, failures: [{ code: 'INTENT_NOT_FOUND_ON_TOPIC' }] };
  if (!eq(match.topicId, topicId)) failures.push({ code: 'WRONG_TOPIC', got: match.topicId });
  if (payer && !eq(match.payerAccountId, payer)) failures.push({ code: 'WRONG_PAYER', got: match.payerAccountId });
  const parsed = JSON.parse(match.contents);
  const observed = parsed.digest;
  const recomputed = digest(Object.fromEntries(Object.entries(parsed).filter(([k]) => k !== 'digest')));
  if (observed !== recomputed) failures.push({ code: 'INTENT_BYTES_ALTERED' });
  const at = consensusTime(match.consensusTimestamp);
  if (at === null) failures.push({ code: 'INTENT_TIMESTAMP_MALFORMED', got: match.consensusTimestamp });
  return { ok: failures.length === 0, failures, record: match, at, parsed, body };
}

/** The repayment record from the market, checked on its own terms. */
export function verifyRepayment({ record, contractId, contractEvm, borrower, proposal, expectedAmount }) {
  const failures = [];
  if (!record) return { ok: false, failures: [{ code: 'REPAY_RECORD_MISSING' }] };

  // Strict presence: a record missing a field is refused, never defaulted.
  for (const [label, value] of Object.entries({
    result: record.result, to: record.to, timestamp: record.timestamp, amount: record.amount,
    'calldata.borrower': record.calldata?.borrower, 'calldata.key': record.calldata?.key,
    'calldata.expectedDebt': record.calldata?.expectedDebt, 'calldata.expectedValue': record.calldata?.expectedValue,
    'calldata.expectedEta': record.calldata?.expectedEta, 'log.borrower': record.log?.borrower, 'log.amount': record.log?.amount,
  })) {
    if (value === undefined || value === null || value === '') failures.push({ code: 'REPAY_FIELD_MISSING', field: label });
  }
  if (expectedAmount !== undefined && String(record.amount) !== String(expectedAmount)) {
    failures.push({ code: 'AMOUNT_DIFFERS_FROM_INTENT', record: record.amount, intent: String(expectedAmount) });
  }
  if (record.result !== 'SUCCESS') failures.push({ code: 'REPAY_NOT_SUCCESS', got: record.result });
  if (!eq(record.to, contractEvm)) failures.push({ code: 'WRONG_MARKET_TARGET', got: record.to });
  if (record.contract_id && !eq(record.contract_id, contractId)) failures.push({ code: 'WRONG_EMITTER', got: record.contract_id });
  const c = record.calldata ?? {};
  if (!eq(c.borrower, borrower)) failures.push({ code: 'BORROWER_MISMATCH', got: c.borrower });
  if (!eq(c.key, proposal.key)) failures.push({ code: 'PROPOSAL_MISMATCH', got: c.key });
  if (!eq(c.expectedValue, proposal.value)) failures.push({ code: 'VALUE_MISMATCH', got: c.expectedValue });
  if (!eq(c.expectedEta, proposal.eta)) failures.push({ code: 'ETA_MISMATCH', got: c.expectedEta });
  if (proposal.debt !== undefined && !eq(c.expectedDebt, proposal.debt)) failures.push({ code: 'DEBT_EXPECTATION_MISMATCH', got: c.expectedDebt });
  if (record.log?.borrower && !eq(record.log.borrower, borrower)) failures.push({ code: 'REPAID_BORROWER_MISMATCH' });
  if (record.amount && record.log?.amount && !eq(record.amount, record.log.amount)) failures.push({ code: 'AMOUNT_LOG_MISMATCH' });
  if (record.amount && String(record.value ?? '') !== (BigInt(record.amount) * TINYBAR).toString()) {
    failures.push({ code: 'VALUE_UNIT_MISMATCH', value: record.value, amount: record.amount });
  }
  const at = consensusTime(record.timestamp);
  if (at === null) failures.push({ code: 'REPAY_TIMESTAMP_MALFORMED', got: record.timestamp });
  return { ok: failures.length === 0, failures, at };
}

/** The outcome must sit on the same topic, link to the intent, and come after. */
export function verifyOutcomeRecord({ outcome, intentRecord, repayAt, records, topicId, payer }) {
  const failures = [];
  const match = records.find((r) => {
    try { const p = JSON.parse(r.contents); return p.kind === 'OUTCOME' && p.digest === outcome.digest; } catch { return false; }
  });
  if (!match) return { ok: false, failures: [{ code: 'OUTCOME_NOT_FOUND_ON_TOPIC' }] };
  if (!eq(match.topicId, topicId)) failures.push({ code: 'OUTCOME_WRONG_TOPIC', got: match.topicId });
  if (payer && !eq(match.payerAccountId, payer)) failures.push({ code: 'OUTCOME_WRONG_PAYER', got: match.payerAccountId });

  const parsed = JSON.parse(match.contents);
  const recomputed = digest(Object.fromEntries(Object.entries(parsed).filter(([k]) => k !== 'digest')));
  if (parsed.digest !== recomputed) failures.push({ code: 'OUTCOME_BYTES_ALTERED' });
  if (parsed.intentDigest !== intentRecord.parsed.digest) failures.push({ code: 'OUTCOME_LINKS_OTHER_INTENT' });
  if (parsed.txHash !== outcome.txHash) failures.push({ code: 'OUTCOME_OTHER_TX' });

  const at = consensusTime(match.consensusTimestamp);
  if (at === null) failures.push({ code: 'OUTCOME_TIMESTAMP_MALFORMED', got: match.consensusTimestamp });
  if (at !== null && repayAt !== null && !(repayAt < at)) failures.push({ code: 'OUTCOME_BEFORE_PAYMENT' });
  return { ok: failures.length === 0, failures, record: match, at };
}

/** Activation is fetched only once it exists; missing is pending, not failure. */
export function checkActivation({ record, repayAt, contractEvm }) {
  if (!record) return { ok: false, pending: true, failures: [{ code: 'ACTIVATION_NOT_YET' }] };
  const failures = [];
  for (const [label, value] of Object.entries({ result: record.result, to: record.to, timestamp: record.timestamp })) {
    if (value === undefined || value === null || value === '') failures.push({ code: 'ACTIVATION_FIELD_MISSING', field: label });
  }
  if (record.result !== 'SUCCESS') failures.push({ code: 'ACTIVATION_NOT_SUCCESS' });
  if (!eq(record.to, contractEvm)) failures.push({ code: 'ACTIVATION_WRONG_TARGET', got: record.to });
  const at = consensusTime(record.timestamp);
  if (at === null) failures.push({ code: 'ACTIVATION_TIMESTAMP_MALFORMED' });
  else if (repayAt !== null && !(repayAt < at)) failures.push({ code: 'ACTIVATION_BEFORE_PAYMENT' });
  return { ok: failures.length === 0, pending: false, failures, at };
}

/** The full order, strict, with every step present. */
export function verifyFullOrder({ proposalAt, intentAt, repayAt, outcomeAt, activationAt }) {
  const stamps = { proposalAt, intentAt, repayAt, outcomeAt, activationAt };
  const parsed = Object.entries(stamps).map(([k, v]) => [k, consensusTime(v)]);
  const missing = parsed.filter(([, v]) => v === null).map(([k]) => k);
  if (missing.length) return { ok: false, failures: [{ code: 'TIMESTAMP_MISSING', missing }] };
  const order = ['proposalAt', 'intentAt', 'repayAt', 'outcomeAt', 'activationAt'];
  for (let i = 1; i < order.length; i += 1) {
    const prev = parsed.find(([k]) => k === order[i - 1])[1];
    const cur = parsed.find(([k]) => k === order[i])[1];
    if (!(prev < cur)) return { ok: false, failures: [{ code: 'ORDER_VIOLATION', at: order[i] }] };
  }
  return { ok: true, failures: [] };
}
