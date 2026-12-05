// Independent proof. Nothing here trusts the caller: records are read from the
// mirror node and compared against the intent bytes and the market's own events.
//
// Every check is fail-closed. A field that is absent is refused, never defaulted;
// a record that lacks its own hash, function name, emitter or event cannot be
// proven, and no amount of adjacent evidence makes up for it.

import { digest } from './receipt.mjs';
import { consensusTime } from './hcs-adapter.mjs';

const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const present = (v) => v !== undefined && v !== null && v !== '';

/** Find the intent message on the trusted topic, by bytes and digest. */
export function findIntentRecord(intent, records, { topicId, payer }) {
  const failures = [];
  if (!present(topicId)) return { ok: false, failures: [{ code: 'TOPIC_MISSING' }] };
  if (!present(payer)) return { ok: false, failures: [{ code: 'PAYER_MISSING' }] };
  const body = JSON.parse(JSON.stringify(intent));
  const candidates = records.filter((r) => {
    try { return JSON.parse(r.contents).kind === 'INTENT'; } catch { return false; }
  });
  const match = candidates.find((r) => {
    try { return JSON.parse(r.contents).digest === intent.digest; } catch { return false; }
  });
  if (!match) return { ok: false, failures: [{ code: 'INTENT_NOT_FOUND_ON_TOPIC' }] };
  if (!present(match.topicId)) failures.push({ code: 'WRONG_TOPIC', got: match.topicId });
  else if (!eq(match.topicId, topicId)) failures.push({ code: 'WRONG_TOPIC', got: match.topicId });
  if (!present(match.payerAccountId)) failures.push({ code: 'INTENT_PAYER_MISSING' });
  else if (!eq(match.payerAccountId, payer)) failures.push({ code: 'WRONG_PAYER', got: match.payerAccountId });
  const parsed = JSON.parse(match.contents);
  const observed = parsed.digest;
  const recomputed = digest(Object.fromEntries(Object.entries(parsed).filter(([k]) => k !== 'digest')));
  if (observed !== recomputed) failures.push({ code: 'INTENT_BYTES_ALTERED' });
  const at = consensusTime(match.consensusTimestamp);
  if (at === null) failures.push({ code: 'INTENT_TIMESTAMP_MALFORMED', got: match.consensusTimestamp });
  return { ok: failures.length === 0, failures, record: match, at, parsed, body };
}

/**
 * The repayment record from the market, checked on its own terms against the
 * expectations the anchored intent fixed.
 *
 * @param expected { hash, contractId, contractEvm, borrower, key, value, eta, debt, amount, cap }
 */
export function verifyRepayment({ record, expected }) {
  const failures = [];
  const fail = (code, extra = {}) => failures.push({ code, ...extra });

  if (!record) return { ok: false, failures: [{ code: 'REPAY_RECORD_MISSING' }], at: null };

  const requiredExpectations = ['hash', 'contractId', 'contractEvm', 'borrower', 'key', 'value', 'eta', 'debt', 'amount', 'cap'];
  for (const field of requiredExpectations) {
    if (!present(expected?.[field])) fail('EXPECTED_FIELD_MISSING', { field });
  }

  for (const [field, value] of Object.entries({
    hash: record.hash, functionName: record.functionName, result: record.result,
    to: record.to, contract_id: record.contract_id, timestamp: record.timestamp, amount: record.amount,
    'calldata.borrower': record.calldata?.borrower, 'calldata.key': record.calldata?.key,
    'calldata.expectedDebt': record.calldata?.expectedDebt, 'calldata.expectedValue': record.calldata?.expectedValue,
    'calldata.expectedEta': record.calldata?.expectedEta,
    'log.contract_id': record.log?.contract_id, 'log.borrower': record.log?.borrower, 'log.amount': record.log?.amount,
  })) {
    if (!present(value)) fail('REPAY_FIELD_MISSING', { field });
  }

  if (present(record.functionName) && record.functionName !== 'repay') fail('WRONG_FUNCTION', { got: record.functionName });
  if (present(record.hash) && present(expected?.hash) && !eq(record.hash, expected.hash)) fail('RECORD_HASH_MISMATCH', { got: record.hash });
  if (present(record.result) && record.result !== 'SUCCESS') fail('REPAY_NOT_SUCCESS', { got: record.result });
  if (present(record.to) && present(expected?.contractEvm) && !eq(record.to, expected.contractEvm)) fail('WRONG_MARKET_TARGET', { got: record.to });
  if (present(record.contract_id) && present(expected?.contractId) && !eq(record.contract_id, expected.contractId)) fail('WRONG_MARKET_CONTRACT', { got: record.contract_id });

  const c = record.calldata ?? {};
  if (present(c.borrower) && present(expected?.borrower) && !eq(c.borrower, expected.borrower)) fail('BORROWER_MISMATCH', { got: c.borrower });
  if (present(c.key) && present(expected?.key) && !eq(c.key, expected.key)) fail('PROPOSAL_MISMATCH', { got: c.key });
  if (present(c.expectedValue) && present(expected?.value) && !eq(c.expectedValue, expected.value)) fail('VALUE_MISMATCH', { got: c.expectedValue });
  if (present(c.expectedEta) && present(expected?.eta) && !eq(c.expectedEta, expected.eta)) fail('ETA_MISMATCH', { got: c.expectedEta });
  if (present(c.expectedDebt) && present(expected?.debt) && !eq(c.expectedDebt, expected.debt)) fail('DEBT_EXPECTATION_MISMATCH', { got: c.expectedDebt });

  // The amount is bound to the intent and to the event, not to itself.
  let amount = null;
  if (present(record.amount)) {
    try { amount = BigInt(record.amount); } catch { fail('RECORD_AMOUNT_MALFORMED', { got: record.amount }); }
    if (amount !== null && amount <= 0n) fail('RECORD_AMOUNT_NOT_POSITIVE', { got: amount.toString() });
    if (amount !== null && present(expected?.amount) && amount !== BigInt(expected.amount)) {
      fail('AMOUNT_DIFFERS_FROM_INTENT', { record: amount.toString(), intent: String(expected.amount) });
    }
    if (amount !== null && present(expected?.cap) && amount > BigInt(expected.cap)) {
      fail('AMOUNT_EXCEEDS_CAP', { amount: amount.toString(), cap: String(expected.cap) });
    }
  }
  if (present(record.log?.amount) && present(record.amount) && !eq(record.log.amount, record.amount)) {
    fail('AMOUNT_LOG_MISMATCH', { log: record.log.amount, record: record.amount });
  }
  if (present(record.log?.contract_id) && present(expected?.contractId) && !eq(record.log.contract_id, expected.contractId)) {
    fail('REPAID_EMITTER_MISMATCH', { got: record.log.contract_id });
  }
  if (present(record.log?.borrower) && present(expected?.borrower) && !eq(record.log.borrower, expected.borrower)) fail('REPAID_BORROWER_MISMATCH');

  // Debt arithmetic across three independent records fields.
  if (present(record.debtBefore) && present(record.amount) && present(record.debtAfter)) {
    try {
      const derived = BigInt(record.debtBefore) - BigInt(record.amount);
      if (BigInt(record.debtAfter) !== derived) fail('DEBT_ARITHMETIC_MISMATCH', { derived: derived.toString(), record: record.debtAfter });
    } catch { fail('DEBT_ARITHMETIC_MALFORMED'); }
  } else if (present(record.amount) && present(record.debtAfter) && present(expected?.debt)) {
    // The record may carry only its post-state; derive it from the bound debt.
    try {
      const derived = BigInt(expected.debt) - BigInt(record.amount);
      if (BigInt(record.debtAfter) !== derived) fail('DEBT_ARITHMETIC_MISMATCH', { derived: derived.toString(), record: record.debtAfter });
    } catch { fail('DEBT_ARITHMETIC_MALFORMED'); }
  }

  const at = consensusTime(record.timestamp);
  if (at === null) fail('REPAY_TIMESTAMP_MALFORMED', { got: record.timestamp });
  return { ok: failures.length === 0, failures, at };
}

/** The outcome must sit on the same topic, link to the intent, and come after. */
export function verifyOutcomeRecord({ outcome, intentRecord, repayAt, records, topicId, payer }) {
  const failures = [];
  if (!present(topicId)) return { ok: false, failures: [{ code: 'TOPIC_MISSING' }] };
  if (!present(payer)) return { ok: false, failures: [{ code: 'PAYER_MISSING' }] };
  const match = records.find((r) => {
    try { const p = JSON.parse(r.contents); return p.kind === 'OUTCOME' && p.digest === outcome.digest; } catch { return false; }
  });
  if (!match) return { ok: false, failures: [{ code: 'OUTCOME_NOT_FOUND_ON_TOPIC' }] };
  if (!present(match.topicId) || !eq(match.topicId, topicId)) failures.push({ code: 'OUTCOME_WRONG_TOPIC', got: match.topicId });
  if (!present(match.payerAccountId) || !eq(match.payerAccountId, payer)) failures.push({ code: 'OUTCOME_WRONG_PAYER', got: match.payerAccountId });

  const parsed = JSON.parse(match.contents);
  const recomputed = digest(Object.fromEntries(Object.entries(parsed).filter(([k]) => k !== 'digest')));
  if (parsed.digest !== recomputed) failures.push({ code: 'OUTCOME_BYTES_ALTERED' });
  if (!present(parsed.intentDigest) || parsed.intentDigest !== intentRecord.parsed.digest) failures.push({ code: 'OUTCOME_LINKS_OTHER_INTENT' });
  if (!present(parsed.txHash) || parsed.txHash !== outcome.txHash) failures.push({ code: 'OUTCOME_OTHER_TX' });
  if (!present(parsed.amount) || String(parsed.amount) !== String(intentRecord.parsed.amount)) failures.push({ code: 'OUTCOME_AMOUNT_DIFFERS_FROM_INTENT' });
  if (!present(parsed.repaidAmount) || String(parsed.repaidAmount) !== String(intentRecord.parsed.amount)) failures.push({ code: 'OUTCOME_REPAID_DIFFERS_FROM_INTENT' });

  // The post-state the outcome claims must follow from the anchored debt and amount.
  if (!present(parsed.debtAfter)) failures.push({ code: 'OUTCOME_DEBT_MISSING' });
  else if (present(intentRecord.parsed.debt) && /^\d+$/.test(String(intentRecord.parsed.debt)) && present(intentRecord.parsed.amount)) {
    try {
      const derived = BigInt(intentRecord.parsed.debt) - BigInt(intentRecord.parsed.amount);
      if (BigInt(parsed.debtAfter) !== derived) failures.push({ code: 'OUTCOME_DEBT_ARITHMETIC_MISMATCH', derived: derived.toString(), got: parsed.debtAfter });
    } catch { failures.push({ code: 'OUTCOME_DEBT_ARITHMETIC_MALFORMED' }); }
  }

  const at = consensusTime(match.consensusTimestamp);
  if (at === null) failures.push({ code: 'OUTCOME_TIMESTAMP_MALFORMED', got: match.consensusTimestamp });
  if (at !== null && repayAt !== null && !(repayAt < at)) failures.push({ code: 'OUTCOME_BEFORE_PAYMENT' });
  return { ok: failures.length === 0, failures, record: match, at };
}

/**
 * Activation is fetched only once it exists; missing is pending, not failure.
 * When present it must bind to the same rule as the intent, from its own record.
 */
export function checkActivation({ record, repayAt, contractEvm, contractId, key, value }) {
  if (!record) return { ok: false, pending: true, failures: [{ code: 'ACTIVATION_NOT_YET' }] };
  const failures = [];
  const fail = (code, extra = {}) => failures.push({ code, ...extra });

  if (!present(contractEvm)) fail('ACTIVATION_EXPECTED_MARKET_MISSING');
  if (!present(contractId)) fail('ACTIVATION_EXPECTED_CONTRACT_MISSING');
  if (!present(key)) fail('ACTIVATION_EXPECTED_KEY_MISSING');
  if (!present(value)) fail('ACTIVATION_EXPECTED_VALUE_MISSING');

  for (const [field, fieldValue] of Object.entries({
    hash: record.hash, functionName: record.functionName, result: record.result,
    to: record.to, contract_id: record.contract_id, timestamp: record.timestamp,
    'calldata.key': record.calldata?.key,
    'log.contract_id': record.log?.contract_id, 'log.key': record.log?.key, 'log.value': record.log?.value,
  })) {
    if (!present(fieldValue)) fail('ACTIVATION_FIELD_MISSING', { field });
  }

  if (present(record.functionName) && record.functionName !== 'activate') fail('ACTIVATION_WRONG_FUNCTION', { got: record.functionName });
  if (present(record.result) && record.result !== 'SUCCESS') fail('ACTIVATION_NOT_SUCCESS', { got: record.result });
  if (present(record.to) && present(contractEvm) && !eq(record.to, contractEvm)) fail('ACTIVATION_WRONG_TARGET', { got: record.to });
  if (present(record.contract_id) && present(contractId) && !eq(record.contract_id, contractId)) fail('WRONG_MARKET_CONTRACT', { got: record.contract_id });
  if (present(record.calldata?.key) && present(key) && !eq(record.calldata.key, key)) fail('ACTIVATION_KEY_MISMATCH', { got: record.calldata.key });
  if (present(record.log?.contract_id) && present(contractId) && !eq(record.log.contract_id, contractId)) fail('ACTIVATION_LOG_EMITTER_MISMATCH', { got: record.log.contract_id });
  if (present(record.log?.key) && present(key) && !eq(record.log.key, key)) fail('ACTIVATION_LOG_KEY_MISMATCH', { got: record.log.key });
  if (present(record.log?.value) && present(value) && !eq(record.log.value, value)) fail('ACTIVATION_VALUE_MISMATCH', { got: record.log.value });

  const at = consensusTime(record.timestamp);
  if (at === null) fail('ACTIVATION_TIMESTAMP_MALFORMED');
  else if (repayAt !== null && !(repayAt < at)) fail('ACTIVATION_BEFORE_PAYMENT');
  return { ok: failures.length === 0, pending: false, failures, at };
}

/** The full order, strict, with every step present. */
export function verifyFullOrder({ proposalAt, intentAt, repayAt, outcomeAt, activationAt }) {
  const stamps = { proposalAt, intentAt, repayAt, outcomeAt, activationAt };
  const parsed = Object.entries(stamps).map(([k, v]) => [k, consensusTime(v)]);
  const missing = parsed.filter(([, v]) => v === null).map(([k]) => k);
  if (missing.length) return { ok: false, failures: [{ code: 'TIMESTAMP_MISSING', missing }] };
  const at = Object.fromEntries(parsed);
  // Required order: queue < intent < repayment, then repayment < outcome and
  // repayment < activation. Outcome and activation are independent of each other:
  // an activation may land before the outcome is anchored.
  const required = [['proposalAt', 'intentAt'], ['intentAt', 'repayAt'], ['repayAt', 'outcomeAt'], ['repayAt', 'activationAt']];
  for (const [a, b] of required) {
    if (!(at[a] < at[b])) return { ok: false, failures: [{ code: 'ORDER_VIOLATION', pair: [a, b] }] };
  }
  return { ok: true, failures: [] };
}
