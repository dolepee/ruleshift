import { readFileSync, writeFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { Client, TopicMessageSubmitTransaction, PrivateKey, Hbar } from '@hashgraph/sdk';
import { buildOutcome } from '../src/hcs-intent.mjs';
import { readTopicMessages } from '../src/hcs-adapter.mjs';
import { verifyOutcomeRecord } from '../src/proof.mjs';

const MIRROR = 'https://testnet.mirrornode.hedera.com';
const MARKET = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const MARKET_ID = '0.0.11729190';
const AGENT_ID = '0.0.11726086';
const TOPIC = '0.0.11743470';
const ev = JSON.parse(readFileSync(new URL('../evidence/live-hcs-run2.json', import.meta.url), 'utf8'));
const recs = await readTopicMessages(TOPIC);
const intentMsg = recs.find((r) => r.sequence === '2');
const intentParsed = JSON.parse(intentMsg.contents);

const raw = await (await fetch(`${MIRROR}/api/v1/contracts/results/${ev.repayHash}`)).json();

const client = Client.forName('testnet');
client.setOperator(AGENT_ID, PrivateKey.fromStringECDSA(readFileSync('/workspace/.secrets/bound-agent.key', 'utf8').trim()));

const outcome = buildOutcome({
  intent: intentParsed,
  tx: { hash: ev.repayHash, amount: String(raw.amount), repaid: { borrower: intentParsed.borrower, amount: String(raw.amount) }, debtAfter: (BigInt(intentParsed.amount) >= 0n ? (100000000n - BigInt(raw.amount)) : 0n).toString() },
  observedAt: new Date().toISOString(),
});
const txo = await new TopicMessageSubmitTransaction().setTopicId(TOPIC).setMessage(JSON.stringify(outcome)).setMaxTransactionFee(new Hbar(0.1)).execute(client);
await txo.getReceipt(client);
console.log('submitted', String(txo.transactionId));

let ok = false, seq = null, at = null;
for (let i = 0; i < 20; i += 1) {
  const all = await readTopicMessages(TOPIC);
  const c = verifyOutcomeRecord({ outcome, intentRecord: { record: intentMsg, parsed: intentParsed }, repayAt: BigInt('1796466977087045629'), records: all, topicId: TOPIC, payer: AGENT_ID });
  if (c.ok) { ok = true; seq = c.record.sequence; at = c.record.consensusTimestamp; break; }
  await new Promise((r) => setTimeout(r, 2000));
}
console.log('verified', ok, 'seq', seq, 'at', at);
ev.outcomeSeq = seq; ev.outcomeAt = at; ev.outcomeDigest = outcome.digest;
writeFileSync(new URL('../evidence/live-hcs-run2.json', import.meta.url), JSON.stringify(ev, null, 2));
