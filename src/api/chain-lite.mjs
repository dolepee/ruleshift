const SELECTOR='32ed5b12';
const KEYS={
liquidationThresholdBps:'0x0aaa3eabdcb1dd2fa2842ba987f9e74f6074865609d82a57a242d9610daddcfc',
originationLtv:'0xb1a3ca354b0e68f4c28dd8dcd4961f06fdc8643ac3c1e4eab532783efd77b0b5',
borrowCap:'0xcec723f9fbde52ce895e2dc35ea3c6d14c9e1de94ef0a9e37f9d251de1a78175',
};
export function readChain({rpcUrl,mirror,market,fetchImpl=fetch}) {
 if(!/^0x[a-f0-9]{40}$/i.test(market))throw new Error('Invalid market address');
 async function rpc(method,params,signal){
  const r=await fetchImpl(rpcUrl,{method:'POST',redirect:'manual',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal});
  if(!r.ok)throw new Error('RPC status');
  const j=await r.json(); if(j.error||typeof j.result!=='string')throw new Error('RPC result'); return j.result;
 }
 return {async read({parameter,memoEffectiveTime},signal){
  if(!Object.hasOwn(KEYS,parameter))return {status:'REFUSED',reason:'UNSUPPORTED_PARAMETER'};
  const key=KEYS[parameter];const [id,resp]=await Promise.all([rpc('eth_chainId',[],signal),fetchImpl(mirror+'/api/v1/blocks?limit=1&order=desc',{signal,redirect:'manual'})]);
  if(BigInt(id)!==296n)return {status:'REFUSED',reason:'CHAIN_NOT_TESTNET'};
  if(!resp.ok)throw new Error('Mirror status');
  const b=(await resp.json()).blocks?.[0]; if(!Number.isSafeInteger(b?.number)||b.number<=0)throw new Error('Mirror block');
  const n=Math.floor(Date.now()/1000), secs=Number(String(b.timestamp?.from??'0').split('.')[0]);
  const block=b.number, blockTimestamp=b.timestamp?.from;
  if(!secs||n-secs>300||secs-n>30)return {status:'REFUSED',reason:'BLOCK_STALE',block,blockTimestamp};
  const raw=await rpc('eth_call',[{to:market,data:'0x'+SELECTOR+key.slice(2)},'0x'+block.toString(16)],signal);
  if(!/^0x[a-f0-9]{256}$/i.test(raw))throw new Error('Unexpected ABI result');
  const [value,eta,queued,used]=raw.slice(2).match(/.{64}/g).map(x=>BigInt('0x'+x));
  if(queued>1n||used>1n)throw new Error('Unexpected ABI flags');
  if(used)return {status:'REFUSED',reason:'QUEUE_USED',block,blockTimestamp};
  if(memoEffectiveTime!=null){const m=Date.parse(memoEffectiveTime)/1000;if(!Number.isFinite(m)||m!==Number(eta))return {status:'REFUSED',reason:'ETA_MISMATCH',block,blockTimestamp};}
  return {status:'OK',key,value:String(value),eta:String(eta),queued:queued===1n,used:false,pastEta:queued===1n&&eta!==0n&&BigInt(n)>=eta,block,blockTimestamp};
 }};
}
