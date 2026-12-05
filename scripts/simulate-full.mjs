// Zero-write full rehearsal: the real runner, a real local contract, a
// synthetic topic, and then the independent read-only verifier.
//
// Nothing here touches Hedera or any network: no key is read, no message is
// submitted, no testnet transaction is signed. The chain is an in-process
// Ganache instance; the topic is an in-memory list with its own clock; the
// mirror is a loopback HTTP server serving the records those two produced.
//
// It covers the part the dry run cannot: the send path (intent -> guard
// re-read -> payment -> outcome -> activation) ending in VERIFIED, and the
// same run re-checked by `scripts/verify-hcs-run.mjs` from identifiers alone.
//
//   node scripts/simulate-full.mjs

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import http from 'node:http';
import ganache from 'ganache';
import { ethers } from 'ethers';
import { decide, REPAY } from '../src/decision.mjs';
import { runProspective } from '../src/prospective.mjs';
import { buildIntent } from '../src/hcs-intent.mjs';
import { decodeProposal, decodeRepayment, decodeActivation } from '../src/records.mjs';
import { verifyAnchoredIntent, expectedFromIntent, verifyRepayment } from '../src/proof.mjs';

const artifact = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(artifact.abi);

const contractId = '0.0.11729190';
const topicId = '0.0.999001';
const payer = '0.0.11726386';
const LT_KEY = ethers.id('liquidationThresholdBps');
const TARGET_HF_BPS = 10_200;
const CAP = 5_000_000n;
const COLLATERAL = 144_930_000n;   // 1.4493 in the market's own units
const DEBT = 100_000_000n;         // 1.0000
const NEW_THRESHOLD = 6800n;       // 72% -> 68%: the threat

const checks = [];
const check = (ok, name, detail) => { checks.push({ ok: Boolean(ok), name, ...(detail === undefined ? {} : { detail }) }); };

// --- A real local chain -----------------------------------------------------

const provider = new ethers.BrowserProvider(ganache.provider({
  logging: { quiet: true }, wallet: { totalAccounts: 4, defaultBalance: 1000 }, chain: { hardfork: 'shanghai' },
}));
const [owner, agent, borrowerSigner, control] = await Promise.all([0, 1, 2, 3].map((i) => provider.getSigner(i)));
const borrower = (await borrowerSigner.getAddress()).toLowerCase();
const market = await new ethers.ContractFactory(artifact.abi, artifact.bytecode, owner)
  .deploy(await owner.getAddress(), await agent.getAddress(), CAP, ethers.id('policy'));
await market.waitForDeployment();
const contractEvm = (await market.getAddress()).toLowerCase();
const marketAsAgent = market.connect(agent);
const marketAsOwner = market.connect(owner);

const blockTime = async (hash) => (await provider.getBlock((await provider.getTransactionReceipt(hash)).blockNumber)).timestamp;

// Positions and freshness come from setup; the queue is its own `propose`
// call so the queue record can be decoded as a real propose, not a setup.
const now = Math.floor(Date.now() / 1000);
const eta = BigInt(now + 100);
const setupTx = await marketAsOwner.setup(
  borrower, COLLATERAL, DEBT, await control.getAddress(), COLLATERAL, DEBT,
  ethers.id('borrowCap'), 500_000n, eta,
);
await setupTx.wait();
const proposeTx = await marketAsOwner.propose(LT_KEY, NEW_THRESHOLD, eta);
await proposeTx.wait();
const proposeAt = `${await blockTime(proposeTx.hash)}.000000000`;

// --- The decision comes from the chain state, not from a written answer ----

const proposal = await market.proposals(LT_KEY);
const position = await market.positions(borrower);
const decision = decide({
  notice: { parameter: 'liquidationThresholdBps', newValue: Number(proposal[0]) },
  onchain: { queued: proposal[2], parameter: 'liquidationThresholdBps', value: proposal[0].toString(), eta: Number(proposal[1]) },
  position: {
    collateral: position[0], debt: position[1],
    liquidationThresholdBps: Number(await market.liquidationThresholdBps()),
  },
  policy: { maxRepayCap: await market.maxRepayCap(), targetHfBps: TARGET_HF_BPS, nowSeconds: now },
});
check(decision.verdict === REPAY, 'the local state decides REPAY', decision);

const decisionRecord = {
  ...decision,
  amount: decision.minRepay,
  cap: String(await market.maxRepayCap()),
  expectedDebt: position[1].toString(),
  targetHfBps: TARGET_HF_BPS,
};
const context = {
  network: 'hedera-testnet', topicId, payer, submitter: payer, market: 'HBAR',
  contractId, contractEvm, borrower,
  proposal: {
    key: LT_KEY, value: proposal[0].toString(), eta: proposal[1].toString(),
    txHash: proposeTx.hash, at: proposeAt,
  },
  noticeHash: 'simulation', createdAt: new Date().toISOString(), nonce: 'simulation-1',
};

// --- A synthetic topic with its own clock ----------------------------------

const intentAt = `${now + 1}.000000001`;
const outcomeAt = `${now + 61}.000000001`;
const messages = [];
const hcs = {
  async submit(body) {
    const sequence = String(messages.length + 1);
    messages.push({
      topicId, sequence,
      consensusTimestamp: body.kind === 'INTENT' ? intentAt : outcomeAt,
      payerAccountId: payer,
      contents: JSON.stringify(body),
    });
    return { sequence, transactionId: `simulated-${sequence}` };
  },
  async readSequence(sequence) {
    const found = messages.find((m) => m.sequence === String(sequence));
    if (!found) throw new Error(`sequence ${sequence} not indexed yet`);
    return [found];
  },
};

// --- Real records from the local chain -------------------------------------

async function recordOf(hash) {
  const receipt = await provider.getTransactionReceipt(hash);
  const tx = await provider.getTransaction(hash);
  const block = await provider.getBlock(receipt.blockNumber);
  return {
    hash, result: receipt.status === 1 ? 'SUCCESS' : 'FAILED',
    to: tx.to.toLowerCase(), contract_id: contractId,
    timestamp: `${block.timestamp}.000000000`,
    function_parameters: tx.data,
    amount: tx.value.toString(),
    logs: receipt.logs.map((log) => ({ contract_id: contractId, topics: log.topics, data: log.data })),
  };
}

const raw = {};

async function pay(amount) {
  const value = BigInt(amount);
  if (value > BigInt(decisionRecord.cap)) throw new Error('refusing to pay above the anchored cap');
  // Move the local clock forward so the payment lands after the anchored intent
  // and before the ETA. Nothing here depends on wall-clock luck.
  await provider.send('evm_increaseTime', [60]);
  await provider.send('evm_mine', []);
  const tx = await marketAsAgent.repay(
    borrower, LT_KEY, BigInt(decisionRecord.expectedDebt),
    BigInt(context.proposal.value), BigInt(context.proposal.eta), { value },
  );
  await tx.wait();
  return tx.hash;
}

async function guards() {
  const p = await market.proposals(LT_KEY);
  const pos = await market.positions(borrower);
  const lastDebtRead = Number(await market.lastDebtRead());
  const cap = await market.maxRepayCap();
  const consumed = await market.consumed(borrower, LT_KEY);
  return {
    ok: true,
    debt: pos[1].toString(),
    proposal: { key: LT_KEY, value: p[0].toString(), eta: p[1].toString(), queued: p[2], used: p[3] },
    lastDebtRead,
    ageSeconds: Math.floor(Date.now() / 1000) - lastDebtRead,
    remainingCap: (BigInt(cap) - BigInt(consumed)).toString(),
  };
}

const run = await runProspective({
  decision: decisionRecord,
  context,
  hcs,
  guards: { recheck: guards },
  pay,
  store: { persist: async () => {} },
  async fetchRepay(hash) {
    const record = await recordOf(hash);
    raw.repay = record;
    const decoded = decodeRepayment(record, iface, { hash, contractId, contractEvm });
    if (!decoded.ok) throw new Error(`repayment record refused: ${JSON.stringify(decoded.failures)}`);
    return decoded.record;
  },
  async fetchActivation({ key }) {
    // The change lands only after its ETA, which is after the repayment.
    await provider.send('evm_increaseTime', [100]);
    await provider.send('evm_mine', []);
    const tx = await marketAsOwner.activate(key);
    await tx.wait();
    const record = await recordOf(tx.hash);
    raw.activation = record;
    const decoded = decodeActivation(record, iface, { contractId, contractEvm });
    if (!decoded.ok) throw new Error(`activation record refused: ${JSON.stringify(decoded.failures)}`);
    return decoded.record;
  },
});

check(run.status === 'VERIFIED', 'the runner reaches VERIFIED with a real payment and activation', { status: run.status, code: run.code ?? null, reason: run.reason ?? null, failures: run.failures ?? null });

// The manifest itself must refuse a snapshot that was never read. This is the
// fault that reached the live topic as the literal string "undefined".
let refused = false;
try {
  buildIntent({ ...context, expectedDebt: undefined, amount: '1', cap: '2', decision: { verdict: 'REPAY', reason: 'x' } });
} catch (error) {
  refused = /INTENT_DEBT_INVALID/.test(String(error.message));
}
check(refused, 'an absent debt snapshot is refused before signing');

const intentRecord = messages.find((m) => m.sequence === run.intentSequence);
const parsedIntent = JSON.parse(intentRecord?.contents ?? '{}');
const anchored = verifyAnchoredIntent({ parsed: parsedIntent, expected: { topicId, payer, contractId, contractEvm, key: LT_KEY } });
check(anchored.ok, 'the anchored intent passes strict verification', anchored.failures);

const proposeRecord = await recordOf(proposeTx.hash);
raw.propose = proposeRecord;
const queue = decodeProposal(proposeRecord, iface, { hash: proposeTx.hash, contractId, contractEvm, key: LT_KEY });
check(queue.ok, 'the queue transaction decodes as an exact propose record', queue.failures);
const repayment = verifyRepayment({ record: raw.repay ? decodeRepayment(raw.repay, iface, { hash: raw.repay.hash, contractId, contractEvm }).record : null, expected: expectedFromIntent(parsedIntent, { repayHash: run.txHash }) });
check(repayment.ok, 'the repayment is bound to the anchored intent', repayment.failures);

// --- The independent verifier, over a loopback mirror ----------------------

const outDir = new URL('../tmp/simulation/', import.meta.url);
mkdirSync(outDir, { recursive: true });
const runFile = new URL('run.json', outDir);
writeFileSync(runFile, `${JSON.stringify({
  v: 1, simulation: true,
  network: 'hedera-testnet', topicId, payer, contractId, contractEvm: contractEvm.toLowerCase(), borrower,
  intentSeq: run.intentSequence, outcomeSeq: run.outcomeSequence,
  repayHash: run.txHash, activationHash: raw.activation.hash,
  proposal: context.proposal,
}, null, 2)}\n`);

const bySequence = new Map(messages.map((m) => [m.sequence, m]));
const mirror = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (body, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const topic = /^\/api\/v1\/topics\/([^/]+)\/messages\/(\d+)$/.exec(url.pathname);
  if (topic) {
    const message = bySequence.get(topic[2]);
    if (!message) return send({}, 404);
    return send({
      topic_id: message.topicId, sequence_number: message.sequence,
      consensus_timestamp: message.consensusTimestamp, payer_account_id: message.payerAccountId,
      message: Buffer.from(message.contents).toString('base64'),
    });
  }
  const result = /^\/api\/v1\/contracts\/results\/(0x[0-9a-fA-F]+)$/.exec(url.pathname);
  if (result) {
    const record = Object.values(raw).find((r) => r && r.hash.toLowerCase() === result[1].toLowerCase());
    return record ? send(record) : send({}, 404);
  }
  return send({}, 404);
});
await new Promise((resolve) => mirror.listen(0, '127.0.0.1', resolve));
const mirrorUrl = `http://127.0.0.1:${mirror.address().port}`;

const verify = await new Promise((resolve) => {
  const child = spawn(process.execPath, [new URL('./verify-hcs-run.mjs', import.meta.url).pathname, runFile.pathname], {
    env: { ...process.env, MIRROR_URL: mirrorUrl }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('close', (code) => resolve({ code, stdout, stderr }));
});
mirror.close();

let verdict = {};
try { verdict = JSON.parse(verify.stdout); } catch { verdict = {}; }
check(verify.code === 0, 'the read-only verifier exits 0', { code: verify.code, stderr: verify.stderr.slice(0, 200) });
check(verdict.status === 'VERIFIED', 'the read-only verifier reports VERIFIED', { status: verdict.status, failures: verdict.failures });

const failures = checks.filter((c) => !c.ok);
console.log(JSON.stringify({
  status: failures.length ? 'FAILED' : 'PASSED',
  simulated: { topicId, payer, contractId, contractEvm, borrower, network: 'ganache (in-process), no network' },
  decision: { verdict: decision.verdict, amount: decisionRecord.amount, debt: decisionRecord.expectedDebt, cap: decisionRecord.cap },
  run: { status: run.status, intentSequence: run.intentSequence, outcomeSequence: run.outcomeSequence, repayHash: run.txHash, amount: run.intent?.amount, activationAt: run.activation?.at ?? null },
  verifier: { code: verify.code, status: verdict.status ?? null, fullVerification: verdict.fullVerification ?? null },
  checks,
}, (key, value) => (typeof value === 'bigint' ? value.toString() : value), 2));
process.exit(failures.length ? 1 : 0);
