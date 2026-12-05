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
const numeric = (v) => present(v) && /^\d+$/.test(String(v));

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
 * The anchored intent, checked as the only authority for the run's expectations.
 *
 * Every value used later is read from these bytes. A missing or non-numeric debt,
 * amount or cap is a refusal, never a default; a proposal without the queue
 * transaction hash and its consensus time has no queue binding and cannot prove
 * that the rule it names was ever queued.
 */
export function verifyAnchoredIntent({ parsed, expected = {} }) {
  const failures = [];
  const fail = (code, extra = {}) => failures.push({ code, ...extra });

  for (const field of ['topicId', 'submitter', 'contractId', 'contractEvm', 'borrower']) {
    if (!present(parsed?.[field])) fail('INTENT_FIELD_MISSING', { field });
  }
  if (present(expected.topicId) && present(parsed?.topicId) && !eq(parsed.topicId, expected.topicId)) fail('INTENT_TOPIC_MISMATCH', { got: parsed.topicId });
  if (present(expected.payer) && present(parsed?.submitter) && !eq(parsed.submitter, expected.payer)) fail('INTENT_SUBMITTER_MISMATCH', { got: parsed.submitter });
  if (present(expected.contractId) && present(parsed?.contractId) && !eq(parsed.contractId, expected.contractId)) fail('INTENT_MARKET_MISMATCH', { got: parsed.contractId });
  if (present(expected.contractEvm) && present(parsed?.contractEvm) && !eq(parsed.contractEvm, expected.contractEvm)) fail('INTENT_MARKET_EVM_MISMATCH', { got: parsed.contractEvm });

  // Economic fields are decimal integers. "undefined" is not a debt.
  const values = {};
  for (const field of ['debt', 'amount', 'cap']) {
    const tag = field.toUpperCase();
    if (!present(parsed?.[field])) fail(`INTENT_${tag}_MISSING`, { got: parsed?.[field] ?? null });
    else if (!numeric(parsed[field])) fail(`INTENT_${tag}_INVALID`, { got: String(parsed[field]) });
    else if (BigInt(parsed[field]) <= 0n) fail(`INTENT_${tag}_NOT_POSITIVE`, { got: String(parsed[field]) });
    else values[field] = BigInt(parsed[field]);
  }
  if (values.amount !== undefined && values.cap !== undefined && values.amount > values.cap) {
    fail('INTENT_AMOUNT_EXCEEDS_CAP', { amount: values.amount.toString(), cap: values.cap.toString() });
  }
  if (values.amount !== undefined && values.debt !== undefined && values.amount > values.debt) {
    fail('INTENT_AMOUNT_EXCEEDS_DEBT', { amount: values.amount.toString(), debt: values.debt.toString() });
  }

  const proposal = parsed?.proposal;
  for (const field of ['key', 'value', 'eta']) {
    if (!present(proposal?.[field])) fail('INTENT_PROPOSAL_FIELD_MISSING', { field: `proposal.${field}` });
  }
  if (present(expected.key) && present(proposal?.key) && !eq(proposal.key, expected.key)) fail('INTENT_PROPOSAL_KEY_MISMATCH', { got: proposal.key });
  if (present(proposal?.value) && !numeric(proposal.value)) fail('INTENT_PROPOSAL_VALUE_INVALID', { got: String(proposal.value) });
  if (present(proposal?.eta) && !numeric(proposal.eta)) fail('INTENT_PROPOSAL_ETA_INVALID', { got: String(proposal.eta) });

  // The queue transaction is mandatory. Without its hash and consensus time the
  // intent names a rule but cannot show that the rule was queued, so the order
  // check would rest on a caller-supplied timestamp.
  if (!present(proposal?.txHash)) fail('QUEUE_BINDING_MISSING', { field: 'proposal.txHash' });
  else if (!/^0x[0-9a-fA-F]{64}$/.test(String(proposal.txHash))) fail('QUEUE_BINDING_INVALID', { field: 'proposal.txHash', got: String(proposal.txHash) });
  if (!present(proposal?.at)) fail('QUEUE_BINDING_MISSING', { field: 'proposal.at' });
  else if (consensusTime(proposal.at) === null) fail('QUEUE_BINDING_INVALID', { field: 'proposal.at', got: String(proposal.at) });

  if (!present(parsed?.decision?.verdict)) fail('INTENT_DECISION_MISSING');

  return { ok: failures.length === 0, failures };
}

/** Expectations for the payment, taken only from the anchored intent. */
export function expectedFromIntent(parsed, { repayHash } = {}) {
  return {
    hash: repayHash,
    contractId: parsed?.contractId,
    contractEvm: parsed?.contractEvm,
    borrower: parsed?.borrower,
    key: parsed?.proposal?.key,
    value: parsed?.proposal?.value,
    eta: parsed?.proposal?.eta,
    debt: parsed?.debt,
    amount: parsed?.amount,
    cap: parsed?.cap,
  };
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
  // An expectation that is present but not a decimal integer is unusable: it
  // came from a broken intent or a hardcoded guess, and BigInt would throw.
  const bounded = {};
  for (const field of ['debt', 'amount', 'cap']) {
    if (!present(expected?.[field])) continue;
    if (!numeric(expected[field])) { fail(`EXPECTED_${field.toUpperCase()}_INVALID`, { got: String(expected[field]) }); continue; }
    bounded[field] = BigInt(expected[field]);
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
    if (amount !== null && bounded.amount !== undefined && amount !== bounded.amount) {
      fail('AMOUNT_DIFFERS_FROM_INTENT', { record: amount.toString(), intent: bounded.amount.toString() });
    }
    if (amount !== null && bounded.cap !== undefined && amount > bounded.cap) {
      fail('AMOUNT_EXCEEDS_CAP', { amount: amount.toString(), cap: bounded.cap.toString() });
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
  } else if (present(record.amount) && present(record.debtAfter) && bounded.debt !== undefined) {
    // The record may carry only its post-state; derive it from the bound debt.
    try {
      const derived = bounded.debt - BigInt(record.amount);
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

  // The outcome must name the same borrower the intent fixed, and the same one
  // the repayment actually credited.
  if (!present(intentRecord.parsed?.borrower)) failures.push({ code: 'INTENT_BORROWER_MISSING' });
  else {
    if (!present(parsed.borrower)) failures.push({ code: 'OUTCOME_BORROWER_MISSING' });
    else if (!eq(parsed.borrower, intentRecord.parsed.borrower)) failures.push({ code: 'OUTCOME_BORROWER_DIFFERS_FROM_INTENT', got: parsed.borrower });
    if (!present(parsed.repaidBorrower)) failures.push({ code: 'OUTCOME_REPAID_BORROWER_MISSING' });
    else if (!eq(parsed.repaidBorrower, intentRecord.parsed.borrower)) failures.push({ code: 'OUTCOME_REPAID_BORROWER_DIFFERS_FROM_INTENT', got: parsed.repaidBorrower });
  }

  // The post-state the outcome claims must follow from the anchored debt and amount.
  // A missing or non-numeric anchored debt is a failure, never a reason to skip
  // the arithmetic: the outcome would otherwise "pass" by having nothing to check.
  if (!present(parsed.debtAfter)) failures.push({ code: 'OUTCOME_DEBT_MISSING' });
  else if (!present(intentRecord.parsed?.debt)) failures.push({ code: 'INTENT_DEBT_MISSING' });
  else if (!numeric(intentRecord.parsed.debt)) failures.push({ code: 'INTENT_DEBT_INVALID', got: String(intentRecord.parsed.debt) });
  else if (!present(intentRecord.parsed?.amount) || !numeric(intentRecord.parsed.amount)) failures.push({ code: 'INTENT_AMOUNT_INVALID', got: intentRecord.parsed?.amount ?? null });
  else {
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
