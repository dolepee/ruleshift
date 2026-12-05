import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNotice, verifyRule, readMarket } from '../site/lab/assets/market.mjs';

test('local rules extract one exact HBAR threshold including decimals',()=>{
 const text='For the RuleShift HBAR market, the liquidation threshold for existing loans is changing from 66.90% to 69.00%.';
 const x=parseNotice(text);
 assert.equal(x.newValue,'6900');
 assert(text.includes(x.sourcePassage));
 assert.equal(parseNotice('Bonzo HBAR liquidation threshold moves to 69%.'),null);
 assert.equal(parseNotice('HBAR liquidation threshold moves to -0.1%.'),null);
 assert.equal(parseNotice('HBAR liquidation threshold 67% or 69%.'),null);
});

test('contradictions, absent queue, used entries, timing and new-loan rules are separate',()=>{
 const x={parameter:'liquidationThresholdBps',newValue:'6900'};
 const state={active:6690,queue:{queued:true,used:false,value:'6900',eta:1800000000}};
 assert.equal(verifyRule(x,state),'match');
 assert.equal(verifyRule({...x,newValue:'6800'},state),'mismatch');
 assert.equal(verifyRule({...x,effectiveTime:'2025-01-01'},state),'timing');
 assert.equal(verifyRule(x,{...state,active:6900}),'active');
 assert.equal(verifyRule(x,{...state,queue:{...state.queue,queued:false}}),'absent');
 assert.equal(verifyRule(x,{...state,queue:{...state.queue,used:true}}),'used');
 assert.equal(verifyRule({...x,parameter:'originationLtv'},state),'hold');
});
test('live header and queue calls pin the same fresh testnet block',async()=>{
 const now=()=>1800000010000, block=43973162, word=n=>BigInt(n).toString(16).padStart(64,'0');
 const calls=[];
 const fake=async(url,options)=>{
  if(!options.body)return Response.json({blocks:[{number:block,timestamp:{from:'1800000000.010'}}]});
  const req=JSON.parse(options.body);
  if(req.method==='eth_chainId')return Response.json({result:'0x128'});
  calls.push(req.params[1]);
  const active=req.params[0].data==='0xe4864731';
  return Response.json({result:'0x'+(active?word(6690):[6900,1800000015,1,0].map(word).join(''))});
 };
 const s=await readMarket('liquidationThresholdBps',{fetcher:fake,now});
 assert.equal(s.active,6690);assert.equal(s.queue.value,'6900');
 assert.deepEqual(calls,Array(2).fill('0x'+block.toString(16)));
 await assert.rejects(readMarket('liquidationThresholdBps',{fetcher:fake,now:()=>1800000600000}),/Stale/);
});
