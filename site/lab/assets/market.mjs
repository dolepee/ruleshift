export const marketAddress = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const keys = {
  liquidationThresholdBps: '0aaa3eabdcb1dd2fa2842ba987f9e74f6074865609d82a57a242d9610daddcfc',
  originationLtv: 'b1a3ca354b0e68f4c28dd8dcd4961f06fdc8643ac3c1e4eab532783efd77b0b5',
  borrowCap: 'cec723f9fbde52ce895e2dc35ea3c6d14c9e1de94ef0a9e37f9d251de1a78175'
};
export const percent = n => (Number(n) / 100).toFixed(2) + '%';
export function parseNotice(text) {
  if (!/\bHBAR\b/i.test(text) || /\b(?:does not|did not|will not|won’t|won't|no change|Aave|Bonzo|Compound|Morpho|ETH|WBTC|USDC|USDT|SOL|DAI)\b/i.test(text)
      || (text.match(/0x[0-9a-f]{40}/gi) ?? []).some(a=>a.toLowerCase()!==marketAddress)) return null;
  const lt=text.match(/\bliquidation\s+threshold\b/i);
  const orig=text.match(/\borigination\s+(?:ltv|loan[- ]to[- ]value|limit)\b|\b(?:new|fresh)\s+(?:loans?|positions?|borrowing)\b[^.!?]{0,90}\b(?:ltv|loan[- ]to[- ]value|limit)\b/i);
  if(Boolean(lt)===Boolean(orig)) return null;
  const clause = text.slice((lt??orig).index).split(/[!?\n]|\.(?!\d)/)[0];
  const values = [...clause.matchAll(/(?<![\d.])(-?\d{1,4})(?:\.(\d{1,2}))?\s*(?:%|per\s*cent\b|percent\b)/gi)];
  const to=values.filter(m=>/\bto\s*$/i.test(clause.slice(0,m.index)));
  const pick=to.length===1?to[0]:values.length===1?values[0]:null;
  if(!pick||values.length>2||(values.length>1&&!/\bfrom\b/i.test(clause)))return null;
  const n=Number(pick[1])*100+Number((pick[2]??'').padEnd(2,'0'));
  if(pick[1].startsWith('-')||n<1||n>10000)return null;
  return {parameter:lt?'liquidationThresholdBps':'originationLtv',newValue:String(n),sourcePassage:clause};
}
let rpcId=0;
export async function readMarket(parameter='liquidationThresholdBps',{fetcher=fetch,now=Date.now}={}) {
  if (!Object.hasOwn(keys,parameter)) throw Error('Unsupported rule');
  const signal=AbortSignal.timeout(7500);
  const rpc=async(method,params)=>{
    const res=await fetcher('https://testnet.hashio.io/api',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++rpcId,method,params}),signal});
    if(!res.ok)throw Error('RPC unavailable');
    const j=await res.json(); if(j.error||j.result==null)throw Error('RPC result');return j.result;
  };
  const [chain,reply]=await Promise.all([rpc('eth_chainId',[]),fetcher('https://testnet.mirrornode.hedera.com/api/v1/blocks?limit=1&order=desc',{signal})]);
  if(BigInt(chain)!==296n||!reply.ok)throw Error('Wrong network or missing block');
  const b=(await reply.json()).blocks?.[0], secs=Number(String(b?.timestamp?.from??'').split('.')[0]), n=Math.floor(now()/1000);
  if(!Number.isSafeInteger(b?.number)||b.number<=0||!secs||n-secs>300||secs-n>30)throw Error('Stale or invalid block');
  const call=data=>rpc('eth_call',[{to:marketAddress,data},'0x'+b.number.toString(16)]);
  const [active,lt,q]=await Promise.all([call('0xe4864731'),call('0x32ed5b12'+keys.liquidationThresholdBps),parameter==='liquidationThresholdBps'?null:call('0x32ed5b12'+keys[parameter])]);
  if(!/^0x[a-f0-9]{64}$/i.test(active)||BigInt(active)>10000n)throw Error('Invalid active threshold');
  const decode=raw=>{
    if(!/^0x[a-f0-9]{256}$/i.test(raw))throw Error('Invalid queue');
    const [value,eta,queued,used]=raw.slice(2).match(/.{64}/g).map(x=>BigInt('0x'+x));
    if(queued>1n||used>1n||eta>BigInt(Number.MAX_SAFE_INTEGER))throw Error('Invalid queue flags');
    return{value:String(value),eta:Number(eta),queued:queued===1n,used:used===1n};
  };
  const thresholdQueue=decode(lt),queue=q?decode(q):thresholdQueue;
  if(BigInt(thresholdQueue.value)>10000n||(parameter==='originationLtv'&&BigInt(queue.value)>10000n))throw Error('Invalid queued percentage');
  return {block:b.number,timestamp:secs,active:Number(BigInt(active)),thresholdQueue,queue};
}
export function verifyRule(extracted,state) {
  const {parameter,newValue,effectiveTime}=extracted,{queue,active}=state,n=String(newValue);
  if(queue.used)return 'used';
  if(parameter==='liquidationThresholdBps'&&Number(n)===active)return 'active';
  if(!queue.queued)return 'absent';
  if(queue.value!==n)return 'mismatch';
  if(effectiveTime!=null && Date.parse(effectiveTime)/1000!==queue.eta)return 'timing';
  return parameter==='liquidationThresholdBps'?'match':'hold';
}
