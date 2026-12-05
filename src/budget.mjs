// One aggregate spending ceiling for a prospective run.
//
// `--max-fee-hbar` used to apply per HCS operation, which says nothing about the
// total. This plans every known cost up front, in tinybars, and refuses the run
// before any write if the sum plus headroom exceeds the operator's ceiling.
//
// The plan is all-in: it includes the owner-side setup that makes the run
// possible (topic creation, the queue/propose transaction, the debt refresh that
// keeps the snapshot inside its 900-second gate, and the later activation
// transaction), not just what the payer's key spends. Each operator-side line is
// bounded above, so the plan can never quietly assume a free setup.
//
// Nothing here ever buys or converts HBAR. If the account cannot cover the
// payer-side plan, the run stops.

export const HBAR_TINYBARS = 100_000_000n;

// Published upper bounds for the owner-side steps of one live run. A plan may
// reuse an existing topic or a queued proposal and pass a smaller figure, but
// it can never plan above these without the bound itself being changed in
// review.
//
// Sized from measured charges, not guesses. On 2026-12-05 Hedera testnet priced
// gas at ~1,980 gwei: a topic create charged 0.22300355; a cold `propose` used
// 70,691 gas (0.1336) and a warm one 33,691 (0.0637); `setPosition` needs 73,703
// gas (0.1392); `activate` used 33,144 (0.0626) and `repay` 71,419. The earlier
// 0.1/0.05 lines were 2-3x below the real charge, so a run passed the plan and
// then broke its own budget on the first owner-side write.
export const OPERATOR_BOUNDS = Object.freeze({
  topicCreationHbar: '0.25',
  queueSetupHbar: '0.15',
  debtRefreshHbar: '0.2',
  activationHbar: '0.1',
});

/** Ceiling conversion: a fractional HBAR amount becomes whole tinybars, rounded up. */
export function hbarToTinybars(hbar, name = 'amount') {
  return feeTinybars(hbar, name);
}

const feeTinybars = (hbar, name) => {
  const n = Number(hbar);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a finite non-negative HBAR amount`);
  return BigInt(Math.ceil(n * Number(HBAR_TINYBARS)));
};

const boundedTinybars = (hbar, name, boundHbar) => {
  const tiny = feeTinybars(hbar, name);
  const bound = feeTinybars(boundHbar, `${name} bound`);
  if (tiny > bound) {
    const error = new Error(`${name} ${hbar} HBAR exceeds its published bound of ${boundHbar} HBAR`);
    error.code = 'OPERATOR_COST_UNBOUNDED';
    throw error;
  }
  return tiny;
};

const format = (tiny) => {
  const whole = tiny / HBAR_TINYBARS;
  const frac = (tiny % HBAR_TINYBARS).toString().padStart(8, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
};

/**
 * @param {object} input
 * @param {string|number} input.maxFeeHbar       the operator's total ceiling
 * @param {string|bigint} input.repayTinybars    the exact repayment value
 * @param {number} [input.hcsMessages]           HCS messages this run will submit (intent + outcome = 2)
 * @param {string|number} input.hcsFeeHbar       ceiling per HCS message
 * @param {string|number} input.evmMaxFeeHbar    explicit ceiling for the repayment call
 * @param {string|number} [input.topicSetupHbar] allowance for topic creation, default and maximum 0.25
 * @param {string|number} [input.queueSetupHbar] allowance for the queue/propose transaction, default and maximum 0.15
 * @param {string|number} [input.debtRefreshHbar] allowance for the owner's debt refresh (setPosition), default and maximum 0.2
 * @param {string|number} [input.activationHbar] allowance for the activation transaction, default and maximum 0.1
 * @param {string|number} input.headroomHbar     explicit contingency, counted in the sum
 */
export function planBudget({
  maxFeeHbar, repayTinybars, hcsMessages = 2, hcsFeeHbar,
  evmMaxFeeHbar, topicSetupHbar = OPERATOR_BOUNDS.topicCreationHbar,
  queueSetupHbar = OPERATOR_BOUNDS.queueSetupHbar,
  debtRefreshHbar = OPERATOR_BOUNDS.debtRefreshHbar,
  activationHbar = OPERATOR_BOUNDS.activationHbar,
  headroomHbar,
}) {
  if (!/^\d+$/.test(String(repayTinybars))) throw new Error('the repayment must be an exact positive tinybar amount');
  const repayment = BigInt(repayTinybars);
  if (repayment <= 0n) throw new Error('the repayment must be positive');

  const max = feeTinybars(maxFeeHbar, '--max-fee-hbar');
  if (max <= 0n) throw new Error('--max-fee-hbar must be greater than zero');

  const messages = Number(hcsMessages);
  if (!Number.isInteger(messages) || messages < 0) throw new Error('hcsMessages must be a non-negative integer');

  const operatorLines = [
    { name: 'topic creation', tinybars: boundedTinybars(topicSetupHbar, '--topic-setup-hbar', OPERATOR_BOUNDS.topicCreationHbar) },
    { name: 'queue/setup (propose)', tinybars: boundedTinybars(queueSetupHbar, '--queue-setup-hbar', OPERATOR_BOUNDS.queueSetupHbar) },
    { name: 'debt refresh (setPosition)', tinybars: boundedTinybars(debtRefreshHbar, '--debt-refresh-hbar', OPERATOR_BOUNDS.debtRefreshHbar) },
    { name: 'activation (activate)', tinybars: boundedTinybars(activationHbar, '--activation-hbar', OPERATOR_BOUNDS.activationHbar) },
  ];
  const payerLines = [
    { name: `HCS messages (${messages})`, tinybars: feeTinybars(hcsFeeHbar, '--hcs-fee-hbar') * BigInt(messages) },
    { name: 'repayment value', tinybars: repayment },
    { name: 'EVM maximum fee', tinybars: feeTinybars(evmMaxFeeHbar, '--evm-max-fee-hbar') },
    { name: 'headroom', tinybars: feeTinybars(headroomHbar, '--headroom-hbar') },
  ];

  const sum = (lines) => lines.reduce((total, line) => total + line.tinybars, 0n);
  const operatorTotal = sum(operatorLines);
  const payerTotal = sum(payerLines);
  const total = operatorTotal + payerTotal;
  const show = (lines) => lines.map((line) => ({ name: line.name, hbar: format(line.tinybars), tinybars: line.tinybars.toString() }));

  const breakdown = {
    maxFeeHbar: format(max),
    operatorLines: show(operatorLines),
    payerLines: show(payerLines),
    lines: show([...operatorLines, ...payerLines]),
    operatorBounds: { ...OPERATOR_BOUNDS },
    operatorTotalHbar: format(operatorTotal),
    payerTotalHbar: format(payerTotal),
    totalHbar: format(total),
    remainingHbar: format(max > total ? max - total : 0n),
    purchase: 'none',
  };

  if (total > max) {
    const error = new Error(`aggregate budget ${format(total)} HBAR exceeds --max-fee-hbar ${format(max)} HBAR`);
    error.code = 'BUDGET_EXCEEDED';
    error.breakdown = breakdown;
    throw error;
  }
  return breakdown;
}
