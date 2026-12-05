import { verifyRule } from './market.mjs';

export function isFreshMarket(state, now = Math.floor(Date.now()/1000)) {
  return Boolean(state && Number.isSafeInteger(state.timestamp) && now-state.timestamp<=300 && state.timestamp-now<=30);
}

export function checkNoticeQueue(extraction, state) {
  const verdict=verifyRule(extraction,state);
  if(verdict!=='match') return {kind:verdict, startingBps:null};
  // Only compare an explicit starting number in the quoted clause. A match
  // never authenticates the publisher or validates the rest of the notice.
  const m=extraction.sourcePassage?.match(/\bfrom\s+(\d{1,3})(?:\.(\d{1,2}))?\s*(?:%|percent\b|per\s*cent\b)\s+to\s+/i);
  if(!m) return {kind:verdict, startingBps:null};
  const startingBps=Number(m[1])*100+Number((m[2]??'').padEnd(2,'0'));
  return {kind:startingBps===state.active?verdict:'starting-mismatch',startingBps};
}
