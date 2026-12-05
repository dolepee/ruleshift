// Build and verify receipts for the recorded cases. Read-only: no key, no send.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { ethers } from 'ethers';
import { repayReceipt, holdReceipt, digest } from '../src/receipt.mjs';
import { verifyReceipt, HOLD_LIMITS } from '../src/verify.mjs';

const RPC = process.env.RPC_URL ?? 'https://testnet.hashio.io/api';
const MARKET = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const LT_KEY = ethers.keccak256(ethers.toUtf8Bytes('liquidationThresholdBps'));
const ORIG_KEY = ethers.keccak256(ethers.toUtf8Bytes('originationLtv'));
const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const provider = new ethers.JsonRpcProvider(RPC);
const market = new ethers.Contract(MARKET, art.abi, provider);

const block = await provider.getBlock('latest');
const observed = { blockNumber: String(block.number), blockHash: block.hash, readAt: new Date(block.timestamp * 1000).toISOString() };

const readProposal = async (key) => {
  const p = await market.proposals(ethers.id(key));
  return { value: String(p[0]), eta: String(p[1]), queued: Boolean(p[2]), used: Boolean(p[3]) };
};
const readPosition = async (addr) => {
  const p = await market.positions(addr);
  return { collateral: String(p[0]), debt: String(p[1]) };
};
const readConsumed = async (addr, key) => String(await market.consumed(addr, ethers.id(key)));
const readTx = async (hash) => {
  const r = await provider.getTransaction(hash);
  const rc = await provider.getTransactionReceipt(hash);
  let repaid = null;
  for (const log of rc.logs) {
    try {
      const parsed = market.interface.parseLog(log);
      if (parsed?.name === 'Repaid') repaid = { borrower: parsed.args.borrower, amount: parsed.args.amount.toString() };
    } catch {}
  }
  return { status: rc.status === 1 ? 'success' : 'failed', value: String(r.value ?? 0), to: r.to, repaid };
};

const repayExport = JSON.parse(readFileSync(new URL('../evidence/export-repay.json', import.meta.url), 'utf8'));
const holdExport = JSON.parse(readFileSync(new URL('../evidence/export-hold.json', import.meta.url), 'utf8'));

const repay = repayReceipt({
  network: 'hedera-testnet', contract: MARKET,
  noticeText: repayExport.notice.source,
  extraction: repayExport.notice.extraction,
  queue: { proposalKey: 'liquidationThresholdBps', proposalId: repayExport.queue.proposalId, value: String(repayExport.queue.value), eta: String(repayExport.queue.eta) },
  position: { borrower: repayExport.positions.protected.id, collateral: repayExport.positions.protected.collateral, debt: repayExport.positions.protected.debtBefore },
  decision: { verdict: 'REPAY', reason: repayExport.decision.reason, amount: repayExport.decision.amount, cap: '5000000' },
  observed,
  outcome: {
    txHash: repayExport.receipts.repaymentTx,
    amount: repayExport.decision.amount,
    debtAfter: repayExport.positions.protected.debtAfter,
    hfAfter: '1020000000000000000',
  },
});

const hold = holdReceipt({
  network: 'hedera-testnet', contract: MARKET,
  noticeText: holdExport.notice.source,
  extraction: holdExport.notice.extraction,
  queue: { proposalKey: 'originationLtv', proposalId: holdExport.queue.proposalId, value: String(holdExport.queue.value), eta: String(holdExport.provenance.queueRead.eta) },
  position: { borrower: holdExport.positions.observed.id, collateral: holdExport.positions.observed.collateral, debt: holdExport.positions.observed.debtBefore },
  decision: { verdict: 'HOLD', reason: holdExport.decision.reason, amount: '0' },
  observed,
});

mkdirSync(new URL('../evidence/receipts/', import.meta.url), { recursive: true });
writeFileSync(new URL('../evidence/receipts/repay.json', import.meta.url), JSON.stringify(repay, null, 2));
writeFileSync(new URL('../evidence/receipts/hold.json', import.meta.url), JSON.stringify(hold, null, 2));

// Reads happen first, then verification runs against a plain snapshot.
const chain = {
  contract: MARKET, network: 'hedera-testnet',
  proposal: () => proposalSnapshot,
  position: (addr) => positionSnapshot[addr],
  consumed: () => consumedSnapshot,
  transaction: () => txSnapshot,
};
const proposalSnapshot = await readProposal('liquidationThresholdBps');
const positionSnapshot = {
  [repayExport.positions.protected.id]: await readPosition(repayExport.positions.protected.id),
  [holdExport.positions.observed.id]: await readPosition(holdExport.positions.observed.id),
};
const consumedSnapshot = await readConsumed(repayExport.positions.protected.id, 'liquidationThresholdBps');
const txSnapshot = await readTx(repayExport.receipts.repaymentTx);
const repayCheck = verifyReceipt(repay, chain);

const origSnapshot = await readProposal('originationLtv');
const holdChain = {
  contract: MARKET, network: 'hedera-testnet',
  proposal: () => origSnapshot,
  position: (addr) => positionSnapshot[addr],
};
const holdCheck = verifyReceipt(hold, holdChain);

console.log('repay', JSON.stringify({ digest: repay.digest, ...repayCheck }));
console.log('hold', JSON.stringify({ digest: hold.digest, ...holdCheck }));
console.log('hold-limits', JSON.stringify(HOLD_LIMITS));
console.log('receipts', digest(repay), digest(hold), LT_KEY.length > 0);
