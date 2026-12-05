// The release job writes the deployed commit after Git has assigned its hash.
try {
  const response=await fetch('/release.json',{cache:'no-store'});
  if(!response.ok)throw new Error('Release metadata unavailable');
  const {commit}=await response.json();
  if(!/^[0-9a-f]{40}$/.test(commit))throw new Error('Invalid release metadata');
  for(const link of document.querySelectorAll('[data-release-source]')){
    link.href='https://github.com/dolepee/ruleshift/tree/'+commit;
    link.textContent='Release source · '+commit.slice(0,7);
  }
} catch { /* The visibly labelled branch link still works. */ }
