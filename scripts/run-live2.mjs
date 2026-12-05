// Complete the prospective HCS run in one pass, without a hard ceiling but with
// explicit gas limits and per-step balance deltas.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ethers } from 'ethers';
import { Client, TopicMessageSubmitTransaction, PrivateKey, Hbar } from '@hashgraph/sdk';
import { buildIntent, buildOutcome } from '../src/hcs-intent.mjs';
import { readTopicMessages } from '../src/hcs-adapter.mjs';
import { findIntentRecord, verifyRepayment, verifyOutcomeRecord, checkActivation, verifyFullOrder } from '../src/proof.mjs';

const MIRROR = 'https://testnet.mirrornode.hedera.com';
const MARKET = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const MARKET_ID = '0.0.11729190';
const AGENT_ID = '0.0.11726086';
const TOPIC = process.env.TOPIC_ID ?? '0.0.11743470';
const LT_KEY = ethers.id('liquidationThresholdBps');
const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);
const provider = new ethers.JsonRpcProvider('https://testnet.hashio.io/api');
const owner = new ethers.Wallet(readFileSync('/workspace/.secrets/bound2.key', 'utf8').trim(), provider);
const agent = new ethers.Wallet(readFileSync('/workspace/.secrets/bound-agent.key', 'utf8').trim(), provider);
const mOwner = new ethers.Contract(MARKET, art.abi, owner);
const mAgent = new ethers.Contract(MARKET, art.abi, agent);
const client = Client.forName('testnet');
client.setOperator(AGENT_ID, PrivateKey.fromStringECDSA(readFileSync('/workspace/.secrets/bound-agent.key', 'utf8').trim()));

const GAS = { propose: 60000n, setPosition: 90000n, repay: 100000n, activate: 60000n };
const PRICE = 2000000000000n;
const bal = async (a) => Number(await provider.getBalance(a)) / 1e18;
const ev = { at: new Date().toISOString(), market: MARKET, topicId: TOPIC, steps: [] };
const save = () => writeFileSync(new URL('../evidence/live-hcs-run2.json', import.meta.url), JSON.stringify(ev, null, 2));
async function step(name, payer, fn) {
  const before = await bal(payer);
  const out = await fn();
  const after = await bal(payer);
  const fee = Math.max(0, before - after);
  ev.steps.push({ name, txId: out ?? null, feeHbar: fee.toFixed(8) });
  save();
  console.log(name, (out ?? '').toString().slice(0, 66), fee.toFixed(6));
  return out;
}

// 1. Fresh queue and fresh borrower with a refreshed debt snapshot.
const fresh = ethers.Wallet.createRandom();
const eta = BigInt(Math.floor(Date.now() / 1000) + 300);
ev.eta = eta.toString(); ev.borrower = fresh.address;
const proposeHash = await step('propose', owner.address, async () => {
  const tx = await mOwner.propose(LT_KEY, 6800n, eta, { gasLimit: GAS.propose, gasPrice: PRICE });
  await tx.wait();
  return tx.hash;
});
const posHash = await step('set-position', owner.address, async () => {
  const tx = await mOwner.setPosition(fresh.address, 144930000n, 100000000n, { gasLimit: GAS.setPosition, gasPrice: PRICE });
  await tx.wait();
  return tx.hash;
});
const queue = await mOwner.proposals(LT_KEY);
ev.proposal = { value: String(queue[0]), eta: String(queue[1]) };

// 2. Intent, fixture extraction, then proven from the topic.
const fixture = JSON.parse(readFileSync(new URL('../fixtures/extractions/threshold-68.json', import.meta.url), 'utf8'));
const intent = buildIntent({
  network: 'hedera-testnet', topicId: TOPIC, payer: AGENT_ID, submitter: AGENT_ID,
  market: 'HBAR', contractId: MARKET_ID, borrower: fresh.address,
  proposal: { key: LT_KEY, value: String(queue[0]), eta: String(queue[1]) },
  amount: '3380000', cap: '5000000',
  decision: { verdict: 'REPAY', reason: 'QUEUED_THREAT_WITHIN_CAP', targetHfBps: 10_200 },
  noticeHash: createHash('sha256').update(fixture.sourcePassage).digest('hex'),
  createdAt: new Date().toISOString(), nonce: `run2-${Date.now()}`,
});
await step('hcs-intent', agent.address, async () => {
  const tx = await new TopicMessageSubmitTransaction().setTopicId(TOPIC).setMessage(JSON.stringify(intent)).setMaxTransactionFee(new Hbar(0.1)).execute(client);
  await tx.getReceipt(client);
  return String(tx.transactionId);
});
// The mirror lags the node; poll rather than declaring the intent missing.
let recs = [];
let found = { ok: false, failures: [] };
for (let i = 0; i < 15; i += 1) {
  recs = await readTopicMessages(TOPIC);
  found = findIntentRecord(intent, recs, { topicId: TOPIC, payer: AGENT_ID });
  if (found.ok) break;
  await new Promise((r) => setTimeout(r, 2000));
}
if (!found.ok) throw new Error(`intent unproven ${JSON.stringify(found.failures)}`);
ev.intentSeq = found.record.sequence; ev.intentAt = found.record.consensusTimestamp;

// 3. Guards, then one payment.
const p2 = await mOwner.positions(fresh.address);
const q2 = await mOwner.proposals(LT_KEY);
const lastRead = await mOwner.lastDebtRead();
if (String(p2[1]) !== '100000000') throw new Error('debt moved');
if (String(q2[0]) !== String(queue[0]) || String(q2[1]) !== String(queue[1]) || q2[3]) throw new Error('queue changed');
if (Math.floor(Date.now() / 1000) - Number(lastRead) > 900) throw new Error('stale');
const consumed = await mOwner.consumed(fresh.address, LT_KEY);
if (BigInt(consumed) + 3380000n > 5000000n) throw new Error('cap exhausted');

const repayHash = await step('repay', agent.address, async () => {
  const tx = await mAgent.repay(fresh.address, LT_KEY, 100000000n, queue[0], queue[1], { value: 33800000000000000n, gasLimit: GAS.repay, gasPrice: PRICE });
  await tx.wait();
  return tx.hash;
});

// 4. Prove the payment from its own record.
const rs = await (await fetch(`${MIRROR}/api/v1/contracts/results/${repayHash}`)).json();
const fp = rs.function_parameters?.startsWith('0x') ? rs.function_parameters : '0x' + rs.function_parameters;
const dec = iface.parseTransaction({ data: fp });
const rep = (rs.logs ?? []).map((l) => { try { return iface.parseLog({ topics: l.topics, data: l.data?.startsWith('0x') ? l.data : '0x' + l.data }); } catch { return null; } }).find((e) => e?.name === 'Repaid');
const proof = verifyRepayment({
  record: { result: rs.result, to: rs.to, contract_id: rs.contract_id, timestamp: rs.timestamp, amount: rs.amount,
    value: (BigInt(rs.amount) * 10n ** 10n).toString(),
    calldata: { borrower: dec.args[0], key: dec.args[1], expectedDebt: String(dec.args[2]), expectedValue: String(dec.args[3]), expectedEta: String(dec.args[4]) },
    log: rep ? { borrower: rep.args.borrower, amount: String(rep.args.amount) } : null },
  contractId: MARKET_ID, contractEvm: MARKET, borrower: fresh.address,
  proposal: { key: LT_KEY, value: String(queue[0]), eta: String(queue[1]), debt: '100000000' }, expectedAmount: '3380000',
});
if (!proof.ok) throw new Error(`payment unproven ${JSON.stringify(proof.failures)}`);
ev.repayHash = repayHash; ev.repayAt = rs.timestamp; ev.paidAmount = String(rs.amount);

// 5. Outcome, linked and proven.
const outcome = buildOutcome({ intent, tx: { hash: repayHash, amount: rs.amount, repaid: { borrower: fresh.address, amount: String(rep.args.amount) }, debtAfter: (100000000n - BigInt(rs.amount)).toString() }, observedAt: new Date().toISOString() });
await step('hcs-outcome', agent.address, async () => {
  const tx = await new TopicMessageSubmitTransaction().setTopicId(TOPIC).setMessage(JSON.stringify(outcome)).setMaxTransactionFee(new Hbar(0.1)).execute(client);
  await tx.getReceipt(client);
  return String(tx.transactionId);
});
let recs2 = [];
let oc = { ok: false, failures: [] };
for (let i = 0; i < 15; i += 1) {
  recs2 = await readTopicMessages(TOPIC);
  oc = verifyOutcomeRecord({ outcome, intentRecord: found, repayAt: rs.timestamp, records: recs2, topicId: TOPIC, payer: AGENT_ID });
  if (oc.ok) break;
  await new Promise((r) => setTimeout(r, 2000));
}
if (!oc.ok) throw new Error(`outcome unproven ${JSON.stringify(oc.failures)}`);
ev.outcomeSeq = oc.record.sequence; ev.outcomeAt = oc.record.consensusTimestamp;

// 6. Activation after the ETA, then the full order.
const waitMs = Number(eta) * 1000 - Date.now() + 15000;
if (waitMs > 0) { console.log('waiting', Math.round(waitMs / 1000), 's'); await new Promise((r) => setTimeout(r, waitMs)); }
const actHash = await step('activate', owner.address, async () => {
  const tx = await mOwner.activate(LT_KEY, { gasLimit: GAS.activate, gasPrice: PRICE });
  await tx.wait();
  return tx.hash;
});
const as = await (await fetch(`${MIRROR}/api/v1/contracts/results/${actHash}`)).json();
const act = checkActivation({ record: { result: as.result, to: as.to, timestamp: as.timestamp }, repayAt: rs.timestamp, contractEvm: MARKET });
if (!act.ok) throw new Error(`activation unproven ${JSON.stringify(act.failures)}`);
ev.activationHash = actHash; ev.activationAt = as.timestamp;

const proposeTs = (await (await fetch(`${MIRROR}/api/v1/contracts/results/${proposeHash}`)).json()).timestamp;
const order = verifyFullOrder({ proposalAt: proposeTs, intentAt: found.record.consensusTimestamp, repayAt: rs.timestamp, outcomeAt: oc.record.consensusTimestamp, activationAt: as.timestamp });
ev.order = order;
ev.totalFees = ev.steps.reduce((a, s) => a + Number(s.feeHbar), 0).toFixed(8);
save();
console.log('FINAL', JSON.stringify({ topic: TOPIC, intentSeq: ev.intentSeq, outcomeSeq: ev.outcomeSeq, repayHash, activationHash: actHash, order: order.ok, totalFees: ev.totalFees }));
