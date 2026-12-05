// Preflight: the last check before any money moves. A revert is not a preflight;
// it is a failure that has already cost gas. These checks run against fresh reads
// and must all pass before the payment is signed.

export function preflight(input) {
  const { decision, expected, reads, nowSeconds, cap } = input;
  const fail = (reason, extra = {}) => ({ ok: false, reason, ...extra });

  if (decision?.verdict !== 'REPAY') return fail('NOT_A_REPAY_DECISION', { verdict: decision?.verdict });

  // The loan must be the one the decision was made about.
  if (reads.debt !== expected.debt) {
    return fail('POSITION_CHANGED', { expected: expected.debt, got: reads.debt });
  }

  // The queue must still be the same proposal: same value, same moment, unused.
  if (reads.value !== expected.value) return fail('QUEUE_VALUE_CHANGED', { expected: expected.value, got: reads.value });
  if (reads.eta !== expected.eta) return fail('QUEUE_ETA_CHANGED', { expected: expected.eta, got: reads.eta });
  if (reads.used) return fail('PROPOSAL_ALREADY_USED');
  if (!reads.queued) return fail('PROPOSAL_NOT_QUEUED');

  // The debt snapshot must be recent; an owner refresh is the only way to age it.
  const age = Number(nowSeconds) - Number(reads.lastDebtRead);
  if (reads.lastDebtRead === 0 || age > 900) return fail('STALE_DEBT', { ageSeconds: age });

  // The cap is cumulative per borrower and proposal.
  const total = BigInt(cap.consumed) + BigInt(decision.minRepay);
  if (total > BigInt(cap.cap)) return fail('WOULD_EXCEED_CAP', { total: total.toString(), cap: String(cap.cap) });

  // The payment must be the authorised amount, not a rounded one.
  if (BigInt(decision.minRepay) === 0n) return fail('ZERO_PAYMENT');

  return { ok: true, amount: String(decision.minRepay) };
}

/** An over-cap decision is a human handoff, not an approval flow. Write down
 * exactly what a person must decide, and send nothing. */
export function handoff(decision, context) {
  const advisory = decision.advisory ?? null;
  const gross = decision.cap ?? context.cap ?? null;
  // The advisory is computed from the verified cap and consumption snapshot. When
  // it is absent, the shortfall can only be described against the gross cap, and
  // saying so is better than a negative number that looks like a refund.
  const shortfall = advisory?.shortfallTinybars
    ?? (gross && decision.minRepay ? String(BigInt(decision.minRepay) - BigInt(gross)) : null);
  return {
    kind: 'HUMAN_HANDOFF_REQUIRED',
    reason: decision.reason,
    requiredAmount: decision.minRepay,
    cap: {
      gross: gross === null ? null : String(gross),
      available: advisory?.availableCapTinybars ?? null,
      basis: advisory?.capBasis ?? 'GROSS_CAP',
    },
    shortfall,
    projection: advisory ? {
      debtAtAvailableCap: advisory.projectedDebtTinybars,
      healthFactorBps: advisory.projectedHfBps,
      targetHealthFactorBps: advisory.targetHfBps ?? null,
    } : null,
    execution: advisory?.execution ?? 'NONE',
    market: context.market,
    borrower: context.borrower,
    proposal: context.proposal,
    meaning:
      (advisory?.capBasis === 'REMAINING_CAP'
        ? 'The required repayment exceeds the verified remaining cap. '
        : 'The required repayment exceeds the configured cap. ') +
      'The cap belongs to this test-market deployment, not to the borrower; no transaction was sent. ' +
      'This handoff asks for human review. It does not change the cap or approve a payment.',
  };
}
