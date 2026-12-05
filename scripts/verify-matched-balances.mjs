import { verifyMatchedBalances } from '../site/lab/assets/matched-balances.mjs';
try {
  console.log(JSON.stringify({status:'VERIFIED_BALANCES',...await verifyMatchedBalances()},null,2));
} catch(error) {
  console.error('Matched loan balances not verified:',error.message);
  process.exitCode=1;
}
