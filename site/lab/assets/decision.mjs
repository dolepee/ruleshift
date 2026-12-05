import { projectImpact } from './impact.mjs';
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
  impact('blocked', null, busy ? 'Waiting for the queue check.' : reason);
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
const svg = el('impact-svg'), recordedChart = svg.innerHTML;
let projectionBps = null;
function impact(kind, bps = null, note = '') {
  projectionBps = bps;
  el('impact-chart').hidden = kind === 'blocked';
  el('impact-empty').hidden = kind !== 'blocked';
  el('assumptions').hidden = kind !== 'projected';
  if (kind === 'recorded') {
    svg.innerHTML = recordedChart;
    el('impact-source').textContent = '02 / RECORDED HEDERA RUN';
    el('impact-title').textContent = 'Same price. Different outcomes.';
    el('impact-note').textContent = 'Both loans started healthy. The queued liquidation threshold changed from 72% to 68%.';
    el('impact-disclosure').textContent = 'Recorded testnet result · Not a live position';
    metrics('Untouched loan', '0.9855', 'Eligible for liquidation', 'Protected loan', '1.0200', '0.0338 test HBAR repaid');
  } else if (kind === 'projected') {
    el('impact-source').textContent = '02 / EXAMPLE POSITION';
    el('impact-title').textContent = 'How the queued rule changes health';
    el('impact-note').textContent = 'The queued threshold matched on Hedera. Example position only; no repayment modeled.';
    el('impact-disclosure').textContent = 'Simulation · Not a personal loan assessment';
    renderProjection();
  } else {
    el('impact-source').textContent = '02 / POSITION IMPACT';
    el('impact-title').textContent = 'Projection paused';
    el('impact-note').textContent = note;
    el('impact-disclosure').textContent = 'No transaction sent · Earlier evidence remains available';
  }
}
function metrics(aLabel, aValue, aNote, bLabel, bValue, bNote) {
  for (const [id, text] of [['metric-a-label',aLabel],['metric-a',aValue],['metric-a-note',aNote],['metric-b-label',bLabel],['metric-b',bValue],['metric-b-note',bNote]]) el(id).textContent = text;
}
function renderProjection() {
  if (projectionBps === null) return;
  const baseline = el('baseline').valueAsNumber;
  const data = projectImpact(el('collateral').valueAsNumber, el('debt').valueAsNumber, baseline, projectionBps);
  if (!data) {
    svg.replaceChildren();
    metrics('Before', '—', 'Enter valid assumptions', 'After', '—', 'No projection');
    return;
  }
  const { before, after } = data;
  const min = Math.max(0, Math.min(.93, before, after) - .035),
        max = Math.max(1.07, before, after) + .035;
  const y = v => (23 + 154 * (max - v) / (max - min)).toFixed(2);
  const beforeY = y(before), afterY = y(after), lineY = y(1);
  const state = h => h < 1 ? 'Eligible for liquidation' : 'At or above liquidation line';
  metrics('Before rule · ' + baseline + '%', before.toFixed(4), state(before), 'After rule · ' + projectionBps / 100 + '%', after.toFixed(4), state(after));
  // Only bounded numeric values and our own fixed strings reach SVG markup.
  svg.innerHTML = '<title id="impact-svg-title">Example health changes from ' + before.toFixed(4) + ' to ' + after.toFixed(4) + '</title>'
    + '<g class="chart-grid"><path d="M44 31H477M44 69H477M44 107H477M44 145H477M44 183H477M77 15V183M442 15V183"/></g>'
    + '<path class="chart-floor" d="M44 ' + lineY + 'H477"/><text class="chart-label" x="82" y="' + (Number(lineY) - 7) + '">1.00 LIQUIDATION LINE</text>'
    + '<path class="' + (after < 1 ? 'chart-bad' : 'chart-good') + '" d="M77 ' + beforeY + 'H253L442 ' + afterY + '"/>'
    + '<circle class="chart-start" cx="77" cy="' + beforeY + '" r="5"/><circle class="' + (after < 1 ? 'chart-bad-dot' : 'chart-good-dot') + '" cx="442" cy="' + afterY + '" r="5"/>'
    + '<text class="chart-label" x="77" y="201" text-anchor="middle">BEFORE</text><text class="chart-label" x="442" y="201" text-anchor="middle">AFTER</text>';
}
for (const id of ['collateral','debt','baseline']) el(id).addEventListener('input', renderProjection);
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
    const bps=Number(v?.queue?.value);
    if (x.parameter === 'liquidationThresholdBps' && queued && proposed === queued && Number.isInteger(bps) && bps >= 0 && bps <= 10000) impact('projected', bps);
  } else if (reason === 'QUEUE_USED') {
    show('QUEUE ALREADY USED', 'The queued change was already used', 'There is no pending change here for a proactive action. Check the market’s current rule.', facts('Queue entry used'));
  } else {
    show('MARKET CHECK UNAVAILABLE', 'We couldn’t verify the market', 'The notice was read, but RuleShift could not verify a current queue result. No action was taken.', { ...facts('Not verified'), tone: 'unavailable', next: true });
  }
}
const example = el('example'), example69 = el('example69');
notice.addEventListener('input', () => { el('result').hidden = true; impact('recorded'); });
const loadExample = text => { el('result').hidden = true; impact('recorded'); notice.value = text; notice.focus(); notice.setSelectionRange(0,0); };
example.addEventListener('click', () => loadExample(sample));
example69.addEventListener('click', () => loadExample(sample.replace('to 68%', 'to 69%')));
form.addEventListener('submit', async e => {
  e.preventDefault();
  if (button.disabled) return;
  const submitted = notice.value.trim();
  if (!submitted) { notice.focus(); return; }
  button.disabled = true;
  example.disabled = true;
  example69.disabled = true;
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
    example69.disabled = false;
    notice.readOnly = false;
    form.removeAttribute('aria-busy');
  }
});

button.disabled = false;
