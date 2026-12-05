export function projectImpact(collateral, debt, baselinePercent, queuedBps) {
  if (![collateral, debt, baselinePercent, queuedBps].every(Number.isFinite)
      || collateral < 0.01 || collateral > 1e6 || debt < 0.01 || debt > 1e6
      || baselinePercent < 0 || baselinePercent > 100 || !Number.isInteger(queuedBps)
      || queuedBps < 0 || queuedBps > 1e4) return null;
  return { before: collateral * baselinePercent / (debt * 100), after: collateral * queuedBps / (debt * 1e4) };
}
