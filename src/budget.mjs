// One aggregate spending ceiling for a prospective run.
//
// `--max-fee-hbar` used to apply per HCS operation, which says nothing about the
// total. This plans every known cost up front, in tinybars, and refuses the run
// before any write if the sum plus headroom exceeds the operator's ceiling.
//
// Nothing here ever buys or converts HBAR. If the account cannot cover the plan,
// the run stops.

export const HBAR_TINYBARS = 100_000_000n;

/** Ceiling conversion: a fractional HBAR amount becomes whole tinybars, rounded up. */
export function hbarToTinybars(hbar, name = 'amount') {
  return feeTinybars(hbar, name);
}

const feeTinybars = (hbar, name) => {
  const n = Number(hbar);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a finite non-negative HBAR amount`);
  return BigInt(Math.ceil(n * Number(HBAR_TINYBARS)));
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
 * @param {string|number} input.evmMaxFeeHbar    explicit ceiling for the EVM call
 * @param {string|number} [input.topicSetupHbar] explicit allowance for topic/setup, default 0
 * @param {string|number} input.headroomHbar     explicit contingency, counted in the sum
 */
export function planBudget({
  maxFeeHbar, repayTinybars, hcsMessages = 2, hcsFeeHbar,
  evmMaxFeeHbar, topicSetupHbar = 0, headroomHbar,
}) {
  if (!/^\d+$/.test(String(repayTinybars))) throw new Error('the repayment must be an exact positive tinybar amount');
  const repayment = BigInt(repayTinybars);
  if (repayment <= 0n) throw new Error('the repayment must be positive');

  const max = feeTinybars(maxFeeHbar, '--max-fee-hbar');
  if (max <= 0n) throw new Error('--max-fee-hbar must be greater than zero');

  const messages = Number(hcsMessages);
  if (!Number.isInteger(messages) || messages < 0) throw new Error('hcsMessages must be a non-negative integer');

  const lines = [
    { name: 'topic/setup', tinybars: feeTinybars(topicSetupHbar, '--topic-setup-hbar') },
    { name: `HCS messages (${messages})`, tinybars: feeTinybars(hcsFeeHbar, '--hcs-fee-hbar') * BigInt(messages) },
    { name: 'repayment value', tinybars: repayment },
    { name: 'EVM maximum fee', tinybars: feeTinybars(evmMaxFeeHbar, '--evm-max-fee-hbar') },
    { name: 'headroom', tinybars: feeTinybars(headroomHbar, '--headroom-hbar') },
  ];

  const total = lines.reduce((sum, line) => sum + line.tinybars, 0n);
  const breakdown = {
    maxFeeHbar: format(max),
    lines: lines.map((line) => ({ name: line.name, hbar: format(line.tinybars), tinybars: line.tinybars.toString() })),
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
