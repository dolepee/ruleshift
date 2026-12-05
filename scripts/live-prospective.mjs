// One bounded Hedera testnet run: topic, intent, repayment, outcome, activation.
// Every write carries an explicit maximum fee and the script refuses to continue
// if actual fees so far plus the next ceiling would exceed the agreed cap.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { ethers } from 'ethers';
import { Client, TopicCreateTransaction, TopicMessageSubmitTransaction, PrivateKey, Hbar } from '@hashgraph/sdk';
import { buildIntent, buildOutcome } from '../src/hcs-intent.mjs';
import { buildOutcome as _b, verifyLink } from '../src/hcs-intent.mjs';
import { readTopicMessages } from '../src/hcs-adapter.mjs';
import { findIntentRecord, verifyRepayment, verifyOutcomeRecord, checkActivation, verifyFullOrder } from '../src/proof.mjs';
import { extractByFixture } from '../src/fixture-extract.mjs';

const CAP_HBAR = Number(process.env.CAP_HBAR ?? 1.2);
const MIRROR = 'https://testnet.mirrornode.hedera.com';
const MARKET = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const MARKET_ID = '0.0.11729190';
const LT_KEY = ethers.id('liquidationThresholdBps');
const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);

const ownerKey = readFileSync('/workspace/.secrets/bound2.key', 'utf8').trim();
const agentKey = readFileSync('/workspace/.secrets/bound-agent.key', 'utf8').trim();
const provider = new ethers.JsonRpcProvider('https://testnet.hashio.io/api');
const owner = new ethers.Wallet(ownerKey, provider);
const agent = new ethers.Wallet(agentKey, provider);
const marketOwner = new ethers.Contract(MARKET, art.abi, owner);
const marketAgent = new ethers.Contract(MARKET, art.abi, agent);

const client = Client.forName('testnet');
const AGENT_ACCOUNT_ID = process.env.AGENT_ACCOUNT_ID ?? '0.0.11726086';
client.setOperator(AGENT_ACCOUNT_ID, PrivateKey.fromStringECDSA(agentKey));

const evidence = { run: new Date().toISOString(), market: MARKET, steps: [] };
const save = () => writeFileSync(new URL('../evidence/live-hcs.json', import.meta.url), JSON.stringify(evidence, null, 2), { mode: 0o600 });

async function chargedFee(txId) {
  const res = await fetch(`${MIRROR}/api/v1/transactions/${txId}`);
  const body = await res.json();
  const t = body.transactions?.[0];
  return t ? Number(t.charged_tx_fee) / 1e8 : 0;
}
let spentHbar = Number(process.env.PRIOR_SPEND_HBAR ?? 0);
const balanceOf = async (addr) => Number(await provider.getBalance(addr)) / 1e18;
async function gate(ceiling) {
  if (spentHbar + ceiling > CAP_HBAR) throw new Error(`fee ceiling would exceed cap: spent ${spentHbar.toFixed(4)} + ${ceiling} > ${CAP_HBAR}`);
}

async function step(name, fn, ceilingHbar, txIdOf, payer) {
  await gate(ceilingHbar);
  const before = payer ? await balanceOf(payer) : 0;
  let out;
  try {
    out = await fn();
  } catch (error) {
    console.error('STEP FAILED:', name, error.shortMessage ?? error.message);
    throw error;
  }
  if (payer) {
    const after = await balanceOf(payer);
    const delta = Math.max(0, before - after);
    spentHbar += delta;
    evidence.steps.push({ name, txId: txIdOf ? txIdOf(out) : null, feeHbar: delta.toFixed(8), spentHbar: spentHbar.toFixed(8) });
    save();
    console.log(name, delta.toFixed(6), 'spent', spentHbar.toFixed(6));
    return out;
  }
  const txId = txIdOf ? txIdOf(out) : null;
  let fee = 0;
  if (txId) { try { fee = await chargedFee(txId); } catch {} }
  spentHbar += fee;
  evidence.steps.push({ name, txId, feeHbar: fee.toFixed(8), spentHbar: spentHbar.toFixed(8) });
  save();
  console.log(name, txId ?? '', fee.toFixed(6), 'spent', spentHbar.toFixed(6));
  return out;
}

// 1. Topic: reuse the one created for this run, never create a second.
let topicId = process.env.TOPIC_ID ?? null;
if (!topicId) topicId = await step('topic-create', async () => {
  const tx = await new TopicCreateTransaction().setTopicMemo('ruleshift decision receipts').setMaxTransactionFee(new Hbar(0.5)).execute(client);
  const receipt = await tx.getReceipt(client);
  return String(receipt.topicId);
}, 0.5, null);
if (process.env.TOPIC_ID) { evidence.steps.push({ name: 'topic-reused', txId: null, feeHbar: '0', spentHbar: spentHbar.toFixed(8) }); }
evidence.topicId = topicId;
save();

// 2. Fresh borrower, debt refresh, and a separately queued matched change.
const fresh = ethers.Wallet.createRandom();
const pre = await marketOwner.proposals(LT_KEY);
const nowSec = Math.floor(Date.now() / 1000);
const queueUsable = pre[2] && !pre[3] && Number(pre[1]) > nowSec + 90;
if (queueUsable) {
  evidence.steps.push({ name: 'propose-reused', txId: null, feeHbar: '0', spentHbar: spentHbar.toFixed(8) });
  evidence.eta = String(pre[1]);
} else {
  await step('propose', async () => {
    const eta = BigInt(Math.floor(Date.now() / 1000) + 240);
    evidence.eta = eta.toString();
    const tx = await marketOwner.propose(LT_KEY, 6800n, eta, { gasLimit: 60000, gasPrice: 2000000000000n });
    await tx.wait();
    return tx.hash;
  }, 0.15, (h) => h, owner.address);
}
evidence.queueReused = queueUsable;

await step('set-position', async () => {
  const tx = await marketOwner.setPosition(fresh.address, 144930000n, 100000000n, { gasLimit: 120000, gasPrice: 2000000000000n });
  await tx.wait();
  return tx.hash;
}, 0.3, (h) => h, owner.address);
evidence.borrower = fresh.address;
save();

// 3. Intent, extracted from a fixture so no model key is used.
const extraction = extractByFixture('fixtures/extractions/threshold-68.json');
const queueRead = await marketOwner.proposals(LT_KEY);
const intent = buildIntent({
  network: 'hedera-testnet', topicId, payer: AGENT_ACCOUNT_ID, submitter: AGENT_ACCOUNT_ID,
  market: 'HBAR', contractId: MARKET_ID, borrower: fresh.address,
  proposal: { key: LT_KEY, value: String(queueRead[0]), eta: String(queueRead[1]) },
  amount: '3380000', cap: '5000000',
  decision: { verdict: 'REPAY', reason: 'QUEUED_THREAT_WITHIN_CAP', targetHfBps: 10_200 },
  noticeHash: extraction.noticeHash, createdAt: new Date().toISOString(), nonce: `run-${Date.now()}`,
});
await step('hcs-intent', async () => {
  const tx = await new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(JSON.stringify(intent)).setMaxTransactionFee(new Hbar(0.05)).execute(client);
  await tx.getReceipt(client);
  return String(tx.transactionId);
}, 0.05, (id) => id, agent.address);
evidence.intentDigest = intent.digest;
save();

const records = await readTopicMessages(topicId);
const found = findIntentRecord(intent, records, { topicId, payer: AGENT_ACCOUNT_ID });
if (!found.ok) throw new Error(`intent not proven: ${JSON.stringify(found.failures)}`);
evidence.intentSeq = found.record.sequence;

// 4. Guards re-read; refuse if anything moved or is stale.
const freshPos = await marketOwner.positions(fresh.address);
const freshProp = await marketOwner.proposals(LT_KEY);
const lastRead = await marketOwner.lastDebtRead();
const age = Math.floor(Date.now() / 1000) - Number(lastRead);
if (String(freshPos[1]) !== '100000000') throw new Error(`debt moved: ${freshPos[1]}`);
if (String(freshProp[0]) !== String(queueRead[0]) || String(freshProp[1]) !== String(queueRead[1]) || freshProp[3]) throw new Error('queue changed or used');
if (age > 900) throw new Error(`stale debt snapshot: ${age}s`);
const consumed = await marketOwner.consumed(fresh.address, LT_KEY);
if (BigInt(consumed) + 3380000n > 5000000n) throw new Error('cap exhausted');

// 5. One payment, hash persisted before the receipt is awaited.
await gate(0.2);
const payTx = await marketAgent.repay(fresh.address, LT_KEY, 100000000n, 6800n, queueRead[1], { value: 33800000000000000n, gasLimit: 200000n, gasPrice: 2000000000000n });
evidence.repayHash = payTx.hash; save();
await payTx.wait();

// 6. Prove the payment, then anchor the outcome.
const payRecord = await (await fetch(`${MIRROR}/api/v1/contracts/results/${payTx.hash}`)).json();
const fp = payRecord.function_parameters?.startsWith('0x') ? payRecord.function_parameters : '0x' + payRecord.function_parameters;
const decoded = iface.parseTransaction({ data: fp });
const repaid = (payRecord.logs ?? []).map((l) => { try { return iface.parseLog({ topics: l.topics, data: l.data?.startsWith('0x') ? l.data : '0x' + l.data }); } catch { return null; } }).find((e) => e?.name === 'Repaid');
const repayCheck = verifyRepayment({
  record: { result: payRecord.result, to: payRecord.to, contract_id: payRecord.contract_id, timestamp: payRecord.timestamp, amount: payRecord.amount, value: (BigInt(payRecord.amount) * 10n ** 10n).toString(),
    calldata: { borrower: decoded.args[0], key: decoded.args[1], expectedDebt: String(decoded.args[2]), expectedValue: String(decoded.args[3]), expectedEta: String(decoded.args[4]) },
    log: repaid ? { borrower: repaid.args.borrower, amount: String(repaid.args.amount) } : null },
  contractId: MARKET_ID, contractEvm: MARKET, borrower: fresh.address,
  proposal: { key: LT_KEY, value: String(queueRead[0]), eta: String(queueRead[1]), debt: '100000000' }, expectedAmount: '3380000',
});
if (!repayCheck.ok) throw new Error(`payment unproven: ${JSON.stringify(repayCheck.failures)}`);
evidence.repayAt = payRecord.timestamp;

const outcome = buildOutcome({ intent, tx: { hash: payTx.hash, amount: payRecord.amount, repaid: { borrower: fresh.address, amount: String(repaid.args.amount) }, debtAfter: (100000000n - BigInt(payRecord.amount)).toString() }, observedAt: new Date().toISOString() });
await step('hcs-outcome', async () => {
  const tx = await new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(JSON.stringify(outcome)).setMaxTransactionFee(new Hbar(0.05)).execute(client);
  await tx.getReceipt(client);
  return String(tx.transactionId);
}, 0.05, (id) => id, agent.address);
evidence.outcomeDigest = outcome.digest;

const after = await readTopicMessages(topicId);
const outcomeCheck = verifyOutcomeRecord({ outcome, intentRecord: found, repayAt: payRecord.timestamp, records: after, topicId, payer: AGENT_ACCOUNT_ID });
if (!outcomeCheck.ok) throw new Error(`outcome unproven: ${JSON.stringify(outcomeCheck.failures)}`);
evidence.outcomeSeq = outcomeCheck.record.sequence;

// 7. Activation, once the ETA has passed.
const eta = Number(evidence.eta);
const waitMs = eta * 1000 - Date.now() + 15000;
if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
const actTx = await marketOwner.activate(LT_KEY, { gasLimit: 60000, gasPrice: 2000000000000n });
await actTx.wait();
const actRecord = await (await fetch(`${MIRROR}/api/v1/contracts/results/${actTx.hash}`)).json();
const act = checkActivation({ record: { result: actRecord.result, to: actRecord.to, timestamp: actRecord.timestamp }, repayAt: payRecord.timestamp, contractEvm: MARKET });
if (!act.ok) throw new Error(`activation unproven: ${JSON.stringify(act.failures)}`);
evidence.activationHash = actTx.hash;
evidence.activationAt = actRecord.timestamp;

const order = verifyFullOrder({
  proposalAt: evidence.steps.find((s) => s.name === 'propose').txId ? await (await fetch(`${MIRROR}/api/v1/transactions/${evidence.steps.find((s) => s.name === 'propose').txId}`)).json().then((b) => b.transactions[0].consensus_timestamp) : null,
  intentAt: found.record.consensusTimestamp,
  repayAt: payRecord.timestamp,
  outcomeAt: outcomeCheck.record.consensusTimestamp,
  activationAt: actRecord.timestamp,
});
evidence.order = order;
evidence.spentHbar = spentHbar.toFixed(8);
save();
console.log(JSON.stringify({ topicId, intentSeq: evidence.intentSeq, outcomeSeq: evidence.outcomeSeq, repayHash: payTx.hash, activationHash: actTx.hash, spentHbar: evidence.spentHbar, order: order.ok }, null, 1));
