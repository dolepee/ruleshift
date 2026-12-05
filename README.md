# RuleShift

Protect a loan before the rules change, not after the price moves.

If you borrow against crypto, a change in lending rules can put your loan at risk even when the price stays flat. RuleShift checks the change against Hedera before deciding whether a repayment is justified.

## Check a rule before it affects your loan

**Current release:** [Open RuleShift](https://ruleshift.dolepee.com/) · [Matching source branch](https://github.com/dolepee/ruleshift/tree/website/borrower-flow).

1. Use Check to paste a public notice. The sample buttons select Browser rules and do not use the model. Choose AI extraction for unfamiliar wording; its allowance is shared.
2. Check the extracted value against the queue for the RuleShift Hedera test market. If the extracted clause states a starting liquidation threshold, it is compared with the block’s active threshold. A match does not authenticate the notice or authorize spending. A stale result can be rechecked without calling AI again.
3. Model a sample loan and [compare protection options](https://ruleshift.dolepee.com/compare/). These are simulations, not a trade or a transaction.
4. Open [Receipts](https://ruleshift.dolepee.com/evidence/#combined-title) for the actual testnet repayment and [Replay](https://ruleshift.dolepee.com/replay/) for the earlier walkthrough. The live checker’s market and the combined proof’s isolated market are separate.

**Who signs?** The borrower does not connect a wallet to analyze a notice. In the recorded testnet repayment, RuleShift’s designated agent signed and paid from its funded testnet wallet. This release cannot connect a borrower wallet, add collateral, or route a swap.

## Proven on Hedera testnet

**Latest combined run.** Two matched loans in a separate test market began at **1.043496**. HCS recorded intent about **37 seconds** before a **0.0338 test HBAR** repayment. The 68% threshold activated about **8 minutes 15 seconds** after payment. At the same activation block **43973354**, the protected loan was **1.020000** and the untouched loan **0.985524**. The [latest Receipts card](https://ruleshift.dolepee.com/evidence/#combined-title) verifies both historical loan balances; `node scripts/verify-matched-balances.mjs` runs the same read-only check. The untouched loan became eligible for liquidation but was not liquidated.

[Intent · 8](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11743470/messages/8) · [Payment](https://hashscan.io/testnet/transaction/0x87b8aac3b33608a39ec3195e0729303bc0311e00ea6bf53611d796e5c1dbcfe3) · [Outcome · 9](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11743470/messages/9) · [Activation](https://hashscan.io/testnet/transaction/0xedee08b092eb7f1da9565cc98456d678aaa4a38c021455181db299c51f9a73cb).

[HCS sequence 10](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11743470/messages/10) repeats sequence 9’s outcome with identical bytes and the same repayment transaction. It is not a second payment. The existing `npm run verify:live` defaults to the earlier HCS 6/7 run, not this matched-loan run.

**Earlier recorded replay.** Two identical loans at a 72% liquidation threshold, one cut to 68%, no price move:

| Recorded demonstration | Result |
| --- | --- |
| Both matched loans before the change | Health factor 1.043496 at a 72% threshold |
| Protected loan | 0.0338 test HBAR repaid 138.2 seconds before the 68% rule took effect; final health 1.020000 |
| Matched control | Untouched; final health 0.985524, eligible for liquidation but not liquidated |

[Queue](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0xeee90425b5061537b49896180c59847cab02ec22541d1786e3db4053d49cc959) · [Payment](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0xbad4d17bb425905f6ad3a0eb16e792c54c2cba521019809731cf445060556df4) · [Activation](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x04c9e48d5931cb2a1d13c7593540f919c12639e5cc1c266ada9ca0faa46d5f26) · [Origination proposal](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x119179b72a64797d8f2c87309326b2de1a6443d34cc98e59e12ab8ef3b7c6cec).

**Recorded before payment.** In a separate testnet run, HCS sequence 6 recorded the intent — binding 1 test HBAR of starting debt, the borrower, the market, the cap and the exact queue transaction — **8.4 seconds before** a repayment of **4,942,971 tinybars (0.04942971 test HBAR)** settled. Sequence 7 links that intent to the payment and records **0.95057029 test HBAR** remaining. The threshold change activated 926 seconds after the payment, 57 seconds after its ETA.

[HCS intent · sequence 6](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11743470/messages/6) · [Queue transaction](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0xd8a4dee2ae6579b455805bc945ca802e448598e97dc99c774a96f0a6136ad832) · [Successful repayment](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x0db1d88db5410874af680a446a94c24b7923c63d1c1447bdbad1343985a0956e) · [Activation](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x1e45961ea48e9190a779a00beaada0e414633dd90ccaddc5a569d428e8c8c347) · [Linked outcome · sequence 7](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11743470/messages/7).

In two further live attempts, a setup proposal that raised the threshold led to HOLD, and an ambiguous "LTV" notice led to REFUSE: the agent sent neither an HCS message nor a repayment. The setup proposal was a separate transaction. Both runs use a purpose-built test market, not a production lending integration, and the HCS receipt proves the amount, the queue, the debt before and after and the ordering — not that the decision was correct. The earlier partial run is kept in [evidence history](docs/prospective-hcs.md).

## Run and verify RuleShift

The browser flow above and the command line below serve the same purpose: explain the decision and make its evidence inspectable. The command line can also exercise the testnet execution agent; explicit send settings and a funded testnet signer are required.

1. `npm ci` then `npm test`. The install fetches the locked dependencies. The tests run locally with no keys, live network calls, testnet spend, or paid model calls; see the runner's summary for the current count.
2. `node scripts/agent.mjs --notice "Governance moves the liquidation threshold from 72% to 68% next Friday." --target local --fixture-model fixtures/extractions/threshold-68.json` — keyless full pass: recorded extraction, rules, queue read, decision, payment on an in-process chain. Drop `--fixture-model` to call a real model instead, which needs a model key.
3. `node scripts/agent.mjs --notice "Bonzo lowers the origination LTV for new HBAR loans to 60%." --target local --fixture fixtures/governance/origination-60.json --fixture-model fixtures/extractions/origination-60.json` — the no-payment case, keyless.
4. `npm run smoke:offline` runs the prospective runner against loopback mirror and RPC servers, `npm run simulate:full` drives the real send path on an in-process chain to `VERIFIED` and re-checks it with the read-only verifier, and `npm run demo:resume` replays a checked-in run read-only to `VERIFIED`; none reads a key or sends anything. `npm run verify:live` re-checks the verified 2026-12-05 run from its identifiers alone and prints `VERIFIED`.
5. Read `evidence/matrix.md` for the eleven cases and the command behind each, then `evidence/export-repay.json` and `evidence/export-hold.json` for the recorded run.

| Step | Model key | Wallet key | Network |
|------|-----------|------------|---------|
| `npm test` | no (fixture-backed) | no | no |
| `npm run simulate:full` | no | no | no (in-process chain) |
| `--target local --fixture-model <file>` | no | no | no |
| `--target local` (real model) | yes | no | model endpoint only |
| `--target testnet` (read-only, real model) | yes | no | testnet RPC and model endpoint |
| `--target testnet --send` | yes, unless `--fixture-model` | `AGENT_KEY` | testnet RPC |
| The public site | no user key; optional capped AI | no | Hedera reads; optional inference |

## Reproduce without keys

After installing dependencies on Node 24:

```sh
npm ci
npm test
node scripts/receipts.mjs
node scripts/agent.mjs --notice "Governance moves the liquidation threshold from 72% to 68% next Friday." --target local --fixture-model fixtures/extractions/threshold-68.json
node scripts/agent.mjs --notice "Bonzo lowers the origination LTV for new HBAR loans to 60%." --target local --fixture fixtures/governance/origination-60.json --fixture-model fixtures/extractions/origination-60.json
```

The first command installs dependencies. The tests and fixture-backed agent examples use a local in-process chain without model calls or network writes. The receipt command reads the public Hedera mirror and does not modify files unless given `--write`. Expect `VERIFIED_PARTIAL` for REPAY and `VERIFIED_PROPOSAL` for HOLD, as defined in [receipt verification](evidence/receipts/README.md).

## Governance watcher and spending limit

- `npm run watch:demo` shows an offline two-pass example with an older event and a new event. `node scripts/watch.mjs --poll --interval 10 --max-polls 2` reads actual Hedera testnet history without a wallet or chain writes. The live smoke found historical events; no new proposal arrived during it. The watcher observes events, not payments.
- When the required amount exceeds the verified remaining cap, the agent escalates without sending a transaction. The handoff lists the configured cap, the amount still available, the exact shortfall, and the projected health if the available amount were used. That projection is not execution or approval.

## How the decision works

The model extracts the change from the notice. The rules check the extraction against the source text. Chain state, not the notice, determines which change is actually queued. The agent uses deterministic math and checks freshness, amount and the deployment cap. Affected loans can lead to **REPAY**, harmless changes to **HOLD**, a required amount over cap to **ESCALATE**, and a mismatch to **REFUSE**. The payable contract either records the repayment and reduces the debt together or reverts. See [the market](contracts/RuleShiftMarket.sol), [the agent](scripts/agent.mjs), and [the test matrix](evidence/matrix.md).

## Evidence limits

This is a purpose-built Hedera test market, not a production lending protocol. The earlier replay’s recorded control uses an exported snapshot, not an independently verified archival read. The linked repayment is real and precedes activation; the historical receipt does not establish when the agent decided. HOLD verifies the distinct origination proposal and absence of a linked payment in the receipt, not the absence of all other transactions. The control was not liquidated. The cap is configured on the test market, not a separate allowance set by each borrower.

## Production deployment

The public site runs on the existing Cloudflare Pages project at `ruleshift.dolepee.com`. The Pages Function forwards only `/api/analyze` to the existing analyzer Worker through one service binding; that Worker keeps the same shared allowance. Pages hosts source-pinned static assets staged by `node scripts/prepare-pages.mjs`. Alternate public entry URLs redirect to the custom domain.

## License

RuleShift is released under the [MIT License](LICENSE). Dependencies retain their own licenses.
