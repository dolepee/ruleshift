import { verifyMatchedBalances } from './matched-balances.mjs';
const button=document.getElementById('verify-combined-balances'), status=document.getElementById('combined-balance-status');
button.addEventListener('click',async()=>{
  button.disabled=true;status.dataset.state='checking';status.textContent='Reading both loans at their original Hedera blocks…';
  try{
    const r=await verifyMatchedBalances();
    status.dataset.state='pass';
    status.textContent='Verified at block '+r.afterBlock+': protected '+r.protectedHealth+' · untouched '+r.untouchedHealth+'. Both started at '+r.startHealth+' at block '+r.beforeBlock+'. No transaction sent.';
  }catch(e){
    status.dataset.state='error';
    status.textContent=e.message+'. No verified result is shown. Retry the read or inspect the public links.';
  }finally{button.disabled=false}
});
