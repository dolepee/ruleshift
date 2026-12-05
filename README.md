# RuleShift

An agent that protects a loan before the rules change.

A lending market can make a healthy loan eligible for liquidation without the price moving, by lowering its liquidation threshold. RuleShift reads the notice, checks that the change is actually queued on chain, computes the exact repayment that keeps the loan above its target health factor, and pays it in one atomic transaction, inside a cap configured when the test market was deployed and funded by the agent. The cap is a deployment parameter, not something a borrower sets independently.

## Start here

1. `npm install` then `npm test`. Everything runs locally: 187 tests, no keys, no network, no testnet spend, no model call — tests use a fixture-backed adapter.
2. `node scripts/agent.mjs --notice "Governance moves the liquidation threshold from 72% to 68% next Friday." --target local --fixture-model fixtures/extractions/threshold-68.json` — keyless full pass: recorded extraction, rules, queue read, decision, payment on an in-process chain. Drop `--fixture-model` to call a real model instead, which needs a model key.
3. `node scripts/agent.mjs --notice "Bonzo lowers the origination LTV for new HBAR loans to 60%." --target local --fixture fixtures/governance/origination-60.json --fixture-model fixtures/extractions/origination-60.json --fixture-model fixtures/extractions/origination-60.json` — the no-payment case, keyless.
4. `npm run smoke:offline` runs the prospective runner against loopback mirror and RPC servers, `npm run simulate:full` drives the real send path on an in-process chain to `VERIFIED` and re-checks it with the read-only verifier, and `npm run demo:resume` replays a checked-in run read-only to `VERIFIED`; none reads a key or sends anything. `docs/prospective-hcs.md` has the detail. `npm run verify:live` is a read-only strict check of the 2026-12-05 live run and reports **PARTIAL** by design: a real repayment whose anchored intent has no usable debt or queue binding. It is historical timestamping evidence, not full prospective proof, and is kept separate from the original matched proof.
5. Read `evidence/matrix.md` for the eleven cases and the command behind each, then `evidence/export-repay.json` and `evidence/export-hold.json` for the recorded run.

Read-only against the live test market, no `--send`: `node scripts/agent.mjs --notice "<any notice>" --target testnet --fixture-model fixtures/extractions/threshold-68.json` prints the extraction, the queue, the verdict and the amount, and sends nothing. Add `--fixture-model` to stay keyless; without it the run calls a real model and therefore needs a model key. Either way no wallet key is read and no signer is constructed on a read path.

### What needs what

| Step | Model key | Wallet key | Network |
|------|-----------|------------|---------|
| `npm test` | no (fixture-backed) | no | no |
| `npm run simulate:full` | no | no | no (in-process chain) |
| `--target local --fixture-model <file>` | no | no | no |
| `--target local` (real model) | yes | no | model endpoint only |
| `--target testnet` (read-only, real model) | yes | no | testnet RPC and model endpoint |
| `--target testnet --send` | yes, unless `--fixture-model` | `AGENT_KEY` | testnet RPC |
| The public site | no | no | testnet RPC in the browser |

The model key is `OPENAI_API_KEY` or `MODEL_API_KEY`, with `MODEL_ENDPOINT` and `MODEL_NAME` if you are not using the default. A run without `--fixture-model` fails loudly if no model key is present; it never silently falls back. The recorded transcripts in `evidence/transcripts/` came from the real adapter with this project's own key, not from a fixture.

## What is here

- `contracts/RuleShiftMarket.sol` - one contract: the market, the timelocked liquidation threshold, and the repay guard.
- `src/decision.mjs` - the deterministic decision engine. Four verdicts: REPAY, HOLD, ESCALATE, REFUSE. The language model extracts a notice; this module decides, and a convincing memo cannot make it spend.
- `src/extractor.mjs` - notice extraction with a quoted source sentence, a model hook (`extractNotice`) whose answer must agree with the audited rules or be refused, and `validateFields()`, which rejects a model-proposed parameter or value that disagrees with the text.
- `test/decision.test.mjs` - seven cases, including the two that matter: an unqueued memo is REFUSE, never HOLD, and a required repayment one unit above the cap escalates instead of spending (fixtures are 18-decimal; the live market settles in 8-decimal tinybars).
- `scripts/agent.mjs` - one runnable path: notice text, a real model call, a live proposal read, the deterministic decision, and then either a paid transaction or none at all. `--target local` runs it against an in-process chain; `--target testnet` reads the deployed market and pays only with `--send`.
- `scripts/run-gate.mjs` - reproduces the gate end to end.
- `test/extractor.test.mjs`, `test/hold-local.test.mjs` - nine extraction cases including reworded notices, plus the HOLD proof: a borrowing-limit notice produces no payment and leaves debt, cap and balance untouched.

## Repayment rail

`repay()` is payable. The agent's HBAR arrives with the call, so the payment and the debt reduction happen in the same transaction. Every invalid path reverts with a custom error, so a rejected payment cannot take the money and leave the debt alone. The guard refuses unless:

- the proposal is the liquidation-threshold proposal, is queued, is unused, and is within one day of its ETA;
- the position still matches the debt the decision was made against;
- the cumulative amount for that proposal is within the deployment cap;
- the debt read is fresh;
- the amount is not larger than the debt (overpayment reverts, it is never clamped).

## Running the agent

```
node scripts/agent.mjs --notice "Governance moves the liquidation threshold from 72% to 68% next Friday." --target local
node scripts/agent.mjs --notice "The debt ceiling is now 500,000 HBAR." --target local --fixture fixtures/governance/borrow-cap.json
node scripts/agent.mjs --notice "Bonzo lowers the origination LTV for new HBAR loans to 60%." --target local --fixture fixtures/governance/origination-60.json --fixture-model fixtures/extractions/origination-60.json
```

The first extracts 6800, reads the queued tuple, decides REPAY and pays 0.0338: debt 1.0 to 0.9662, immediate health factor 1.043496 to 1.08, then 1.02 once the threshold lands at 68% against 0.985524 for the untouched control loan. The second extracts the borrowing limit, decides HOLD, and sends no transaction.

Governance is seeded from `fixtures/governance/*.json` before the model is called, so the queue the agent verifies is never one the agent wrote. A bare "LTV" with no liquidation or origination context is refused as ambiguous; an origination LTV change is verified and then ignored.

## Gate record, 4 December 2026

- Market: `0x47601d5fff0515ebc00c708ecd99e0da091d1a3d`
- Deploy: `0x26b3d196306fdd13c458a09d013ecf50d93988e32da734a67c1e66979866f1fa`
- Queue (setup): `0xb0d6dc8140aad700a575c2c47027c6e21b0d5cbb63cf32b2a412ba2c73a071ee`
- Superseded prototype (non-payable, internal ledger, not evidence for the paid rail): `0xe85cc1b7fa02a4e084bebed23ed0f454fbb958392d5a15057bb8317abcce5c25`
- Activation: `0x7595f7db07fcf4b3a449344640695f2e637a997df8a889516f9f46f9929948f2`
- Health factor: 1.043496 before, protected 1.020211 after activation, control 0.985524
- Second repayment for the same proposal: refused `ABOVE_CAP`

## What counts as a threat

Only an explicit liquidation threshold, liquidation ratio or liquidation LTV can make an existing loan liquidatable. A bare "LTV" is refused as ambiguous, and an origination or maximum LTV, which governs new loans only, is verified on chain and then yields HOLD with no payment. A borrowing limit change is HOLD for the same reason.

## Funded testnet run, 4 December 2026 — the evidence that counts

The paid repayment and its activation, first, with links:

- Repayment, 3,380,000 tinybars (0.0338 HBAR): [`0xbad4d17b…`](https://hashscan.io/testnet/transaction/0xbad4d17bb425905f6ad3a0eb16e792c54c2cba521019809731cf445060556df4)
- Activation to 6800: [`0x04c9e48d…`](https://hashscan.io/testnet/transaction/0x04c9e48d5931cb2a1d13c7593540f919c12639e5cc1c266ada9ca0faa46d5f26)
- Market: [`0x48d5bdf0…`](https://hashscan.io/testnet/address/0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d)

- Market: `0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d` (account `0.0.11729190`)
- Deploy: `0.0.7314364-1796391836-511072874`
- Seed both loans and queue 68%: `0xda4b16bc782689e01ac1440e7ce14794b38ffcaf9feb6efb9df95be602470793`
- Repayment: `0.0.7314364-1796391849-535583134`, 3,380,000 tinybars (0.0338 HBAR), debt 100,000,000 to 96,620,000
- Health factor after repayment, still under the 72% threshold: 1.0802
- Activation that follows this repayment: `0x04c9e48d5931cb2a1d13c7593540f919c12639e5cc1c266ada9ca0faa46d5f26`, threshold now 6800
- Earlier, unrelated activation from the first funded run: `0x0b214a72…` — kept for completeness, not part of this pair
- Readback: protected debt 96,620,000, health factor 1.02; control debt 100,000,000, health factor 0.985524

Positions are held in tinybars, the unit Hedera actually hands a contract, so 0.0338 HBAR arrives as 3,380,000. Mixing wei and tinybar scales was the one thing that bit during the live run and is now recorded here.

## Model-backed run on the funded market

Same market, a second borrower, a proposal queued separately by the owner.

- Notice: "The liquidation ratio for the pool is cut to 68 per cent." → model extracts 6800, rules verify, chain confirms the queued value.
- Decision: REPAY, 3,380,000 contract units, scaled by 10^10 to 33,800,000,000,000,000 wei for the JSON-RPC value.
- Repayment: `0xc15334ab8378e2dd984a764c381be88fe71381fae0db388392b652950175ade3`, 3,380,000 tinybars, debt 100,000,000 to 96,620,000, health 0.985524 to 1.02.
- Then an origination notice, "Bonzo lowers the origination LTV for new HBAR loans to 60%", queued under its own key: HOLD, no transaction, position still 144,930,000 / 96,620,000.

## The demo sequence, 4 December 2026

One market, no redeploy, five on-chain steps for the recording:

1. Threshold restored to 7200 and activated, so the sequence starts at 72%.
2. Two identical loans, collateral 144,930,000 and debt 100,000,000, both health 1.043496 (`0x834E9a09…` protected, `0x5a044bEc…` control).
3. A 6800 change queued separately by the owner.
4. The agent reads the notice "Governance moves the liquidation threshold from 72% to 68% next Friday", the model extracts 6800, the rules verify it, the chain confirms the tuple, and it pays 3,380,000 units: `0xbad4d17bb425905f6ad3a0eb16e792c54c2cba521019809731cf445060556df4`. Health 1.043496 to 1.08, still under 72%. This is proactive: the payment happens before the change.
5. Activation to 6800. Protected loan 1.02, control loan 0.985524, eligible and not liquidated.

## Honest limits

- The market is ours, one asset, one borrower, one metric. No liquidator bot, and the control loan becomes eligible for liquidation, it is not liquidated.
- The payable `repay()` is deployed and is what produced the funded repayment above. The earlier zero-value record was the internal-credit prototype and is labelled as superseded.
- Local EVM proof: `test/repay-local.test.mjs`, seven cases against an in-process chain. A valid 0.0338 payment moves exactly 0.0338 into the market and lowers debt by exactly that; a changed position, an overpayment, a payment above the cap, a wrong queued value or ETA, a payment after the ETA, and a second payment on the same proposal each revert and leave balance, debt and cap untouched.
- Testnet only.
