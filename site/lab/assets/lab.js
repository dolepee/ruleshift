'use strict';
const sel=id=>document.getElementById(id), mode=document.body.dataset.mode, form=sel('lab-form'), status=sel('status'), detail=sel('detail'), submit=form.querySelector('button[type=submit]');
const compareCases={
 'cap-short':{collateral:'144930000',debt:'100000000',nextLtBps:6200,targetHfBps:10200,capTinybars:'5000000',walletCollateralTinybars:'25000000'},
 'already-safe':{collateral:'170000000',debt:'100000000',nextLtBps:6800,targetHfBps:10200,capTinybars:'5000000',walletCollateralTinybars:'25000000'},
 'no-feasible-action':{collateral:'144930000',debt:'100000000',nextLtBps:6200,targetHfBps:10200,capTinybars:'5000000',walletCollateralTinybars:'1000000'}
};
function add(tag, value, target=detail){const el=document.createElement(tag);el.textContent=String(value);target.append(el);return el}
function facts(entries){const list=document.createElement('dl');for(const [label,v] of entries)if(v!==undefined&&v!==null&&v!==''){add('dt',label,list);add('dd',v,list)}if(list.childNodes.length)detail.append(list)}
function bounded(v){return typeof v==='string'?v.slice(0,800):undefined}
function parseModel(data,notice){const x=data.result??data, passage=bounded(x.sourcePassage??x.extraction?.sourcePassage);
 if(passage&&!notice.includes(passage))throw Error('The returned quote does not match the submitted notice.');
 const v=bounded(x.decision?.verdict??x.verdict??x.status), model=bounded(x.model?.label??x.model), chain=x.verification??x.chain??x.onchain??{}, block=chain.block??chain.blockNumber??x.block;
 if(!v)throw Error('The analyzer returned an incomplete result.');
 return {v,model,passage,block,verification:bounded(chain.status),reason:bounded(x.decision?.reason??x.reason??x.message),parameter:bounded(x.parameter??x.extraction?.parameter),value:x.value??x.extraction?.newValue,queuedValue:chain.queue?.value};
}
function hbar(s){if(!/^\d{1,24}$/.test(String(s??'')))return undefined;const n=BigInt(s), f=(n%100000000n).toString().padStart(8,'0').replace(/0+$/,'');return String(n/100000000n)+(f?'.'+f:'')+' test HBAR'}
function health(s){return /^\d{1,12}$/.test(String(s??''))?(Number(s)/10000).toFixed(4):undefined}
function paintModel(data,notice){
 const x=parseModel(data,notice), percent=x.parameter==='liquidationThresholdBps'||x.parameter==='originationLtv';
 const label=v=>v!=null&&percent&&/^\d+$/.test(String(v))?Number(v)/100+'%':v;
 const reason=x.reason==='QUEUE_MISMATCH'?'The notice and the Hedera queue name different values. RuleShift will not act.':x.reason;
 status.textContent=x.v.replaceAll('_',' ');
 facts([['Reason',reason],['Exact notice quote',x.passage],['Proposed value',label(x.value)],['Value queued on Hedera',label(x.queuedValue)],['Queue verification',x.verification],['Hedera block',x.block],['Model',x.model]]);
}
function projectedHealth(inputs,amount,kind){
 if(![inputs?.collateral,inputs?.debt,inputs?.nextLtBps,amount].every(v=>/^\d{1,24}$/.test(String(v??''))))return undefined;
 const c=BigInt(inputs.collateral),d=BigInt(inputs.debt),lt=BigInt(inputs.nextLtBps),a=BigInt(amount);
 const debt=kind==='REPAY'?d-a:d;
 if(debt===0n)return 'No debt';
 if(debt<0n)return undefined;
 const collateral=kind==='TOP_UP'?c+a:c;return health(String(collateral*lt/debt));
}
function paintCompare(data){
 const x=data.result??data;if(x.execution!=='NONE')throw Error('The endpoint did not return a read-only result.');
 status.textContent='Simulation only. No action was taken.';
 facts([['Projected health with no action',health(x.healthNow)],['Target health',health(x.inputs?.targetHfBps)]]);
 if(x.status==='HOLD'||x.status==='NO_DEBT'){add('p',x.status==='HOLD'?'HOLD: no action is needed in this scenario.':'No outstanding debt in this scenario.');return;}
 if(x.status!=='COMPARED'||!x.repay||!x.topUp)throw Error('The comparison returned an incomplete result.');
 if (x.feasible?.action==='TOP_UP'||x.feasible?.action==='REPAY') add('p','Feasible in this scenario: '+(x.feasible.action==='TOP_UP'?'top up collateral':'repay debt')+'.');
 else if(x.recommendation==='HUMAN_REVIEW') add('p','No option fits the scenario limits. Human review required.');
 add('h3','Repay debt');facts([['Fits remaining cap',x.repay.withinCap?'Yes':'No'],['Amount required',hbar(x.repay.amountTinybars)],['Projected health',health(x.repay.projectedHfBps)??projectedHealth(x.inputs,x.repay.amountTinybars,'REPAY')],['Remaining cap',hbar(x.inputs?.availableCap)]]);
 add('h3','Top up collateral');facts([['Amount required',hbar(x.topUp.amountTinybars)],['Projected health',health(x.topUp.projectedHfBps)??projectedHealth(x.inputs,x.topUp.amountTinybars,'TOP_UP')],['Collateral in this scenario',hbar(x.topUp.walletCollateralTinybars??x.topUp.observedAvailableTinybars)],['Fits modeled availability',(x.topUp.affordable??x.topUp.affordableFromObserved)==null?'Not verified':(x.topUp.affordable??x.topUp.affordableFromObserved)?'Yes':'No']]);
 add('h3','Swap quote');add('p',x.swap?.status==='QUOTED'?'An indicative quote was provided. No trade was made.':'No verified swap quote for this scenario.');
}
sel('example')?.addEventListener('click',()=>{sel('notice').value='Quick clarification for the HBAR market: the borrowing limit stays at 60%. The one change for existing positions: the HBAR liquidation threshold falls from 72% to 68%. That is separate from the unchanged borrowing limit.';sel('notice').focus();});
form.addEventListener('submit',async event=>{event.preventDefault();detail.replaceChildren();submit.disabled=true;form.setAttribute('aria-busy','true');status.textContent='Checking…';const notice=sel('notice')?.value.trim()??'';
 try{if(mode==='compare'){const {compareProtection}=await import('./compare.mjs');paintCompare(compareProtection(compareCases[sel('scenario').value]));return;}
 const response=await fetch('/api/analyze',{method:'POST',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({notice}),signal:AbortSignal.timeout(15000)});
  if(!response.ok){let problem=null;try{problem=await response.json()}catch{}if(problem?.code==='PROVIDER_DISABLED')throw Error('Model analysis is off on this deployment. The browser rules check is available below.');if(response.status===429||response.status===402)throw Error('The live allowance is unavailable. No additional attempt was made.');throw Error(bounded(problem?.message)??'This service is not available on this deployment. Use the recorded evidence below.');}
  if(!response.headers.get('content-type')?.includes('application/json'))throw Error('This service is not available on this deployment. Use the recorded evidence below.');
  const data=await response.json();mode==='model'?paintModel(data,notice):paintCompare(data);
 }catch(e){status.textContent=e.name==='TimeoutError'?'The check timed out. No retry was made.':e.message;}
 finally{submit.disabled=false;form.setAttribute('aria-busy','false');}
});