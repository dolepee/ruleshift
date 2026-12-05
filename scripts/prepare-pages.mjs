// Stage only committed site assets and the generated release pin.
import { execFileSync } from 'node:child_process';
import { cpSync,mkdirSync,writeFileSync,existsSync,rmSync } from 'node:fs';
import { dirname,join } from 'node:path';
const git=(args)=>execFileSync('git',args,{encoding:'utf8'});
const root=git(['rev-parse','--show-toplevel']).trim();
if(git(['status','--porcelain','--untracked-files=no']).trim())throw new Error('Commit tracked changes before staging.');
const output=join(root,'.ruleshift-pages'), marker=join(output,'.assetsignore');
if(existsSync(output)&&!existsSync(marker))throw new Error('Unexpected staging directory; refusing to overwrite.');
if(existsSync(output))rmSync(output,{recursive:true});
mkdirSync(output);
writeFileSync(marker,'_worker.js\n');
for(const path of git(['ls-files','-z','site']).split('\0').filter(Boolean)){
  const dest=join(output,path.slice(5));
  mkdirSync(dirname(dest),{recursive:true});
  cpSync(join(root,path),dest);
}
cpSync(join(root,'deploy/pages-worker.mjs'),join(output,'_worker.js'));
const commit=git(['rev-parse','HEAD']).trim();
writeFileSync(join(output,'release.json'),JSON.stringify({commit})+'\n');
console.log(commit);
