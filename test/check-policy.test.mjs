import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNotice } from '../site/lab/assets/market.mjs';
import { checkNoticeQueue, isFreshMarket } from '../site/lab/assets/check-policy.mjs';

const market={active:6690,timestamp:1000,queue:{value:'6900',eta:1500,queued:true,used:false}};
const claims=s=>parseNotice('The HBAR liquidation threshold is changing '+s+'.');
test('the right queue value does not excuse the wrong starting threshold',()=>{
  assert.deepEqual(checkNoticeQueue(claims('from 45% to 69%'),market),{kind:'starting-mismatch',startingBps:4500});
});
test('explicit matching decimal thresholds and no-start claims are distinct',()=>{
  assert.deepEqual(checkNoticeQueue(claims('from 66.9 percent to 69%'),market),{kind:'match',startingBps:6690});
  assert.deepEqual(checkNoticeQueue(claims('to 69%'),market),{kind:'match',startingBps:null});
});
test('a wrong queued value remains a queue mismatch',()=>{
  assert.equal(checkNoticeQueue(claims('from 45% to 68%'),market).kind,'mismatch');
});
test('market freshness expires at the pinned block and rejects bad clocks',()=>{
  assert.equal(isFreshMarket(market,1300),true);
  assert.equal(isFreshMarket(market,1301),false);
  assert.equal(isFreshMarket(market,969),false);
  assert.equal(isFreshMarket({},1300),false);
});
