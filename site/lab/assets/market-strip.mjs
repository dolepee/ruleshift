import { readMarket, percent } from './market.mjs';

export function paintMarketStatus(state) {
  const byId = id => document.getElementById(id);
  const status = byId('market-status');
  if (!status) return;
  status.dataset.live = state ? 'yes' : 'no';
  status.textContent = state ? 'Hedera testnet · Read only' : 'Hedera testnet · Unavailable';
  const q = state?.thresholdQueue;
  byId('market-active').textContent = state ? percent(state.active) : '—';
  byId('market-queued').textContent = q ? (q.used ? 'Used' : q.queued ? percent(q.value) : 'None') : '—';
  byId('market-block').textContent = state ? '#' + state.block : '—';
}
if (!document.getElementById('notice-form')) readMarket().then(paintMarketStatus, () => paintMarketStatus(null));
