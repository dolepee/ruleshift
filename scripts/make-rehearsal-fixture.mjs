// Regenerate the checked-in rehearsal fixture under fixtures/runs/rehearsal/.
//
//   node scripts/make-rehearsal-fixture.mjs
//
// The fixture is synthetic: mirror-shaped records for a run that never happened.
// It exists so the read-only resume command has a real checked-in input and a
// deterministic expected verdict, not so anyone mistakes it for testnet
// evidence. run.json says so in `synthetic`.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { ethers } from 'ethers';
import { buildIntent, buildOutcome } from '../src/hcs-intent.mjs';

const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);

const contractId = '0.0.11729190';
const contractEvm = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const borrower = '0x834E9a0935c9C097bC2702596FfbCf0c15600f41';
const topicId = '0.0.999001';
const payer = '0.0.11726386';
const key = '0x0aaa3eabdcb1dd2fa2842ba987f9e74f6074865609d82a57a242d9610daddcfc';
const value = '6800';
const eta = '1796393084';
const debt = '100000000';
const amount = '3380000';
const cap = '5000000';

const proposalAt = '1796392934.828881153';
const intentAt = '1796400000.000000001';
const repayAt = '1796400120.500000000';
const outcomeAt = '1796400180.250000000';
const activationAt = '1796400300.750000000';

const intent = buildIntent({
  network: 'hedera-testnet', topicId, submitter: payer, market: 'HBAR',
  contractId, contractEvm, borrower,
  proposal: { key, value, eta, txHash: `0x${'ab'.repeat(32)}`, at: proposalAt },
  expectedDebt: debt, amount, cap,
  decision: { verdict: 'REPAY', reason: 'QUEUED_THREAT_WITHIN_CAP', targetHfBps: 10200 },
  noticeHash: 'aa11', createdAt: '2026-12-05T07:00:00.000Z', nonce: 'rehearsal-1',
});

const repayHash = `0x${'c1'.repeat(32)}`;
const repayCall = iface.encodeFunctionData('repay', [borrower, key, debt, value, eta]);
const repaidLog = iface.encodeEventLog(iface.getEvent('Repaid'), [borrower, amount, '1180000000000000000', '1040000000000000000']);
const repayRecord = {
  hash: repayHash, result: 'SUCCESS', to: contractEvm, contract_id: contractId,
  timestamp: repayAt, amount, function_parameters: repayCall,
  logs: [{ contract_id: contractId, topics: repaidLog.topics, data: repaidLog.data }],
};

const outcome = buildOutcome({
  intent,
  tx: { hash: repayHash, amount, repaid: { borrower, amount }, debtAfter: String(BigInt(debt) - BigInt(amount)) },
  observedAt: '2026-12-05T07:02:00.000Z',
});

const activationHash = `0x${'a5'.repeat(32)}`;
const activateCall = iface.encodeFunctionData('activate', [key]);
const activatedLog = iface.encodeEventLog(iface.getEvent('Activated'), [key, value, eta]);
const activationRecord = {
  hash: activationHash, result: 'SUCCESS', to: contractEvm, contract_id: contractId,
  timestamp: activationAt, function_parameters: activateCall,
  logs: [{ contract_id: contractId, topics: activatedLog.topics, data: activatedLog.data }],
};

const message = (body) => ({ message: Buffer.from(JSON.stringify(body)).toString('base64') });
const topicRecord = (sequence, at, body) => ({
  topic_id: topicId, sequence_number: sequence, consensus_timestamp: at, payer_account_id: payer, ...message(body),
});

const run = {
  v: 1,
  synthetic: true,
  source: 'checked-in rehearsal fixture; not testnet evidence',
  network: 'hedera-testnet',
  topicId, payer, contractId, contractEvm, borrower,
  proposal: { key, value, eta, txHash: `0x${'ab'.repeat(32)}`, at: proposalAt },
  intentSequence: '41', intentDigest: intent.digest, intentRecordAt: intentAt,
  repayHash, repayAt, amount,
  outcomeSequence: '42', outcomeDigest: outcome.digest, outcomeAt,
  status: 'VERIFIED',
};

const dir = new URL('../fixtures/runs/rehearsal/', import.meta.url);
mkdirSync(dir, { recursive: true });
const put = (name, body) => writeFileSync(new URL(name, dir), `${JSON.stringify(body, null, 2)}\n`);
put('run.json', run);
put('intent.json', topicRecord(41, intentAt, intent));
put('outcome.json', topicRecord(42, outcomeAt, outcome));
put('repay.json', repayRecord);
put('activation.json', activationRecord);
console.log(JSON.stringify({ ok: true, intentDigest: intent.digest, outcomeDigest: outcome.digest }, null, 1));
