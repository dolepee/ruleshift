# RuleShift — submission copy

**One line.** An agent that protects a loan before the rules change, not after the price moves.

**What it does.** A lending market can make a healthy loan liquidatable without the price moving: governance lowers the liquidation threshold. RuleShift reads the notice, a model extracts the change, audited rules verify the extraction against the text, and the agent checks the chain to confirm the change is really queued, at that value, at that moment. Only then does it decide. REPAY when a queued change would push a specific loan under 1.0 and the repayment fits inside the cap configured at test-market deployment and funded by the agent. HOLD when the change cannot touch existing positions. ESCALATE to a human when the amount needed exceeds the cap. REFUSE when a convincing memo has nothing queued behind it.

**What is real.** On Hedera testnet, two identical loans at 1.043496. A queued change from 72% to 68%. The agent paid 3,380,000 tinybars (0.0338 HBAR) before the change landed, taking the protected loan to 1.08 while the threshold was still 72%. After activation: protected 1.02, control 0.985524 — eligible for liquidation, and not liquidated. A second, separate case shows an origination LTV notice producing no transaction at all, with debt unchanged.

**Why the guard matters.** Repayment is payable and atomic, bound to a specific queued proposal and its ETA, and refused unless every preflight check passes on fresh reads: position unchanged, queue unchanged and unused, debt snapshot younger than 15 minutes, cumulative cap not exceeded, amount not above the debt. Every invalid path reverts with a custom error, so a refused payment cannot take the money and leave the debt alone.

**Honest limits.** The market is ours, one asset, one borrower pair, one metric. No liquidator bot: the control loan becomes eligible, it is never liquidated. Testnet only. The recorded repayment is real; the model runs in the repository are local proof, labelled as such.

**Stack.** Solidity 0.8.26 on Hedera EVM, Node 24, viem and ethers, a deterministic decision engine with 54 tests, and a read-only comparison page that reads the chain in the browser with no key.
