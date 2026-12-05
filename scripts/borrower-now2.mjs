import { readFileSync, writeFileSync } from 'node:fs';
import { ethers } from 'ethers';
const RPC='https://testnet.hashio.io/api';
const MARKET='0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const art=JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json',import.meta.url),'utf8'));
const p=new ethers.JsonRpcProvider(RPC);
const owner=new ethers.Wallet(readFileSync('/workspace/.secrets/bound2.key','utf8').trim(),p);
const borrower=new ethers.Wallet(readFileSync('/workspace/.secrets/bound-borrower.key','utf8').trim());
const m=new ethers.Contract(MARKET,art.abi,owner);
const GP=2000000000000n;
const K=ethers.id('liquidationThresholdBps');
const pr=await m.proposals(K);
const txHash='0x19d5fb595f64af277904ee85aab1579db6184439add8bac34092223e36f70284';
const res=await (await fetch(`https://testnet.mirrornode.hedera.com/api/v1/contracts/results/${txHash}`)).json();
const ev={proposal:{key:K,value:String(pr[0]),eta:String(pr[1]),txHash,at:res.timestamp}};
readFileSync;
const pos=await m.positions(borrower.address);
console.log('before debt',String(pos.debt),'collateral',String(pos.collateral),'owner',ethers.formatEther(await p.getBalance(owner.address)));
if(String(pos.debt)!=='100000000' || String(pos.collateral)!=='144930000'){
  const gas=await m.setPosition.estimateGas(borrower.address,100000000n,144930000n);
  console.log('gas',String(gas));
  const sp=await m.setPosition(borrower.address,100000000n,144930000n,{gasLimit:gas+8000n,gasPrice:GP});
  const r=await sp.wait(); console.log('positioned',sp.hash,r.status);
  ev.setPositionHash=sp.hash;
}
ev.borrower=borrower.address;
writeFileSync(new URL('../evidence/live-full-run.json',import.meta.url),JSON.stringify(ev,null,2));
const after=await m.positions(borrower.address);
console.log('READY',borrower.address,'debt',String(after.debt),'coll',String(after.collateral),'eta',ev.proposal.eta,'now',Math.floor(Date.now()/1000));
