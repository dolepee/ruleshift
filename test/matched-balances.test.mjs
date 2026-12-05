import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyMatchedBalances } from '../site/lab/assets/matched-balances.mjs';
const word=n=>BigInt(n).toString(16).padStart(64,'0');
const activation='0xedee08b092eb7f1da9565cc98456d678aaa4a38c021455181db299c51f9a73cb';
const market='0x7cc6284198c5675398030a126ca254230d6773a9';
function fixtures({wrongPostBlock=false,wrongHealth=false,mirrorBusy=false,wrongChain=false,receiptBusy=false}={},reads=[]){
  let receipts=0;
  return async(url,options)=>{
    if(url.endsWith(activation)){
      if(receiptBusy&&receipts++===0)return new Response(null,{status:503});
      return Response.json({hash:activation,to:market,contract_id:'0.0.11749944',result:'SUCCESS',block_number:wrongPostBlock?43973355:43973354});
    }
    const q=JSON.parse(options.body), mirror=url.endsWith('/contracts/call');
    if(mirror&&mirrorBusy)return new Response(null,{status:429});
    if(!mirror){
      assert.equal(url,'https://testnet.hashio.io/api');
      if(q.method==='eth_chainId'){reads.push('chain');return Response.json({id:q.id,result:wrongChain?'0x127':'0x128'});}
      assert.equal(q.method,'eth_call');
    } else assert.equal(q.estimate,false);
    const [{to,data},block]=mirror?[q,q.block]:q.params;assert.equal(to,market);
    assert.ok([43973354,43973007].includes(Number(block)));
    reads.push([mirror?'mirror':'rpc',Number(block)]);
    const late=Number(block)===43973354, isA=data.endsWith('c30ad53df37484ca0d60cbbce2638ce836d57076');
    const lt=late?6800n:7200n, collateral=144930000n, debt=late&&isA?96620000n:100000000n;
    const result=data==='0xe4864731'?word(lt):data.startsWith('0x55f57510')?word(collateral)+word(debt):word(wrongHealth?0n:collateral*lt*10n**18n/(debt*10000n));
    return Response.json({...(!mirror?{id:q.id}:{}),result:'0x'+result});
  };
}
test('verifies both matched loan balances using only pinned Hedera calls',async()=>{
 const r=await verifyMatchedBalances(fixtures());
 assert.deepEqual([r.startHealth,r.protectedHealth,r.untouchedHealth],['1.043496','1.020000','0.985524']);
});
test('refuses a different activation block or mismatching health arithmetic',async()=>{
 await assert.rejects(verifyMatchedBalances(fixtures({wrongPostBlock:true})),/Activation record/);
 await assert.rejects(verifyMatchedBalances(fixtures({wrongHealth:true})),/reconcile/);
});

test('uses the same historical blocks through the RPC fallback and checks the network once',async()=>{
 const reads=[];
 const r=await verifyMatchedBalances(fixtures({mirrorBusy:true,receiptBusy:true},reads));
 assert.equal(r.protectedHealth,'1.020000');
 assert.equal(reads.filter(x=>x==='chain').length,1);
 assert.equal(reads.filter(x=>Array.isArray(x)&&x[0]==='rpc').length,10);
 await assert.rejects(verifyMatchedBalances(fixtures({mirrorBusy:true,wrongChain:true})),/Unexpected Hedera network/);
});
test('does not ask another provider to override inconsistent balances',async()=>{
 const reads=[];
 await assert.rejects(verifyMatchedBalances(fixtures({wrongHealth:true},reads)),/reconcile/);
 assert.equal(reads.some(x=>x==='chain'||x[0]==='rpc'),false);
});
