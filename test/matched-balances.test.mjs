import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyMatchedBalances } from '../site/lab/assets/matched-balances.mjs';
const word=n=>BigInt(n).toString(16).padStart(64,'0');
const activation='0xedee08b092eb7f1da9565cc98456d678aaa4a38c021455181db299c51f9a73cb';
const market='0x7cc6284198c5675398030a126ca254230d6773a9';
function fixtures({wrongPostBlock=false, wrongHealth=false}={}){
  return async(url, options)=>{
    if(url.endsWith(activation))return Response.json({hash:activation,to:market,contract_id:'0.0.11749944',result:'SUCCESS',block_number:wrongPostBlock?43973355:43973354});
    assert.equal(url,'https://testnet.hashio.io/api');
    const {id,method,params}=JSON.parse(options.body);
    if(method==='eth_chainId')return Response.json({id,result:'0x128'});
    assert.equal(method,'eth_call');
    const [{to,data}, block]=params;assert.equal(to,market);
    assert.ok([43973354,43973007].includes(Number(block)));
    const late=Number(block)===43973354, isA=data.endsWith('c30ad53df37484ca0d60cbbce2638ce836d57076');
    const lt=late?6800n:7200n, collateral=144930000n, debt=late&&isA?96620000n:100000000n;
    const result=data==='0xe4864731'?word(lt):data.startsWith('0x55f57510')?word(collateral)+word(debt):word(wrongHealth?0n:collateral*lt*10n**18n/(debt*10000n));
    return Response.json({id,result:'0x'+result});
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
