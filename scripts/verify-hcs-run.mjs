// Read-only re-verification of the live HCS run. No key, no send.
// Usage: node scripts/verify-hcs-run.mjs
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { readTopicMessages } from '../src/hcs-adapter.mjs';
import { verifyRepayment, verifyOutcomeRecord, checkActivation, verifyFullOrder } from '../src/proof.mjs';

const MIRROR = 'https://testnet.mirrornode.hedera.com';
const MARKET = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const MARKET_ID = '0.0.11729190';
const AGENT_ID = '0.0.11726086';
const TOPIC = '0.0.11743470';
const LT_KEY = ethers.id('liquidationThresholdBps');
const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);
const ev = JSON.parse(readFileSync(new URL('../evidence/live-hcs-run2.json', import.meta.url), 'utf8'));

const raw = await (await fetch(`${MIRROR}/api/v1/contracts/results/${ev.repayHash}`)).json();
const fp = raw.function_parameters?.startsWith('0x') ? raw.function_parameters : '0x' + raw.function_parameters;
const dec = iface.parseTransaction({ data: fp });
const rep = (raw.logs ?? []).map((l) => { try { return { p: iface.parseLog({ topics: l.topics, data: l.data?.startsWith('0x') ? l.data : '0x' + l.data }), contract_id: l.contract_id }; } catch { return null; } }).find((x) => x?.p?.name === 'Repaid');

const repay = verifyRepayment({
  record: { hash: ev.repayHash, functionName: dec.name, result: raw.result, to: raw.to, contract_id: raw.contract_id, timestamp: raw.timestamp, amount: String(raw.amount),
    calldata: { borrower: dec.args[0], key: dec.args[1], expectedDebt: String(dec.args[2]), expectedValue: String(dec.args[3]), expectedEta: String(dec.args[4]) },
    log: { contract_id: rep?.contract_id, borrower: rep?.p.args.borrower, amount: String(rep?.p.args.amount) },
    debtAfter: (BigInt(dec.args[2]) - BigInt(raw.amount)).toString() },
  expected: { hash: ev.repayHash, contractId: MARKET_ID, contractEvm: MARKET, borrower: ev.borrower, key: LT_KEY, value: ev.proposal.value, eta: ev.proposal.eta, debt: '100000000', amount: '3380000', cap: '5000000' },
});

const recs = await readTopicMessages(TOPIC);
const intentMsg = recs.find((r) => r.sequence === String(ev.intentSeq));
const outcomeMsg = recs.find((r) => r.sequence === String(ev.outcomeSeq));
const intentParsed = JSON.parse(intentMsg.contents);
const outcomeParsed = JSON.parse(outcomeMsg.contents);
const outcome = verifyOutcomeRecord({ outcome: outcomeParsed, intentRecord: { record: intentMsg, parsed: intentParsed }, repayAt: repay.at, records: recs, topicId: TOPIC, payer: AGENT_ID });

const actRaw = await (await fetch(`${MIRROR}/api/v1/contracts/results/${ev.activationHash}`)).json();
const actLog = (actRaw.logs ?? []).map((l) => { try { return { p: iface.parseLog({ topics: l.topics, data: l.data?.startsWith('0x') ? l.data : '0x' + l.data }), contract_id: l.contract_id }; } catch { return null; } }).find((x) => x?.p?.name === 'Activated');
const act = checkActivation({ record: { hash: ev.activationHash, result: actRaw.result, to: actRaw.to, contract_id: actRaw.contract_id, timestamp: actRaw.timestamp, log: { contract_id: actLog?.contract_id, key: actLog?.p.args.key, value: String(actLog?.p.args.value) },
    calldata: (() => { const f = actRaw.function_parameters?.startsWith('0x') ? actRaw.function_parameters : '0x' + actRaw.function_parameters; try { const d = iface.parseTransaction({ data: f }); return { key: d.args[0] }; } catch { return {}; } })(),
    functionName: (() => { const f = actRaw.function_parameters?.startsWith('0x') ? actRaw.function_parameters : '0x' + actRaw.function_parameters; try { return iface.parseTransaction({ data: f }).name; } catch { return null; } })(),
  }, repayAt: repay.at, contractEvm: MARKET, contractId: MARKET_ID, key: LT_KEY, value: ev.proposal.value });

const proposeRaw = await (await fetch(`${MIRROR}/api/v1/contracts/results/${JSON.parse(readFileSync(new URL('../evidence/live-hcs-run2.json', import.meta.url), 'utf8')).steps.find((s) => s.name === 'propose').txId}`)).json();
const order = verifyFullOrder({ proposalAt: proposeRaw.timestamp, intentAt: intentMsg.consensusTimestamp, repayAt: raw.timestamp, outcomeAt: outcomeMsg.consensusTimestamp, activationAt: actRaw.timestamp });

console.log(JSON.stringify({
  topic: TOPIC, intentSeq: intentMsg.sequence, outcomeSeq: outcomeMsg.sequence,
  repay: { ok: repay.ok, failures: repay.failures, at: raw.timestamp, amount: String(raw.amount) },
  outcome: { ok: outcome.ok, failures: outcome.failures },
  activation: { ok: act.ok, failures: act.failures, at: actRaw.timestamp },
  order, allOk: repay.ok && outcome.ok && act.ok && order.ok,
}, null, 1));
