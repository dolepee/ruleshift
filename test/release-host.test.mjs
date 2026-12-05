import { test } from 'node:test';
import assert from 'node:assert/strict';
import pages from '../deploy/pages-worker.mjs';
import worker from '../src/api/flow.mjs';
import { canonicalRedirect } from '../src/api/release-host.mjs';
test('old public pages redirect to the same canonical route and query',async()=>{
 const r=canonicalRedirect(new Request('https://ruleshift-4ah.pages.dev/replay/?x=1'));
 assert.equal(r.status,308);assert.equal(r.headers.get('location'),'https://ruleshift.dolepee.com/replay/?x=1');
 const old=await worker.fetch(new Request('https://example.workers.dev/replay/'),{CANONICAL_RELEASE:'1'});
 assert.equal(old.headers.get('location'),'https://ruleshift.dolepee.com/replay/');
});
test('static routes stay in Pages and the canonical analyzer uses the existing binding',async()=>{
 const assets={fetch:()=>new Response('asset')};
 const request=new Request('https://ruleshift.dolepee.com/api/analyze',{method:'POST',body:'{}'});
 const env={ASSETS:assets,RULESHIFT_ANALYZER:{fetch:r=>{assert.equal(r,request);return new Response('same backend');}}};
 assert.equal(await (await pages.fetch(new Request('https://ruleshift.dolepee.com/evidence/'),env)).text(),'asset');
 assert.equal(await (await pages.fetch(request,env)).text(),'same backend');
});
test('alternate hosts cannot initiate a model request',async()=>{
 const r=await worker.fetch(new Request('https://example.workers.dev/api/analyze',{method:'POST',body:'{}'}),{CANONICAL_RELEASE:'1'});
 assert.equal(r.status,421);assert.equal((await r.json()).code,'CANONICAL_HOST_REQUIRED');
});
