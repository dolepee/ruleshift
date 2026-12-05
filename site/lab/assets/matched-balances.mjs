// Public readback for the isolated matched-loan testnet market. No signer or secret.
const RPC='https://testnet.hashio.io/api';
const MIRROR='https://testnet.mirrornode.hedera.com/api/v1';
const market='0x7cc6284198c5675398030a126ca254230d6773a9';
const borrowers=['0xC30Ad53df37484Ca0d60cbBcE2638ce836d57076','0x60Be05D191D54397d5C949CA5D8FAcaA37AA99DA'];
const beforeBlock=43973007, afterBlock=43973354;
const activation='0xedee08b092eb7f1da9565cc98456d678aaa4a38c021455181db299c51f9a73cb';
const units=10n**18n;
const format=n=>(n/units)+'.'+String(n%units).padStart(18,'0').slice(0,6);
function check(ok,message){if(!ok)throw new Error(message)}
function words(data,count){
  check(typeof data==='string'&&new RegExp('^0x[0-9a-f]{'+(count*64)+'}$','i').test(data),'Invalid response from Hedera RPC');
  return data.slice(2).match(/.{64}/g).map(v=>BigInt('0x'+v));
}
export async function verifyMatchedBalances(fetcher=fetch){
  let id=0;
  const json=async(url,options,timeout)=>{
    let res;
    try{res=await fetcher(url,{...options,signal:AbortSignal.timeout(timeout)});}
    catch(e){throw Object.assign(new Error('Hedera read unavailable',{cause:e}),{retryable:true});}
    if(!res.ok)throw Object.assign(new Error('Hedera read returned HTTP '+res.status),{retryable:[408,429,502,503,504].includes(res.status)||res.status>=500});
    return res.json();
  };
  const post=(url,body,timeout)=>json(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)},timeout);
  const rpc=async(method,params)=>{
    const requestId=++id, body=await post(RPC,{jsonrpc:'2.0',id:requestId,method,params},9000);
    check(body.id===requestId&&!body.error&&typeof body.result==='string','Historical block read unavailable');
    return body.result;
  };
  let rpcChain;
  const readCall=async(data,block)=>{
    try {
      const body=await post(MIRROR+'/contracts/call',{to:market,data,block:String(block),estimate:false},4500);
      return body.result;
    } catch(e) {
      if(!e.retryable)throw e;
      rpcChain??=rpc('eth_chainId',[]).then(chain=>check(chain==='0x128','Unexpected Hedera network'));
      await rpcChain;
      return rpc('eth_call',[{to:market,data},'0x'+block.toString(16)]);
    }
  };
  const receiptURL=MIRROR+'/contracts/results/'+activation;
  const receipt=await json(receiptURL,{},4500).catch(e=>{if(!e.retryable)throw e;return json(receiptURL,{},9000);});
  check(receipt.hash?.toLowerCase()===activation&&receipt.to?.toLowerCase()===market&&receipt.contract_id==='0.0.11749944'&&receipt.result==='SUCCESS'&&Number(receipt.block_number)===afterBlock,'Activation record did not match the historical block');
  const read=async(block)=>{
    const call=data=>readCall(data,block);
    const arg=a=>a.slice(2).toLowerCase().padStart(64,'0');
    const [lt,...accounts]=await Promise.all([call('0xe4864731'),...borrowers.map(a=>Promise.all([call('0x55f57510'+arg(a)),call('0x6ad9f9df'+arg(a))]))]);
    return {lt:words(lt,1)[0],positions:accounts.map(([pos,hf])=>{const [collateral,debt]=words(pos,2);return {collateral,debt,health:words(hf,1)[0]}})};
  };
  const before=await read(beforeBlock), after=await read(afterBlock);
  const [startA,startB]=before.positions,[protectedLoan,controlLoan]=after.positions;
  check(before.lt===7200n&&after.lt===6800n,'Thresholds do not match 72% and 68% at the pinned blocks');
  check(startA.collateral===144930000n&&startB.collateral===startA.collateral&&startA.debt===100000000n&&startB.debt===startA.debt,'Starting loans do not match');
  check(protectedLoan.collateral===startA.collateral&&controlLoan.collateral===startB.collateral&&protectedLoan.debt===96620000n&&controlLoan.debt===startB.debt,'Historical balances do not match the recorded outcome');
  for(const s of [before,after])for(const p of s.positions)check(p.health===p.collateral*s.lt*units/(p.debt*10000n),'Returned health factor does not reconcile with the position');
  check(protectedLoan.health>=units&&controlLoan.health<units,'The positions did not end on opposite sides of the liquidation line');
  return {market,borrowers,beforeBlock,afterBlock,startHealth:format(startA.health),protectedHealth:format(protectedLoan.health),untouchedHealth:format(controlLoan.health),protectedDebtTinybars:protectedLoan.debt.toString(),untouchedDebtTinybars:controlLoan.debt.toString()};
}
