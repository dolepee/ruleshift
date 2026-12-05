import { readFileSync, writeFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { Client, TopicMessageSubmitTransaction, PrivateKey, Hbar } from '@hashgraph/sdk';
import { buildOutcome } from '../src/hcs-intent.mjs';
import { readTopicMessages } from '../src/hcs-adapter.mjs';
import { verifyRepayment, verifyOutcomeRecord, checkActivation, verifyFullOrder } from '../src/proof.mjs';

const MIRROR='https://testnet.mirrornode.hedera.com', MARKET='0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const MARKET_ID='0.0.11729190', AGENT_ID='0.0.11726086', TOPIC='0.0.11743470';
const LT_KEY=ethers.id('liquidationThresholdBps');
const art=JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json',import.meta.url),'utf8'));
const iface=new ethers.Interface(art.abi);
const provider=new ethers.JsonRpcProvider('https://testnet.hashio.io/api');
const owner=new ethers.Wallet(readFileSync('/workspace/.secrets/bound2.key','utf8').trim(),provider);
const mOwner=new ethers.Contract(MARKET,art.abi,owner);
const client=Client.forName('testnet');
client.setOperator(AGENT_ID,PrivateKey.fromStringECDSA(readFileSync('/workspace/.secrets/bound-agent.key','utf8').trim()));

const ev=JSON.parse(readFileSync(new URL('../evidence/live-hcs-run2.json',import.meta.url),'utf8'));
const repayHash='0x804199da15a1ba72d70287fe510fd339d53750c256ce52fa7914ed8340d5bd0b';
const borrower=ev.borrower, queue=ev.proposal;
const raw=await (await fetch(`${MIRROR}/api/v1/contracts/results/${repayHash}`)).json();
const fp=raw.function_parameters?.startsWith('0x')?raw.function_parameters:'0x'+raw.function_parameters;
const dec=iface.parseTransaction({data:fp});
const rep=(raw.logs??[]).map(l=>{try{return{parsed:iface.parseLog({topics:l.topics,data:l.data?.startsWith('0x')?l.data:'0x'+l.data}),contract_id:l.contract_id};}catch{return null;}}).find(l=>l?.parsed?.name==='Repaid');

const proof=verifyRepayment({
  record:{hash:repayHash,functionName:dec.name,result:raw.result,to:raw.to,contract_id:raw.contract_id,timestamp:raw.timestamp,amount:String(raw.amount),
    calldata:{borrower:dec.args[0],key:dec.args[1],expectedDebt:String(dec.args[2]),expectedValue:String(dec.args[3]),expectedEta:String(dec.args[4])},
    log:{contract_id:rep?.contract_id,borrower:rep?.parsed.args.borrower,amount:String(rep?.parsed.args.amount)},
    debtAfter:(100000000n-BigInt(raw.amount)).toString()},
  expected:{hash:repayHash,contractId:MARKET_ID,contractEvm:MARKET,borrower,key:LT_KEY,value:queue.value,eta:queue.eta,debt:'100000000',amount:'3380000',cap:'5000000'}});
console.log('repayment',proof.ok,JSON.stringify(proof.failures));
if(!proof.ok) process.exit(1);

let recs=await readTopicMessages(TOPIC);
let outcomeMsg=[...recs].reverse().find(r=>{try{return JSON.parse(r.contents).kind==='OUTCOME';}catch{return false;}});
const outcomeParsed=JSON.parse(outcomeMsg.contents);
const intentMsg=recs.find(r=>{try{return JSON.parse(r.contents).digest===outcomeParsed.intentDigest;}catch{return false;}});
const intentParsed=JSON.parse(intentMsg.contents);
const found={ok:true,record:intentMsg,parsed:intentParsed};
let oc=verifyOutcomeRecord({outcome:outcomeParsed,intentRecord:found,repayAt:proof.at,records:recs,topicId:TOPIC,payer:AGENT_ID});
let finalRec=oc.record, finalParsed=outcomeParsed;
if(!oc.ok){
  const corrected=buildOutcome({intent:intentParsed,tx:{hash:repayHash,amount:String(raw.amount),repaid:{borrower,amount:String(rep.parsed.args.amount)},debtAfter:(100000000n-BigInt(raw.amount)).toString()},observedAt:new Date().toISOString()});
  const tx=await new TopicMessageSubmitTransaction().setTopicId(TOPIC).setMessage(JSON.stringify(corrected)).setMaxTransactionFee(new Hbar(0.1)).execute(client);
  await tx.getReceipt(client);
  for(let i=0;i<20;i+=1){recs=await readTopicMessages(TOPIC);const c=verifyOutcomeRecord({outcome:corrected,intentRecord:found,repayAt:proof.at,records:recs,topicId:TOPIC,payer:AGENT_ID});if(c.ok){finalRec=c.record;finalParsed=corrected;oc=c;break;}await new Promise(r=>setTimeout(r,2000));}
}
console.log('outcome',oc.ok,JSON.stringify(oc.failures));

const eta=Number(ev.eta); const waitMs=eta*1000-Date.now()+15000;
if(waitMs>0){console.log('waiting',Math.round(waitMs/1000));await new Promise(r=>setTimeout(r,waitMs));}
const actTx=await mOwner.activate(LT_KEY,{gasLimit:60000n,gasPrice:2000000000000n});
await actTx.wait();
const as=await (await fetch(`${MIRROR}/api/v1/contracts/results/${actTx.hash}`)).json();
const act=checkActivation({record:{hash:actTx.hash,result:as.result,to:as.to,contract_id:as.contract_id,timestamp:as.timestamp},repayAt:proof.at,contractEvm:MARKET,contractId:MARKET_ID,key:LT_KEY,value:queue.value});
console.log('activation',act.ok,JSON.stringify(act.failures));

const proposeStep=ev.steps.find(s=>s.name==='propose');
const proposeRes=await (await fetch(`${MIRROR}/api/v1/contracts/results/${proposeStep.txId}`)).json();
const order=verifyFullOrder({proposalAt:proposeRes.timestamp,intentAt:intentMsg.consensusTimestamp,repayAt:raw.timestamp,outcomeAt:finalRec.consensusTimestamp,activationAt:as.timestamp});
console.log('order',JSON.stringify(order));

ev.repayHash=repayHash;ev.repayAt=raw.timestamp;ev.amount=String(raw.amount);
ev.intentSeq=intentMsg.sequence;ev.intentAt=intentMsg.consensusTimestamp;
ev.outcomeSeq=finalRec.sequence;ev.outcomeAt=finalRec.consensusTimestamp;
ev.activationHash=actTx.hash;ev.activationAt=as.timestamp;ev.order=order;ev.proof=proof.ok;
writeFileSync(new URL('../evidence/live-hcs-run2.json',import.meta.url),JSON.stringify(ev,null,2));
console.log('DONE',JSON.stringify({topic:TOPIC,intentSeq:ev.intentSeq,outcomeSeq:ev.outcomeSeq,repayHash,activationHash:actTx.hash,order:order.ok}));
