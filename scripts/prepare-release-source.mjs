import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const git=(args)=>execFileSync('git',args,{encoding:'utf8'}).trim();
const root=git(['rev-parse','--show-toplevel']);
if(git(['status','--porcelain','--untracked-files=no']))throw new Error('Commit tracked changes before pinning the release source.');
const commit=git(['rev-parse','HEAD']);
if(!/^[0-9a-f]{40}$/.test(commit))throw new Error('Could not resolve the release commit.');
writeFileSync(root+'/site/release.json',JSON.stringify({commit})+'\n');
console.log(commit);
