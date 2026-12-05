import { readMarket, percent } from './market.mjs';
import { isFreshMarket } from './check-policy.mjs';

let snapshot=null, expiry=0;
export function paintMarketStatus(state) {
  snapshot=state;
  clearTimeout(expiry);
  const byId=id=>document.getElementById(id), status=byId('market-status');
  if(!status) return;
  const fresh=isFreshMarket(state);
  status.dataset.live=fresh?'yes':state?'stale':'no';
  status.textContent=fresh?'Hedera testnet · Read only':state?'Hedera testnet · Stale block':'Hedera testnet · Unavailable';
  const q=state?.thresholdQueue;
  byId('market-active').textContent=state?percent(state.active):'—';
  byId('market-queued').textContent=q?(q.used?'Used':q.queued?percent(q.value):'None'):'—';
  byId('market-block').textContent=state?'#'+state.block:'—';
  byId('market-refresh').hidden=fresh;
  if(fresh) expiry=setTimeout(()=>paintMarketStatus(snapshot),(state.timestamp+301)*1000-Date.now());
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&snapshot)paintMarketStatus(snapshot)});
if(!document.getElementById('notice-form')){
  const button=document.getElementById('market-refresh');
  const refresh=async()=>{button.disabled=true;try{paintMarketStatus(await readMarket())}catch{paintMarketStatus(null)}finally{button.disabled=false}};
  button.addEventListener('click',refresh);refresh();
}
