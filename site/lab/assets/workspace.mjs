import { readMarket, parseNotice, percent } from './market.mjs';
import { checkNoticeQueue, isFreshMarket } from './check-policy.mjs';
import { paintMarketStatus } from './market-strip.mjs';
import { projectImpact } from './impact.mjs';
const $ = id => document.getElementById(id);
const form=$('notice-form'), input=$('notice'), submit=form.querySelector('[type=submit]');
const mode=()=>form.elements.parser.value;
const compact=matchMedia('(max-width:840px)');
const collapse=()=>{const yes=Boolean(result&&compact.matches);$('notice-input').hidden=yes;$('notice-summary').hidden=!yes;};
let market=null, result=null, baselineEdited=false, inFlight=false, timer=0, marketRequest=0, lastCheck=null;
const set=(id,text)=>{$(id).textContent=text};
const safeNum=n=>Number.isFinite(n)&&n>=.01&&n<=1e6;
const now=()=>Math.floor(Date.now()/1000);
const fresh=isFreshMarket;
const sample=(from,to)=>'For the RuleShift HBAR market, the liquidation threshold for existing loans is changing from '+percent(from)+' to '+percent(to)+'.';
const currentQueue=()=>fresh(market)&&market.thresholdQueue.queued&&!market.thresholdQueue.used ? market.thresholdQueue : null;
const examples=['example-conflict','queue-sample'];
function enableExamples(){for(const id of examples) $(id).disabled=inFlight||!currentQueue();}
function showMarket(s){
  market=s;
  paintMarketStatus(s);
  set('baseline-active',s?percent(s.active):'—');
  set('baseline-queued',s?(s.thresholdQueue.used?'Used':currentQueue()?percent(s.thresholdQueue.value):'None'):'—');
  set('baseline-pin',s?'Pinned block #'+s.block:'Hedera unavailable');
  if(!baselineEdited)$('baseline').value=s?String(s.active/100):'';
  enableExamples();paintImpact();
}
async function refresh(){
  if(inFlight)return;
  const serial=++marketRequest;
  const button=$('market-refresh');button.disabled=true;
  try{const s=await readMarket();if(serial===marketRequest)showMarket(s);}
  catch{if(serial===marketRequest)showMarket(null);}
  finally{button.disabled=false;}
}
$('market-refresh').addEventListener('click',refresh);
function setFacts(x,s){
  const available=Boolean(x&&s);
  $('baseline-market').hidden=available||Boolean(x);$('values').hidden=!available;$('quote').hidden=!x?.sourcePassage;
  set('quote',x?.sourcePassage??'');
  const q=s?.queue;
  const scale=n=>x?.parameter==='borrowCap'?String(n):percent(n);
  set('claim',available?scale(x.newValue):'—');
  set('queue',available?(q.used?'Used':q.queued?scale(q.value):'Not queued'):'—');
  set('pin',available?'Block #'+s.block:(s?'Block #'+s.block:''));
}
function verdict({title,reason,tone='neutral',extracted=null,state=null,local=false,focus=true}){
  $('result').dataset.tone=tone;set('result-title',title);set('reason',reason);setFacts(extracted,state);
  $('use-local').hidden=!local;
  set('verdict-pill',title.startsWith('Checking')?'Checking':tone==='stale'?'Stale':tone==='match'?'Queue match':tone==='conflict'?'Blocked · mismatch':tone==='unavailable'?'Unavailable':title.startsWith('Existing')?'Hold · new loans':title==='Market baseline'?'Idle':'Not applied');
  set('announce',title);
  if(focus)$('result-title').focus();
}
function reset(){
  result=null;lastCheck=null;clearTimeout(timer);$('recheck').hidden=true;
  $('notice-input').hidden=false;$('notice-summary').hidden=true;
  verdict({title:'Market baseline',reason:'Verify a notice to compare it with the queue.',focus:false});paintImpact();
}
function putSample(conflict){
  const q=currentQueue();if(!q)return;
  const v=Number(q.value);reset();form.elements.parser.value='local';set('privacy',conflict?'Conflict sample uses free browser rules. Only the live market is read remotely.':'Loaded the current queued value for a separate live check. This is not the recorded 72% to 68% cut.');input.value=sample(market.active,conflict?(v>100? v-100:v+100):v);input.focus();
}
$('example-conflict').addEventListener('click',()=>putSample(true));
$('queue-sample').addEventListener('click',()=>putSample(false));
$('edit').addEventListener('click',()=>{reset();input.focus();});
$('use-local').addEventListener('click',()=>{reset();form.elements.parser.value='local';set('privacy','Browser rules run on your device. Only the market is read remotely.');input.focus();});
input.addEventListener('input',()=>{if(!inFlight)reset();});
form.addEventListener('change',e=>{if(e.target.name==='parser'){reset();set('privacy',mode()==='ai'?'Public notices only. AI mode sends text to the model and uses the shared allowance.':'Browser rules run on your device. Only the market is read remotely.');}});
$('baseline').addEventListener('input',()=>{baselineEdited=true;paintImpact();});
for(const id of ['collateral','debt'])$(id).addEventListener('input',paintImpact);
const healthText=n=>n.toFixed(4);
const lineText=n=>n<1?'Below the liquidation line':n===1?'At the liquidation line':'Above the liquidation line';
function paintImpact(){
  const c=$('collateral').valueAsNumber,d=$('debt').valueAsNumber,b=$('baseline').valueAsNumber;
  const hasBase=safeNum(c)&&safeNum(d)&&Number.isFinite(b)&&b>=0&&b<=100;
  const before=hasBase?c*b/(d*100):null;
  set('before',before==null?'—':healthText(before));
  set('before-note',before==null?'Enter valid assumptions':percent(b*100)+' assumed · '+lineText(before));
  set('after','—');set('after-note','Notice match required');
  $('gauge-panel').hidden=$('gauge').hidden=$('gauge-key').hidden=$('compare-next').hidden=true;
  $('queue-sample').hidden=true;$('impact').dataset.tone='neutral';set('impact-pill','Waiting');
  if(!result){set('impact-title','Baseline position health');set('impact-note','A matching notice unlocks the projection.');return;}
  const {kind,state}=result;
  if(kind!=='match'||!fresh(state)){
    set('impact-pill',fresh(state)&&kind==='hold'?'No change':'Locked');
    set('after-note',fresh(state)&&kind==='hold'?'Existing loans unaffected':'Simulation locked');
    if(kind==='mismatch'||kind==='starting-mismatch')$('impact').dataset.tone='conflict';
    set('impact-title',fresh(state)&&kind==='hold'?'Existing loan health is unchanged':'Simulation locked');
    set('impact-note',!fresh(state)?'This block is stale. Recheck Hedera to update the result without using AI.':kind==='hold'?'A new loan rule does not affect this existing position.':kind==='mismatch'?'The notice conflicts with Hedera. You can load the queued value and verify it separately.':kind==='starting-mismatch'?'The starting threshold differs from the pinned market. Load Hedera’s current queued value or edit the notice.':'This check did not establish a pending liquidation threshold for this position.');
    $('queue-sample').hidden=!['mismatch','starting-mismatch'].includes(kind)||!currentQueue();return;
  }
  const data=projectImpact(c,d,b,Number(state.queue.value));
  if(!data){set('impact-title','Complete the example position');set('impact-note','Use a valid collateral value, debt value, and baseline threshold.');return;}
  set('impact-title','Health after the queued rule');
  set('impact-note',state.queue.eta<=now()?'Eligible to activate now. Fixed price; no repayment is sent.':'Fixed-price example only. No repayment is modeled or sent.');
  set('after',healthText(data.after));
  const buffer=n=>(n>=1?'+':'')+((n-1)*100).toFixed(2)+'% vs 1.00';
  set('before-note',percent(b*100)+' assumed · '+buffer(data.before));
  set('after-note',percent(state.queue.value)+' queued · '+buffer(data.after));
  set('impact-pill',data.after<1?'At risk < 1.00':'Simulated');
  set('health-delta',(data.after>=data.before?'+':'')+(data.after-data.before).toFixed(4)+' Δ health');
  $('compare-next').href='/compare/?'+new URLSearchParams({collateral:c,debt:d,nextLtBps:state.queue.value});
  $('gauge-panel').hidden=$('gauge').hidden=$('gauge-key').hidden=$('compare-next').hidden=false;
  $('impact').dataset.tone=data.after<1?'conflict':'match';
  const min=Math.max(0,Math.min(.94,data.before,data.after)-.02),max=Math.max(1.06,data.before,data.after)+.02;
  for(const [id,n] of [['tick',1],['mark-before',data.before],['mark-after',data.after]])$(id).style.left=(5+90*(n-min)/(max-min))+'%';
  set('scale-min',min.toFixed(2));set('scale-max',max.toFixed(2));
  const boundary=5+90*(1-min)/(max-min);$('gauge').style.setProperty('--boundary',boundary+'%');$('scale-threshold').style.left=Math.min(74,Math.max(26,boundary))+'%';
  $('gauge').setAttribute('aria-label','Baseline '+healthText(data.before)+', after rule '+healthText(data.after)+', liquidation line 1.00');
}
const states={
 match:['Queued value matches Hedera','The proposed value matches this test market. This does not authenticate the notice or authorize spending.','match'],
 'starting-mismatch':['Starting threshold differs','The proposed value matches the queue, but the starting threshold does not match the active market.','conflict'],
 mismatch:['Notice conflicts with Hedera','The notice and the queue specify different values. No transaction was sent.','conflict'],
 absent:['No pending change for this rule','Hedera does not show a queued change for this rule.','neutral'],
 active:['This threshold is already active','It is the current market threshold, not a pending change to model.','neutral'],
 used:['This queue entry was already used','This entry is not authorization to repay again.','neutral'],
 timing:['The notice timing does not match','The verified queue does not agree with the effective time in the notice.','conflict'],
 hold:['Existing loans are unaffected','The queued value matches. This is not a liquidation threshold change for existing loans. The notice itself is not authenticated.','neutral']
};
function busy(on){
  inFlight=on;submit.disabled=on;input.readOnly=on;$('recheck').disabled=on;
  for(const radio of form.elements.parser)radio.disabled=on;
  enableExamples();
}
function showExpiry(){
  enableExamples();
  if(!result||fresh(result.state)||inFlight)return;
  verdict({title:'Verification is stale',reason:'The pinned block expired. Recheck the same extracted value against a fresh block without calling AI.',tone:'stale',extracted:lastCheck?.extraction,state:result.state,focus:false});
  set('pin','Stale block #'+result.state.block);
  $('recheck').hidden=false;
  paintImpact();
}
async function pinExtraction(extraction,parser){
  ++marketRequest;
  let state;
  try{state=await readMarket(extraction.parameter);showMarket(state);}
  catch{
    showMarket(null);
    verdict({title:'Hedera verification unavailable',reason:'No fresh block could be verified. Recheck Hedera without another model call.',tone:'unavailable',extracted:extraction});
    $('recheck').hidden=false;return;
  }
  const {kind,startingBps}=checkNoticeQueue(extraction,state),[title,copy,tone]=states[kind];
  const reason=kind==='starting-mismatch'?copy+' Notice starts at '+percent(startingBps)+'; Hedera is active at '+percent(state.active)+'.':
    kind==='match'&&startingBps===null?copy+' Starting threshold not checked.':copy;
  result={kind,state};
  set('summary-text',(extraction.parameter==='liquidationThresholdBps'?'Threshold · ':extraction.parameter==='originationLtv'?'New loan limit · ':'Borrow cap · ')+(extraction.parameter==='borrowCap'?extraction.newValue:percent(extraction.newValue))+' · '+(parser==='ai'?'AI extraction':'Browser rules'));
  collapse();
  verdict({title,reason,tone,extracted:extraction,state});paintImpact();
  timer=setTimeout(showExpiry,Math.max(0,(state.timestamp+301)*1000-Date.now()));
}
$('recheck').addEventListener('click',async()=>{
  if(inFlight||!lastCheck)return;
  const {extraction,parser}=lastCheck;
  busy(true);clearTimeout(timer);result=null;paintImpact();
  verdict({title:'Checking Hedera again…',reason:'Refreshing the saved extraction against a new chain block. No model call.',focus:false});
  $('recheck').hidden=true;
  try{await pinExtraction(extraction,parser)}finally{busy(false);showExpiry()}
});
document.addEventListener('visibilitychange',()=>{if(!document.hidden)showExpiry()});
form.addEventListener('submit',async e=>{
  e.preventDefault();if(inFlight)return;
  const notice=input.value.trim(),parser=mode();if(!notice){input.focus();return;}
  busy(true);result=null;lastCheck=null;$('recheck').hidden=true;clearTimeout(timer);paintImpact();
  verdict({title:'Checking notice and queue…',reason:'Waiting for the market read before showing a result.',focus:false});
  try{
    let x;
    if(parser==='ai'){
      let response,data;
      try{
        response=await fetch('/api/analyze',{method:'POST',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({notice}),signal:AbortSignal.timeout(18000)});
        data=await response.json();
      }catch{
        verdict({title:'AI analysis is unavailable',reason:'No automatic retry was made. Browser rules can check simpler notices.',tone:'unavailable',local:true});return;
      }
      if(!response.ok||data.ok!==true){
        verdict({title:response.status===429?'The shared AI allowance is exhausted':'AI analysis is unavailable',reason:'No automatic retry was made. Browser rules can check simpler notices.',tone:'unavailable',local:true});return;
      }
      x=data.extraction;
    }else x=parseNotice(notice);
    if(!x||!x.sourcePassage||!notice.includes(x.sourcePassage)||!/^\d{1,24}$/.test(String(x.newValue))||!['liquidationThresholdBps','originationLtv','borrowCap'].includes(x.parameter)
      ||(x.parameter!=='borrowCap'&&(Number(x.newValue)<1||Number(x.newValue)>10000))){
      verdict({title:'No supported rule found',reason:'Use one exact HBAR rule with a clear new value. No market verdict was made.',local:parser==='ai'});return;
    }
    lastCheck={extraction:x,parser};
    await pinExtraction(x,parser);
  }finally{busy(false);showExpiry()}
});
compact.addEventListener('change',collapse);submit.disabled=false;refresh();
