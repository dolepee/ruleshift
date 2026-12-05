// Strict decoding of Hedera mirror contract results.
//
// A record is accepted only when the mirror supplies every field the claim
// depends on. Nothing here derives a field from another field and then checks it
// against itself: `amount` comes from the mirror, the calldata and the `Repaid`
// event come from the mirror, and the arithmetic is checked across them.

import { consensusTime, retryRead } from './hcs-adapter.mjs';

const MIRROR = process.env.MIRROR_URL ?? 'https://testnet.mirrornode.hedera.com';
const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const present = (v) => v !== undefined && v !== null && v !== '';

/** Read one contract result. A 404 is "not indexed yet", not "rejected". */
export async function readContractResult(hash, { attempts = 6, delayMs = 1500 } = {}) {
  let last = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const res = await fetch(`${MIRROR}/api/v1/contracts/results/${hash}`);
      if (res.status === 404) {
        last = 'not indexed yet';
      } else if (!res.ok) {
        last = `mirror ${res.status}`;
      } else {
        const raw = await res.json();
        // Any terminal result is final, success or revert. Retrying a revert
        // would just waste time; the hash is what matters.
        if (present(raw?.result)) return { ok: true, raw, attempts: attempt };
        last = 'result without status';
      }
    } catch (error) {
      last = String(error?.message ?? error);
    }
    if (attempt < attempts) await new Promise((r) => setTimeout(r, delayMs * attempt));
  }
  return { ok: false, raw: null, error: last };
}

function logEmitter(log) {
  return log?.contract_id ?? null;
}

function decodeLog(iface, log) {
  try {
    const data = String(log?.data ?? '0x');
    return iface.parseLog({ topics: log.topics ?? [], data: data.startsWith('0x') ? data : `0x${data}` });
  } catch {
    return null;
  }
}

/**
 * Decode a repayment transaction from its own mirror record.
 * @param raw      mirror contract result
 * @param iface    ethers Interface for RuleShiftMarket
 * @param expected { hash, contractId, contractEvm }
 */
export function decodeRepayment(raw, iface, expected) {
  const failures = [];
  const fail = (code, extra = {}) => failures.push({ code, ...extra });
  const done = (record) => ({ ok: failures.length === 0, failures, record });

  if (!raw) return { ok: false, failures: [{ code: 'REPAY_RECORD_MISSING' }], record: null };
  if (!present(expected?.hash)) fail('EXPECTED_HASH_MISSING');
  if (!present(expected?.contractId)) fail('EXPECTED_CONTRACT_MISSING');
  if (!present(expected?.contractEvm)) fail('EXPECTED_MARKET_MISSING');

  if (!present(raw.hash)) fail('RECORD_HASH_MISSING');
  else if (present(expected?.hash) && !eq(raw.hash, expected.hash)) fail('RECORD_HASH_MISMATCH', { got: raw.hash });

  if (!present(raw.result)) fail('RECORD_RESULT_MISSING');
  else if (raw.result !== 'SUCCESS') fail('REPAY_NOT_SUCCESS', { got: raw.result });

  if (!present(raw.to)) fail('RECORD_TARGET_MISSING');
  else if (present(expected?.contractEvm) && !eq(raw.to, expected.contractEvm)) fail('WRONG_MARKET_TARGET', { got: raw.to });

  if (!present(raw.contract_id)) fail('RECORD_EMITTER_MISSING');
  else if (present(expected?.contractId) && !eq(raw.contract_id, expected.contractId)) fail('WRONG_MARKET_CONTRACT', { got: raw.contract_id });

  const at = consensusTime(raw.timestamp);
  if (at === null) fail('REPAY_TIMESTAMP_MALFORMED', { got: raw.timestamp });

  if (!present(raw.amount)) fail('RECORD_AMOUNT_MISSING');
  let amount = null;
  if (present(raw.amount)) {
    try {
      amount = BigInt(raw.amount);
      if (amount <= 0n) fail('RECORD_AMOUNT_NOT_POSITIVE', { got: String(amount) });
    } catch {
      fail('RECORD_AMOUNT_MALFORMED', { got: raw.amount });
    }
  }

  // The function that actually ran must be repay, decoded from its own bytes.
  let decoded = null;
  if (!present(raw.function_parameters)) fail('RECORD_CALLDATA_MISSING');
  else {
    const fp = String(raw.function_parameters).startsWith('0x') ? raw.function_parameters : `0x${raw.function_parameters}`;
    try { decoded = iface.parseTransaction({ data: fp }); } catch { decoded = null; }
    if (!decoded) fail('RECORD_CALLDATA_UNDECODABLE');
    else if (decoded.name !== 'repay') fail('WRONG_FUNCTION', { got: decoded.name });
  }

  let calldata = null;
  if (decoded && decoded.name === 'repay') {
    try {
      calldata = {
        borrower: decoded.args?.[0],
        key: decoded.args?.[1],
        expectedDebt: decoded.args?.[2] !== undefined ? String(decoded.args[2]) : undefined,
        expectedValue: decoded.args?.[3] !== undefined ? String(decoded.args[3]) : undefined,
        expectedEta: decoded.args?.[4] !== undefined ? String(decoded.args[4]) : undefined,
      };
    } catch {
      fail('RECORD_CALLDATA_ARGUMENTS_MISSING');
    }
  }
  if (calldata) {
    for (const [field, value] of Object.entries(calldata)) {
      if (!present(value)) fail('RECORD_CALLDATA_VALUE_MISSING', { field });
    }
  }

  // The Repaid event must exist exactly once, from this market, with its fields.
  const repaid = (raw.logs ?? []).map((log) => ({ log, event: decodeLog(iface, log) }))
    .filter((e) => e.event?.name === 'Repaid');
  if (repaid.length !== 1) fail('REPAID_LOG_COUNT', { got: repaid.length });
  const event = repaid[0] ?? null;
  if (event) {
    if (!present(logEmitter(event.log))) fail('REPAID_EMITTER_MISSING');
    else if (present(expected?.contractId) && !eq(logEmitter(event.log), expected.contractId)) {
      fail('WRONG_REPAID_EMITTER', { got: logEmitter(event.log) });
    }
    const borrowerArg = event.event.args?.borrower;
    const amountArg = event.event.args?.amount;
    if (!present(borrowerArg)) fail('REPAID_BORROWER_MISSING');
    if (!present(amountArg)) fail('REPAID_AMOUNT_MISSING');
    else if (amount !== null && String(amountArg) !== amount.toString()) fail('AMOUNT_LOG_MISMATCH', { log: String(amountArg), record: amount.toString() });
  }

  // Debt arithmetic follows from the calldata the record itself carries.
  let debtAfter = null;
  if (calldata?.expectedDebt && amount !== null) {
    try {
      const before = BigInt(calldata.expectedDebt);
      debtAfter = before >= amount ? (before - amount).toString() : null;
      if (debtAfter === null) fail('DEBT_ARITHMETIC_UNDERFLOW', { debt: calldata.expectedDebt, amount: amount.toString() });
    } catch {
      fail('DEBT_ARITHMETIC_MALFORMED', { debt: calldata.expectedDebt });
    }
  }

  return done({
    hash: raw.hash,
    functionName: decoded?.name ?? null,
    result: raw.result,
    to: raw.to,
    contract_id: raw.contract_id,
    timestamp: raw.timestamp,
    amount: amount !== null ? amount.toString() : raw.amount,
    calldata,
    log: event ? {
      contract_id: logEmitter(event.log),
      borrower: event.event.args?.borrower,
      amount: event.event.args?.amount !== undefined ? String(event.event.args.amount) : undefined,
    } : null,
    debtBefore: calldata?.expectedDebt ?? null,
    debtAfter,
  });
}

/**
 * Decode the transaction that queued the rule, from its own mirror record.
 *
 * The queue is an authority only as a real successful `propose` call on the
 * exact market, carrying a `Proposed` event for the same key, value and ETA.
 * Its consensus timestamp is the trusted time the intent binds; a caller-supplied
 * `--proposal-at` is not.
 */
export function decodeProposal(raw, iface, expected) {
  const failures = [];
  const fail = (code, extra = {}) => failures.push({ code, ...extra });
  const sameUint = (a, b) => {
    try { return BigInt(a) === BigInt(b); } catch { return false; }
  };

  if (!raw) return { ok: false, failures: [{ code: 'PROPOSAL_RECORD_MISSING' }], record: null };
  if (!present(expected?.hash)) fail('EXPECTED_HASH_MISSING');
  if (!present(expected?.contractId)) fail('EXPECTED_CONTRACT_MISSING');
  if (!present(expected?.contractEvm)) fail('EXPECTED_MARKET_MISSING');

  if (!present(raw.hash)) fail('RECORD_HASH_MISSING');
  else if (present(expected?.hash) && !eq(raw.hash, expected.hash)) fail('RECORD_HASH_MISMATCH', { got: raw.hash });

  if (!present(raw.result)) fail('RECORD_RESULT_MISSING');
  else if (raw.result !== 'SUCCESS') fail('PROPOSAL_NOT_SUCCESS', { got: raw.result });

  if (!present(raw.to)) fail('RECORD_TARGET_MISSING');
  else if (present(expected?.contractEvm) && !eq(raw.to, expected.contractEvm)) fail('WRONG_MARKET_TARGET', { got: raw.to });

  if (!present(raw.contract_id)) fail('RECORD_EMITTER_MISSING');
  else if (present(expected?.contractId) && !eq(raw.contract_id, expected.contractId)) fail('WRONG_MARKET_CONTRACT', { got: raw.contract_id });

  const at = consensusTime(raw.timestamp);
  if (at === null) fail('PROPOSAL_TIMESTAMP_MALFORMED', { got: raw.timestamp });

  // The call that ran must be propose, decoded from its own bytes.
  let decoded = null;
  if (!present(raw.function_parameters)) fail('RECORD_CALLDATA_MISSING');
  else {
    const fp = String(raw.function_parameters).startsWith('0x') ? raw.function_parameters : `0x${raw.function_parameters}`;
    try { decoded = iface.parseTransaction({ data: fp }); } catch { decoded = null; }
    if (!decoded) fail('RECORD_CALLDATA_UNDECODABLE');
    else if (decoded.name !== 'propose') fail('WRONG_FUNCTION', { got: decoded.name });
  }

  let calldata = null;
  if (decoded?.name === 'propose') {
    try {
      calldata = {
        key: decoded.args?.[0] !== undefined ? String(decoded.args[0]) : undefined,
        value: decoded.args?.[1] !== undefined ? String(decoded.args[1]) : undefined,
        eta: decoded.args?.[2] !== undefined ? String(decoded.args[2]) : undefined,
      };
    } catch {
      fail('RECORD_CALLDATA_ARGUMENTS_MISSING');
    }
  }
  if (calldata) {
    for (const [field, value] of Object.entries(calldata)) {
      if (!present(value)) fail('RECORD_CALLDATA_VALUE_MISSING', { field });
    }
  }

  // Exactly one Proposed event, from this market, agreeing with the calldata.
  const proposed = (raw.logs ?? []).map((log) => ({ log, event: decodeLog(iface, log) }))
    .filter((e) => e.event?.name === 'Proposed');
  if (proposed.length !== 1) fail('PROPOSED_LOG_COUNT', { got: proposed.length });
  const event = proposed[0] ?? null;
  if (event) {
    if (!present(logEmitter(event.log))) fail('PROPOSED_EMITTER_MISSING');
    else if (present(expected?.contractId) && !eq(logEmitter(event.log), expected.contractId)) {
      fail('WRONG_PROPOSED_EMITTER', { got: logEmitter(event.log) });
    }
    // Positional: `args.at` would resolve to the Result array method, not the field.
    const args = event.event.args ?? [];
    const [eventKey, eventValue, eventEta] = [args[0], args[1], args[2]];
    if (!present(eventKey)) fail('PROPOSED_KEY_MISSING');
    if (!present(eventValue)) fail('PROPOSED_VALUE_MISSING');
    if (!present(eventEta)) fail('PROPOSED_ETA_MISSING');
    if (calldata) {
      if (present(eventKey) && present(calldata.key) && !eq(eventKey, calldata.key)) fail('PROPOSED_KEY_DIFFERS_FROM_CALL', { event: String(eventKey), call: calldata.key });
      if (present(eventValue) && present(calldata.value) && !sameUint(eventValue, calldata.value)) fail('PROPOSED_VALUE_DIFFERS_FROM_CALL', { event: String(eventValue), call: calldata.value });
      if (present(eventEta) && present(calldata.eta) && !sameUint(eventEta, calldata.eta)) fail('PROPOSED_ETA_DIFFERS_FROM_CALL', { event: String(eventEta), call: calldata.eta });
    }
  }

  const eventArgs = event?.event?.args ?? [];
  const [eventKey, eventValue, eventEta] = [eventArgs[0], eventArgs[1], eventArgs[2]];
  if (present(expected?.key) && present(eventKey) && !eq(eventKey, expected.key)) fail('PROPOSAL_KEY_MISMATCH', { got: String(eventKey) });
  if (present(expected?.value) && present(eventValue) && !sameUint(eventValue, expected.value)) fail('PROPOSAL_VALUE_MISMATCH', { got: String(eventValue) });
  if (present(expected?.eta) && present(eventEta) && !sameUint(eventEta, expected.eta)) fail('PROPOSAL_ETA_MISMATCH', { got: String(eventEta) });

  return {
    ok: failures.length === 0,
    failures,
    at,
    record: {
      hash: raw.hash,
      functionName: decoded?.name ?? null,
      result: raw.result,
      to: raw.to,
      contract_id: raw.contract_id,
      timestamp: raw.timestamp,
      calldata,
      log: event ? {
        contract_id: logEmitter(event.log),
        key: present(eventArgs[0]) ? String(eventArgs[0]) : undefined,
        value: present(eventArgs[1]) ? String(eventArgs[1]) : undefined,
        eta: present(eventArgs[2]) ? String(eventArgs[2]) : undefined,
      } : null,
    },
  };
}

/** Decode an activation transaction from its own mirror record. */
export function decodeActivation(raw, iface, expected) {
  const failures = [];
  const fail = (code, extra = {}) => failures.push({ code, ...extra });
  if (!raw) return { ok: false, failures: [{ code: 'ACTIVATION_RECORD_MISSING' }], record: null };

  if (!present(raw.hash)) fail('RECORD_HASH_MISSING');
  if (!present(raw.result)) fail('RECORD_RESULT_MISSING');
  else if (raw.result !== 'SUCCESS') fail('ACTIVATION_NOT_SUCCESS', { got: raw.result });
  if (!present(raw.to)) fail('RECORD_TARGET_MISSING');
  // The list endpoint may return the long-zero form of the same account.
  else if (present(expected?.contractEvm) && !eq(shortAddress(raw.to), shortAddress(expected.contractEvm))) fail('ACTIVATION_WRONG_TARGET', { got: raw.to });
  if (!present(raw.contract_id)) fail('RECORD_EMITTER_MISSING');
  else if (present(expected?.contractId) && !eq(raw.contract_id, expected.contractId)) fail('WRONG_MARKET_CONTRACT', { got: raw.contract_id });
  const at = consensusTime(raw.timestamp);
  if (at === null) fail('ACTIVATION_TIMESTAMP_MALFORMED', { got: raw.timestamp });

  let decoded = null;
  if (!present(raw.function_parameters)) fail('RECORD_CALLDATA_MISSING');
  else {
    const fp = String(raw.function_parameters).startsWith('0x') ? raw.function_parameters : `0x${raw.function_parameters}`;
    try { decoded = iface.parseTransaction({ data: fp }); } catch { decoded = null; }
    if (!decoded) fail('RECORD_CALLDATA_UNDECODABLE');
    else if (decoded.name !== 'activate') fail('WRONG_FUNCTION', { got: decoded.name });
  }
  let key;
  if (decoded?.name === 'activate') {
    try { key = decoded.args?.[0] !== undefined ? String(decoded.args[0]) : undefined; } catch { key = undefined; }
  }
  if (!present(key)) fail('ACTIVATION_CALLDATA_KEY_MISSING');

  const events = (raw.logs ?? []).map((log) => ({ log, event: decodeLog(iface, log) }));
  const activated = events.find((e) => e.event?.name === 'Activated');
  if (!activated) fail('ACTIVATED_LOG_MISSING');
  else {
    if (!present(logEmitter(activated.log))) fail('ACTIVATED_EMITTER_MISSING');
    else if (present(expected?.contractId) && !eq(logEmitter(activated.log), expected.contractId)) {
      fail('WRONG_ACTIVATED_EMITTER', { got: logEmitter(activated.log) });
    }
    if (!present(activated.event.args?.key)) fail('ACTIVATED_KEY_MISSING');
    if (!present(activated.event.args?.value)) fail('ACTIVATED_VALUE_MISSING');
  }

  return {
    ok: failures.length === 0,
    failures,
    record: {
      hash: raw.hash,
      functionName: decoded?.name ?? null,
      result: raw.result,
      to: raw.to,
      contract_id: raw.contract_id,
      timestamp: raw.timestamp,
      calldata: { key },
      log: activated ? {
        contract_id: logEmitter(activated.log),
        key: activated.event.args?.key !== undefined ? String(activated.event.args.key) : undefined,
        value: activated.event.args?.value !== undefined ? String(activated.event.args.value) : undefined,
      } : null,
    },
  };
}

/**
 * Find the activation result for a market and proposal key after a given
 * consensus time. Read-only, bounded, and never invents a record.
 *
 * `after` is mandatory and `value` must match, because the market is reused:
 * an activation from an older proposal with the same key is not this run's.
 */
const shortAddress = (v) => {
  const s = String(v ?? '').toLowerCase();
  return /^0x[0-9a-f]+$/.test(s) ? `0x${s.slice(-40)}` : s;
};

export async function findActivationResult({ contractId, contractEvm, iface, key, value, after, limit = 100, attempts = 6 }) {
  if (!present(after)) throw new Error('findActivationResult requires the repayment timestamp to reject stale candidates');
  if (!present(value)) throw new Error('findActivationResult requires the expected activated value');
  const afterAt = consensusTime(after);
  if (afterAt === null) throw new Error(`unparseable repayment timestamp ${after}`);

  const url = `${MIRROR}/api/v1/contracts/${contractId}/results?limit=${limit}&order=desc`;
  const page = await retryRead(async () => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`mirror ${res.status} for ${contractId}`);
    return res.json();
  }, { attempts, isFinal: (body) => Array.isArray(body?.results) && body.results.length > 0 });
  if (!page.ok) return { ok: false, raw: null, error: page.error };
  for (const listed of page.value.results ?? []) {
    // List summaries may omit result/logs; the full record is authoritative.
    let raw = listed;
    if (!present(listed?.result) || !Array.isArray(listed?.logs)) {
      const full = await retryRead(async () => {
        const res = await fetch(`${MIRROR}/api/v1/contracts/results/${listed.hash}`);
        if (!res.ok) throw new Error(`mirror ${res.status} for ${listed.hash}`);
        return res.json();
      }, { attempts, isFinal: (body) => present(body?.hash) });
      if (!full.ok) continue;
      raw = full.value;
    }
    const decoded = decodeActivation(raw, iface, { contractId, contractEvm });
    if (!decoded.ok || !decoded.record) continue;
    if (!eq(decoded.record.calldata.key, key)) continue;
    const at = consensusTime(raw.timestamp);
    if (at === null || !(at > afterAt)) continue;   // stale before this repayment
    if (!present(decoded.record.log?.value) || String(decoded.record.log.value) !== String(value)) continue;
    return { ok: true, raw, record: decoded.record };
  }
  return { ok: false, raw: null, error: 'no activation result for this key, value and time' };
}
