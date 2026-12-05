// Build receipts from the published records and verify them against Hedera
// mirror contract results. Read-only: no key, no send.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { ethers } from 'ethers';
import { repayReceipt, holdReceipt } from '../src/receipt.mjs';
import { verifyReceipt, HOLD_LIMITS } from '../src/verify.mjs';

const MIRROR = 'https://testnet.mirrornode.hedera.com';
const MARKET_EVM = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const MARKET_ID = '0.0.11729190';
const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);
const LT_KEY = ethers.id('liquidationThresholdBps');
const ORIG_KEY = ethers.id('originationLtv');

const repayExport = JSON.parse(readFileSync(new URL('../evidence/export-repay.json', import.meta.url), 'utf8'));
const holdExport = JSON.parse(readFileSync(new URL('../evidence/export-hold.json', import.meta.url), 'utf8'));

const PAY = repayExport.receipts.repaymentTx;
const ACTIVATION = repayExport.receipts.activationTx;
const PROPOSAL = '0xeee90425b5061537b49896180c59847cab02ec22541d1786e3db4053d49cc959';
const HOLD_PROPOSAL = '0x119179b72a64797d8f2c87309326b2de1a6443d34cc98e59e12ab8ef3b7c6cec';

class RecordGateError extends Error {}

async function record(hash, expect) {
  const res = await fetch(`${MIRROR}/api/v1/contracts/results/${hash}`);
  if (!res.ok) throw new RecordGateError(`mirror ${res.status} for ${hash}`);
  const r = await res.json();

  // Raw-record gates: this is the record we asked for, it succeeded, it targeted
  // our market, and it is the call and event we expect.
  if (String(r.hash).toLowerCase() !== String(hash).toLowerCase()) throw new RecordGateError(`hash mismatch for ${hash}`);
  if (r.result !== 'SUCCESS') throw new RecordGateError(`result ${r.result} for ${hash}`);
  if (String(r.to).toLowerCase() !== MARKET_EVM.toLowerCase()) throw new RecordGateError(`wrong target ${r.to} for ${hash}`);
  for (const l of r.logs ?? []) {
    if (l.contract_id !== MARKET_ID) throw new RecordGateError(`log emitter ${l.contract_id} for ${hash}`);
    if (String(l.address).toLowerCase() !== MARKET_EVM.toLowerCase()) throw new RecordGateError(`log address ${l.address} for ${hash}`);
  }
  const fp = r.function_parameters ? (r.function_parameters.startsWith('0x') ? r.function_parameters : '0x' + r.function_parameters) : null;
  const calldata = fp ? iface.parseTransaction({ data: fp }) : null;
  const events = (r.logs ?? []).map((l) => {
    try {
      const data = l.data ? (l.data.startsWith('0x') ? l.data : '0x' + l.data) : '0x';
      return iface.parseLog({ topics: l.topics, data });
    } catch { return null; }
  }).filter(Boolean);
  if (expect?.fn && calldata?.name !== expect.fn) throw new RecordGateError(`expected ${expect.fn}, got ${calldata?.name} for ${hash}`);
  if (expect?.event && !events.some((e) => e.name === expect.event)) throw new RecordGateError(`expected event ${expect.event} for ${hash}`);

  return { raw: r, hash: r.hash, contractId: r.contract_id, timestamp: r.timestamp, amount: r.amount, calldata, events };
}

const proposal = await record(PROPOSAL, { fn: 'propose', event: 'Proposed' });
const pay = await record(PAY, { fn: 'repay', event: 'Repaid' });
const activation = await record(ACTIVATION, { fn: 'activate', event: 'Activated' });
const holdProposal = await record(HOLD_PROPOSAL, { fn: 'propose', event: 'Proposed' });

const proposedLog = (rec) => rec.events.find((e) => e.name === 'Proposed');
const repaidLog = (rec) => rec.events.find((e) => e.name === 'Repaid');
const activatedLog = (rec) => rec.events.find((e) => e.name === 'Activated');

const repay = repayReceipt({
  network: 'hedera-testnet', contract: MARKET_EVM, contractId: MARKET_ID,
  noticeText: repayExport.notice.source,
  extraction: repayExport.notice.extraction,
  queue: { proposalKey: 'liquidationThresholdBps', proposalId: proposedLog(proposal).args.key, value: String(proposedLog(proposal).args.value), eta: String(proposedLog(proposal).args.eta) },
  position: { borrower: repayExport.positions.protected.id, collateral: repayExport.positions.protected.collateral, debt: repayExport.positions.protected.debtBefore },
  control: { borrower: repayExport.positions.control.id, collateral: repayExport.positions.control.collateral, debt: repayExport.positions.control.debt, provenance: 'export' },
  decision: { verdict: 'REPAY', reason: repayExport.decision.reason, amount: repayExport.decision.amount, cap: '5000000', targetHfBps: 10_200 },
  observed: { readAt: new Date().toISOString(), source: 'mirror contract results' },
  outcome: { txHash: PAY, amount: String(pay.amount), debtAfter: repayExport.positions.protected.debtAfter, hfAfter: '1020000000000000000' },
});

const repayEvidence = {
  contractId: MARKET_ID, network: 'hedera-testnet',
  proposal: {
    hash: PROPOSAL, contractId: proposal.contractId, timestamp: proposal.timestamp,
    calldata: { key: proposal.calldata.args[0], value: String(proposal.calldata.args[1]), eta: String(proposal.calldata.args[2]) },
    log: { key: proposedLog(proposal).args.key, value: String(proposedLog(proposal).args.value), eta: String(proposedLog(proposal).args.eta) },
  },
  repay: {
    hash: PAY, contractId: pay.contractId, timestamp: pay.timestamp, amount: String(pay.amount),
    calldata: {
      borrower: pay.calldata.args[0], key: pay.calldata.args[1], expectedDebt: String(pay.calldata.args[2]),
      expectedValue: String(pay.calldata.args[3]), expectedEta: String(pay.calldata.args[4]),
    },
    log: { borrower: repaidLog(pay).args.borrower, amount: String(repaidLog(pay).args.amount) },
  },
  activation: {
    hash: ACTIVATION, contractId: activation.contractId, timestamp: activation.timestamp,
    calldata: { key: activation.calldata.args[0] },
    log: { key: activatedLog(activation).args.key, value: String(activatedLog(activation).args.value) },
  },
  control: { collateral: repayExport.positions.control.collateral, debt: repayExport.positions.control.debt, provenance: 'export' },
};

const hold = holdReceipt({
  network: 'hedera-testnet', contract: MARKET_EVM, contractId: MARKET_ID,
  noticeText: holdExport.notice.source,
  extraction: holdExport.notice.extraction,
  queue: { proposalKey: 'originationLtv', proposalId: proposedLog(holdProposal).args.key, value: String(proposedLog(holdProposal).args.value), eta: String(proposedLog(holdProposal).args.eta) },
  position: { borrower: holdExport.positions.observed.id, collateral: holdExport.positions.observed.collateral, debt: holdExport.positions.observed.debtBefore },
  decision: { verdict: 'HOLD', reason: holdExport.decision.reason, amount: '0' },
  observed: { readAt: new Date().toISOString(), source: 'mirror contract results' },
});

const holdEvidence = {
  contractId: MARKET_ID, network: 'hedera-testnet',
  proposal: {
    hash: HOLD_PROPOSAL, contractId: holdProposal.contractId, timestamp: holdProposal.timestamp,
    calldata: { key: holdProposal.calldata.args[0], value: String(holdProposal.calldata.args[1]), eta: String(holdProposal.calldata.args[2]) },
    log: { key: proposedLog(holdProposal).args.key, value: String(proposedLog(holdProposal).args.value), eta: String(proposedLog(holdProposal).args.eta) },
  },
};

const a = verifyReceipt(repay, repayEvidence);
const b = verifyReceipt(hold, holdEvidence);
console.log('repay', JSON.stringify({ digest: repay.digest, ...a }));
console.log('hold', JSON.stringify({ digest: hold.digest, ...b }));
console.log('hold-limits', JSON.stringify(HOLD_LIMITS));

// Regenerate tracked evidence only when explicitly requested and both checks pass.
if (!a.ok || !b.ok) {
  process.exitCode = 1;
} else if (process.argv.includes('--write')) {
  mkdirSync(new URL('../evidence/receipts/', import.meta.url), { recursive: true });
  writeFileSync(new URL('../evidence/receipts/repay.json', import.meta.url), JSON.stringify(repay, null, 2));
  writeFileSync(new URL('../evidence/receipts/hold.json', import.meta.url), JSON.stringify(hold, null, 2));
  writeFileSync(new URL('../evidence/receipts/repay-evidence.json', import.meta.url), JSON.stringify(repayEvidence, null, 2));
  writeFileSync(new URL('../evidence/receipts/hold-evidence.json', import.meta.url), JSON.stringify(holdEvidence, null, 2));
}
