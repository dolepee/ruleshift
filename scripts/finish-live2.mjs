// Finish the already-started run: the payment is on chain, so nothing here pays
// again. Verify it, anchor the outcome, wait for the ETA, activate, verify order.
import { readFileSync, writeFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { Client, TopicMessageSubmitTransaction, PrivateKey, Hbar } from '@hashgraph/sdk';
import { buildOutcome } from '../src/hcs-intent.mjs';
import { readTopicMessages } from '../src/hcs-adapter.mjs';
import { verifyRepayment, verifyOutcomeRecord, checkActivation, verifyFullOrder, findIntentRecord } from '../src/proof.mjs';

const MIRROR = 'https://testnet.mirrornode.hedera.com';
const MARKET = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const MARKET_ID = '0.0.11729190';
const AGENT_ID = '0.0.11726086';
const TOPIC = '0.0.11743470';
const LT_KEY = ethers.id('liquidationThresholdBps');
const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);
const provider = new ethers.JsonRpcProvider('https://testnet.hashio.io/api');
const owner = new ethers.Wallet(readFileSync('/workspace/.secrets/bound2.key', 'utf8').trim(), provider);
const mOwner = new ethers.Contract(MARKET, art.abi, owner);
const client = Client.forName('testnet');
client.setOperator(AGENT_ID, PrivateKey.fromStringECDSA(readFileSync('/workspace/.secrets/bound-agent.key', 'utf8').trim()));

const ev = JSON.parse(readFileSync(new URL('../evidence/live-hcs-run2.json', import.meta.url), 'utf8'));
const repayHash = process.env.REPAY_HASH ?? '0x804199da15a1ba72d70287fe510fd339d53750c256ce52fa7914ed8340d5bd0b';
const borrower = ev.borrower;
const queue = ev.proposal;

const raw = await (await fetch(`${MIRROR}/api/v1/contracts/results/${repayHash}`)).json();
const fp = raw.function_parameters?.startsWith('0x') ? raw.function_parameters : '0x' + raw.function_parameters;
const dec = iface.parseTransaction({ data: fp });
const rep = (raw.logs ?? []).map((l) => { try { return iface.parseLog({ topics: l.topics, data: l.data?.startsWith('0x') ? l.data : '0x' + l.data }); } catch { return null; } }).find((e) => e?.name === 'Repaid');
const logRec = (raw.logs ?? [])[0];

const record = {
  hash: repayHash, functionName: dec.name, result: raw.result, to: raw.to, contract_id: raw.contract_id, timestamp: raw.timestamp,
  amount: String(raw.amount),
  calldata: { borrower: dec.args[0], key: dec.args[1], expectedDebt: String(dec.args[2]), expectedValue: String(dec.args[3]), expectedEta: String(dec.args[4]) },
  log: { contract_id: logRec?.contract_id, borrower: rep?.args.borrower, amount: rep ? String(rep.args.amount) : null },
  debtAfter: (100000000n - BigInt(raw.amount)).toString(),
};
const expected = { hash: repayHash, contractId: MARKET_ID, contractEvm: MARKET, borrower, key: LT_KEY, value: queue.value, eta: queue.eta, debt: '100000000', amount: '3380000', cap: '5000000' };
const proof = verifyRepayment({ record, expected });
console.log('repayment', JSON.stringify({ ok: proof.ok, failures: proof.failures }));
if (!proof.ok) throw new Error('payment unproven');

// Recover the intent from the topic, so the outcome links to what was anchored.
const recs = await readTopicMessages(TOPIC);
const intentRecord = recs.find((r) => { try { return JSON.parse(r.contents).kind === 'INTENT'; } catch { return false; } });
if (!intentRecord) throw new Error('no intent on topic');
const intentParsed = JSON.parse(intentRecord.contents);
const found = findIntentRecord(intentParsed, recs, { topicId: TOPIC, payer: AGENT_ID });
if (!found.ok) throw new Error(`intent unproven ${JSON.stringify(found.failures)}`);

const outcome = buildOutcome({
  intent: intentParsed,
  tx: { hash: repayHash, amount: String(raw.amount), repaid: { borrower, amount: String(rep.args.amount) }, debtAfter: record.debtAfter },
  observedAt: new Date().toISOString(),
});
const txo = await new TopicMessageSubmitTransaction().setTopicId(TOPIC).setMessage(JSON.stringify(outcome)).setMaxTransactionFee(new Hbar(0.1)).execute(client);
await txo.getReceipt(client);
console.log('outcome submitted', String(txo.transactionId));

let oc = { ok: false, failures: [] };
let all = [];
for (let i = 0; i < 20; i += 1) {
  all = await readTopicMessages(TOPIC);
  oc = verifyOutcomeRecord({ outcome, intentRecord: found, repayAt: raw.timestamp, records: all, topicId: TOPIC, payer: AGENT_ID });
  if (oc.ok) break;
  await new Promise((r) => setTimeout(r, 2000));
}
console.log('outcome', JSON.stringify({ ok: oc.ok, failures: oc.failures }));
if (!oc.ok) throw new Error('outcome unproven');

const eta = Number(ev.eta);
const waitMs = eta * 1000 - Date.now() + 15000;
if (waitMs > 0) { console.log('waiting', Math.round(waitMs / 1000)); await new Promise((r) => setTimeout(r, waitMs)); }
const actTx = await mOwner.activate(LT_KEY, { gasLimit: 60000n, gasPrice: 2000000000000n });
await actTx.wait();
const as = await (await fetch(`${MIRROR}/api/v1/contracts/results/${actTx.hash}`)).json();
const act = checkActivation({ record: { hash: actTx.hash, result: as.result, to: as.to, contract_id: as.contract_id, timestamp: as.timestamp }, repayAt: raw.timestamp, contractEvm: MARKET, contractId: MARKET_ID, key: LT_KEY, value: queue.value });
console.log('activation', JSON.stringify({ ok: act.ok, pending: act.pending, failures: act.failures }));

const proposeTs = (await (await fetch(`${MIRROR}/api/v1/contracts/results/${ev.steps.find((s) => s.name === 'propose').txId}`)).json()).timestamp;
const order = verifyFullOrder({ proposalAt: proposeTs, intentAt: intentRecord.consensusTimestamp, repayAt: raw.timestamp, outcomeAt: oc.record.consensusTimestamp, activationAt: as.timestamp });
console.log('order', JSON.stringify(order));

ev.repayHash = repayHash; ev.repayAt = raw.timestamp; ev.amount = String(raw.amount);
ev.intentSeq = intentRecord.sequence; ev.intentAt = intentRecord.consensusTimestamp;
ev.outcomeSeq = oc.record.sequence; ev.outcomeAt = oc.record.consensusTimestamp;
ev.activationHash = actTx.hash; ev.activationAt = as.timestamp; ev.order = order;
writeFileSync(new URL('../evidence/live-hcs-run2.json', import.meta.url), JSON.stringify(ev, null, 2));
console.log('DONE', JSON.stringify({ topic: TOPIC, intentSeq: ev.intentSeq, outcomeSeq: ev.outcomeSeq, repayHash, activationHash: actTx.hash, order: order.ok }));
