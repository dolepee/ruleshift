const el = id => document.getElementById(id);
const form = el('notice-form'), notice = el('notice'), button = form.querySelector('[type=submit]');
const sample = 'Quick clarification for the HBAR market: the borrowing limit stays at 60%. The one change for existing positions: the HBAR liquidation threshold falls from 72% to 68%. That is separate from the unchanged borrowing limit.';
const knownPercent = new Set(['originationLtv', 'liquidationThresholdBps']);
const value = (n, parameter) => {
  if (n == null || !/^\d{1,24}$/.test(String(n))) return '';
  return knownPercent.has(parameter) ? (Number(n) / 100) + '%' : String(n);
};
const show = (label, title, reason, { tone = 'neutral', facts, next = false, busy = false } = {}) => {
  el('result').hidden = false;
  el('result').dataset.tone = tone;
  el('result-label').textContent = label;
  el('result-title').textContent = title;
  el('result-reason').textContent = reason;
  el('facts').hidden = !facts;
  el('proposal').textContent = facts?.proposal ?? '';
  el('quote').textContent = facts?.quote ?? '';
  el('quote').hidden = !facts?.quote;
  el('chain').textContent = facts?.chain ?? '';
  el('block').textContent = facts?.block ?? '';
  el('result-next').hidden = !next;
  el('announcement').textContent = busy ? title : '';
  if (!busy) el('result-title').focus();
};
function render(data, submitted) {
  const x = data.extraction, v = data.verification, reason = data.decision?.reason;
  if (!x || v?.status === 'NOT_ATTEMPTED') {
    show('NOTICE NOT UNDERSTOOD', 'We couldn’t identify a supported rule', 'Paste the exact sentence naming the rule and its new value. No market check was made.', { next: true });
    return;
  }
  if (typeof x.sourcePassage !== 'string' || !x.sourcePassage.trim() || !submitted.includes(x.sourcePassage)) {
    show('QUOTE NOT FOUND', 'We couldn’t confirm the extracted quote', 'Paste the exact sentence or try the browser rules check. No action was taken.', { next: true });
    return;
  }
  const proposed = value(x.newValue, x.parameter), queued = value(v?.queue?.value, x.parameter);
  const block = /^\d{1,18}$/.test(String(v?.block ?? '')) ? 'Block ' + String(v.block) : '';
  const facts = chain => ({ facts: { proposal: proposed || 'Supported rule', quote: x.sourcePassage, block, chain } });
  if (v?.status === 'MISMATCH') {
    show('QUEUE CONTRADICTION', 'The notice doesn’t match the queue', 'The notice says ' + proposed + '; Hedera queues ' + queued + '. No action was taken.', { ...facts(queued + ' queued'), tone: 'conflict' });
  } else if (v?.status === 'NOT_QUEUED') {
    show('NOT QUEUED', 'No change queued for this rule', 'The notice may describe a proposal. RuleShift found no scheduled change for this rule on the test market.', facts('Nothing queued'));
  } else if (v?.status === 'VERIFIED_QUEUE_MATCH') {
    const explanation = reason === 'ORIGINATION_ONLY_CHANGE' ? 'This limit applies only to new loans. No payment is indicated for existing loans.'
      : reason === 'PARAMETER_DOES_NOT_AFFECT_EXISTING_POSITIONS' ? 'This rule does not affect existing loans.'
      : reason === 'NO_PROACTIVE_REPAYMENT_POST_ETA' ? 'The queued change can already take effect. This check cannot establish time for a proactive repayment.'
      : 'This threshold can affect existing loans. A specific position and spending cap would need a separate check before any action.';
    show('QUEUE MATCH', 'The queue matches the notice', explanation, { ...facts(queued + ' queued'), tone: 'match' });
  } else if (reason === 'QUEUE_USED') {
    show('QUEUE ALREADY USED', 'The queued change was already used', 'There is no pending change here for a proactive action. Check the market’s current rule.', facts('Queue entry used'));
  } else {
    show('MARKET CHECK UNAVAILABLE', 'We couldn’t verify the market', 'The notice was read, but RuleShift could not verify a current queue result. No action was taken.', { ...facts('Not verified'), tone: 'unavailable', next: true });
  }
}
const example = el('example');
notice.addEventListener('input', () => { el('result').hidden = true; });
example.addEventListener('click', () => { el('result').hidden = true; notice.value = sample; notice.focus(); });
form.addEventListener('submit', async e => {
  e.preventDefault();
  if (button.disabled) return;
  const submitted = notice.value.trim();
  if (!submitted) { notice.focus(); return; }
  button.disabled = true;
  example.disabled = true;
  notice.readOnly = true;
  form.setAttribute('aria-busy', 'true');
  show('CHECK IN PROGRESS', 'Checking the notice and Hedera queue…', 'RuleShift will wait for the market result before showing a verdict.', { busy: true });
  try {
    const res = await fetch('/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }, body: JSON.stringify({ notice: submitted }), signal: AbortSignal.timeout(15000) });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      const text = res.status === 429 || res.status === 402 ? 'The shared live allowance is unavailable.' : res.status === 413 ? 'This notice is too large. Try the sentence that names the change.' : 'The AI check is unavailable right now.';
      show('AI CHECK UNAVAILABLE', text, 'No automatic retry was made. You can use the browser rules check for supported notices.', { tone: 'unavailable', next: true });
    } else render(data, submitted);
  } catch {
    show('CHECK UNAVAILABLE', 'We couldn’t complete the check', 'No automatic retry was made. Use the browser rules check or try again later.', { tone: 'unavailable', next: true });
  } finally {
    button.disabled = false;
    example.disabled = false;
    notice.readOnly = false;
    form.removeAttribute('aria-busy');
  }
});

button.disabled = false;
