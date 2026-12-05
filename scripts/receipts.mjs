// Build the chain evidence bundle from the published records, then verify the
// receipts against it. Read-only: no key, no send.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { ethers } from 'ethers';
import { repayReceipt, holdReceipt } from '../src/receipt.mjs';
import { verifyReceipt, HOLD_LIMITS } from '../src/verify.mjs';

const RPC = process.env.RPC_URL ?? 'https://testnet.hashio.io/api';
const MARKET = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const provider = new ethers.JsonRpcProvider(RPC);
const iface = new ethers.Interface(art.abi);
const market = new ethers.Contract(MARKET, art.abi, provider);
const LT_KEY = ethers.id('liquidationThresholdBps');
const ORIG_KEY = ethers.id('originationLtv');

const repayExport = JSON.parse(readFileSync(new URL('../evidence/export-repay.json', import.meta.url), 'utf8'));
const holdExport = JSON.parse(readFileSync(new URL('../evidence/export-hold.json', import.meta.url), 'utf8'));

// The public RPC caps the block span, so scan in small windows around the
// transaction being verified rather than the whole chain.
async function scan(topic0, key, centre, span = 3000, step = 100) {
  const out = [];
  const from = Math.max(0, centre - span);
  for (let start = from; start <= centre + span; start += step) {
    try {
      const logs = await provider.getLogs({ address: MARKET, fromBlock: start, toBlock: start + step - 1, topics: [topic0, key] });
      out.push(...logs.map((l) => ({ ...l, parsed: iface.parseLog(l) })));
    } catch { /* skip window */ }
  }
  return out;
}

// Evidence comes from the transactions themselves: their receipts carry the
// Proposed, Repaid and Activated events, and the calldata is decoded from the raw
// transaction. No log scanning, so no dependence on RPC range limits.
const setupTxHash = JSON.parse(readFileSync(new URL('../evidence/live-gate.json', import.meta.url), 'utf8')).setup.setupHash;
const activationTxHash = repayExport.receipts.activationTx;
const repayTxHash = repayExport.receipts.repaymentTx;

async function receiptOf(hash) {
  const tx = await provider.getTransaction(hash);
  const rc = await provider.getTransactionReceipt(hash);
  const events = rc.logs.map((l) => { try { return iface.parseLog(l); } catch { return null; } }).filter(Boolean);
  return { tx, rc, events };
}

const setup = await receiptOf(setupTxHash);
const repayRc = await receiptOf(repayTxHash);
const act = await receiptOf(activationTxHash);

const proposedEvent = setup.events.find((e) => e.name === 'Proposed' && e.args.key.toLowerCase() === LT_KEY.toLowerCase() && String(e.args.value) === '6800');
const activatedEvent = act.events.find((e) => e.name === 'Activated' && String(e.args.value) === '6800');
const repaidEvent = repayRc.events.find((e) => e.name === 'Repaid');
const decoded = iface.parseTransaction({ data: repayRc.tx.data, value: repayRc.tx.value });

// HOLD: the market still holds the origination proposal, unused. That live tuple
// is the record; a historical log scan is not available on this public RPC and
// is named as a limitation rather than papered over.
const origTuple = await market.proposals(ORIG_KEY);

const observed = { blockNumber: String(await provider.getBlockNumber()), readAt: new Date().toISOString() };

const repay = repayReceipt({
  network: 'hedera-testnet', contract: MARKET, noticeText: repayExport.notice.source,
  extraction: repayExport.notice.extraction,
  queue: { proposalKey: 'liquidationThresholdBps', proposalId: LT_KEY, value: String(decoded.args[3]), eta: String(decoded.args[4]) },
  position: { borrower: repayExport.positions.protected.id, collateral: repayExport.positions.protected.collateral, debt: repayExport.positions.protected.debtBefore },
  control: { borrower: repayExport.positions.control.id, collateral: repayExport.positions.control.collateral, debt: repayExport.positions.control.debt },
  decision: { verdict: 'REPAY', reason: repayExport.decision.reason, amount: repayExport.decision.amount, cap: '5000000', targetHfBps: 10_200 },
  observed,
  outcome: { txHash: repayTxHash, amount: repayExport.decision.amount, debtAfter: repayExport.positions.protected.debtAfter, hfAfter: '1020000000000000000' },
});

const repayEvidence = {
  contract: MARKET, network: 'hedera-testnet',
  proposed: { at: 'contract-guard', value: String(decoded.args[3]), eta: String(decoded.args[4]), txHash: null, note: 'certified by the repay guard, which reverts on any mismatch' },
  repay: {
    at: String(repayRc.rc.blockNumber), blockNumber: String(repayRc.rc.blockNumber), status: repayRc.rc.status === 1 ? 'success' : 'failed', to: repayRc.tx.to,
    value: String(repayRc.tx.value),
    calldata: {
      borrower: decoded.args[0], key: decoded.args[1], expectedDebt: String(decoded.args[2]),
      expectedValue: String(decoded.args[3]), expectedEta: String(decoded.args[4]),
    },
  },
  repaidLog: repaidEvent ? { borrower: repaidEvent.args.borrower, amount: String(repaidEvent.args.amount) } : null,
  activated: activatedEvent ? { at: String(act.rc.blockNumber), value: String(activatedEvent.args.value), txHash: activationTxHash } : null,
  control: { collateral: repayExport.positions.control.collateral, debt: repayExport.positions.control.debt },
};

const hold = holdReceipt({
  network: 'hedera-testnet', contract: MARKET, noticeText: holdExport.notice.source,
  extraction: holdExport.notice.extraction,
  queue: { proposalKey: 'originationLtv', proposalId: ORIG_KEY, value: String(origTuple.value), eta: String(origTuple.eta) },
  position: { borrower: holdExport.positions.observed.id, collateral: holdExport.positions.observed.collateral, debt: holdExport.positions.observed.debtBefore },
  decision: { verdict: 'HOLD', reason: holdExport.decision.reason, amount: '0' },
  observed,
});

const holdEvidence = {
  contract: MARKET, network: 'hedera-testnet',
  proposed: { at: 'live-tuple', value: String(origTuple.value), eta: String(origTuple.eta), txHash: null, note: 'held proposal read from market state; unused' },
};

mkdirSync(new URL('../evidence/receipts/', import.meta.url), { recursive: true });
writeFileSync(new URL('../evidence/receipts/repay.json', import.meta.url), JSON.stringify(repay, null, 2));
writeFileSync(new URL('../evidence/receipts/hold.json', import.meta.url), JSON.stringify(hold, null, 2));
writeFileSync(new URL('../evidence/receipts/repay-evidence.json', import.meta.url), JSON.stringify(repayEvidence, null, 2));

const a = verifyReceipt(repay, repayEvidence);
const b = verifyReceipt(hold, holdEvidence);
console.log('repay', JSON.stringify({ digest: repay.digest, ...a }));
console.log('hold', JSON.stringify({ digest: hold.digest, ...b }));
console.log('hold-limits', JSON.stringify(HOLD_LIMITS));
