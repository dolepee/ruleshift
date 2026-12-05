import { compareProtection } from './compare.mjs';
const el=id=>document.getElementById(id);
const form=el('compare-form'), preset=el('scenario');
const fields=['collateral','debt','threshold','target','cap','wallet'];
const variants={
  'cap-short':['1.4493','1','68','1.02','0.02','0.07'],
  'already-safe':['1.55','1','68','1.02','0.02','0.07'],
  'no-feasible-action':['1.4493','1','68','1.02','0.02','0.01']
};
function fixed(value, decimals) {
  const m=/^(\d+)(?:\.(\d+))?$/.exec(value.startsWith('.')?'0'+value:value);
  if (!m||m[1].length>7||(m[2]?.length??0)>decimals) throw new Error('Invalid precision');
  return BigInt(m[1]+(m[2]??'').padEnd(decimals,'0'));
}
const scaled=(n,d)=>{const s=String(n).padStart(d+1,'0');return s.slice(0,-d)+'.'+s.slice(-d)};
const hbar=n=>scaled(n,8).replace(/0+$/,'').replace(/\.$/,'')+' HBAR';
const hf=n=>n==null?'—':scaled(n,4);
const put=(id,v)=>{el(id).textContent=v};
function option(title, rows, allowed) {
  const card=document.createElement('section');card.className='rs-card rs-option';card.dataset.feasible=allowed==null?'unknown':String(allowed);
  const heading=document.createElement('h3');heading.textContent=title;card.append(heading);
  const list=document.createElement('dl');
  for(const [k,v] of rows){const dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=k;dd.textContent=v;if(k.startsWith('Within'))dd.dataset.answer=v.toLowerCase();list.append(dt,dd)}
  card.append(list);return card;
}
function evaluate(){
  const badge=el('compare-pill'), card=el('compare-result'), matrix=el('compare-matrix');
  matrix.replaceChildren();
  const state=(label,title,reason,tone='neutral')=>{badge.textContent=label;put('compare-title',title);put('compare-reason',reason);card.dataset.tone=tone};
  put('compare-health','—');put('compare-target','—');
  let d;
  try{
    if(!form.checkValidity())throw new Error();
    const [collateral,debt,nextLtBps,targetHfBps,capTinybars,walletCollateralTinybars]=fields.map((id,i)=>i===5&&!el(id).value?null:fixed(el(id).value,[8,8,2,4,8,8][i]));
    if(targetHfBps<10000n) throw new Error();
    d=compareProtection({collateral,debt,nextLtBps,targetHfBps,capTinybars,walletCollateralTinybars});
    put('compare-target',hf(targetHfBps));put('compare-health',hf(d.healthNow));
  }catch{state('Inputs needed','Enter a valid scenario','Use positive collateral and a threshold from 0.01% to 100%. Target health must be at least 1.00.','unavailable');return}
  if(d.status==='NO_DEBT'){state('No debt','No protective action needed','A position without debt has no liquidation health factor.','match');return}
  if(d.status==='HOLD'){state('Hold · at target','The position already meets the target','Neither repayment nor added collateral is needed in this scenario.','match');return}
  const name=k=>k==='REPAY'?'Repay debt':'Add collateral';
  const low='Lowest amount: '+name(d.cheapest.action)+' ('+hbar(d.cheapest.amountTinybars)+'). ';
  if(d.feasible){
    const isRepay=d.feasible.action==='REPAY';
    state(isRepay?'Feasible · repay':'Feasible · top up',name(d.feasible.action)+' within your limits',low+(d.cheapest.action!==d.feasible.action?'The cheaper repayment exceeds the cap. The top up fits the entered collateral amount.':'The lowest amount also fits the entered limits.'),'match');
  }else state('Human review','No verified option within your limits',low+(d.topUp.affordable===null?'Repayment exceeds the cap and available collateral was not entered.':'Repayment exceeds the cap and the top up exceeds available collateral.'),'unavailable');
  const C=BigInt(d.inputs.collateral),D=BigInt(d.inputs.debt),lt=BigInt(d.inputs.nextLtBps);
  const afterRepay=D-BigInt(d.repay.amountTinybars);
  matrix.append(
    option('Partial debt repayment',[['Required',hbar(d.repay.amountTinybars)],['Projected health',afterRepay>0n?hf(C*lt/afterRepay):'No debt'],['Remaining cap',hbar(d.inputs.availableCap)],['Within cap',d.repay.withinCap?'Yes':'No']],d.repay.withinCap),
    option('Collateral top up',[['Required',hbar(d.topUp.amountTinybars)],['Projected health',hf((C+BigInt(d.topUp.amountTinybars))*lt/D)],['Available collateral',d.topUp.walletCollateralTinybars==null?'Not entered':hbar(d.topUp.walletCollateralTinybars)],['Within available amount',d.topUp.affordable==null?'Unknown':d.topUp.affordable?'Yes':'No']],d.topUp.affordable)
  );
}
function load(name){const v=variants[name];if(v)fields.forEach((id,i)=>{el(id).value=v[i]});evaluate()}
preset.addEventListener('change',()=>load(preset.value));
form.addEventListener('input',e=>{if(e.target===preset)return;preset.value='custom';evaluate()});
form.addEventListener('submit',e=>{e.preventDefault();evaluate()});
load('cap-short');
const q=new URLSearchParams(location.search);
try{
  const c=q.get('collateral'),d=q.get('debt'),lt=q.get('nextLtBps');
  if(c&&d&&lt&&fixed(c,8)>0n&&fixed(d,8)>0n&&/^\d{1,5}$/.test(lt)&&Number(lt)>0&&Number(lt)<=10000){
    preset.value='custom'; el('collateral').value=c;el('debt').value=d;el('threshold').value=Number(lt)/100;el('cap').value='0';el('wallet').value='';evaluate();
  }
}catch{/* An invalid scenario link leaves the default example in place. */}
