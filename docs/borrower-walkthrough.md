# RuleShift recording runbook

Record the same borrower workflow anyone can try. Target **2 minutes 35 seconds**, at least 720p, your own narration, and no music.

| Time | On screen | Point to make |
| --- | --- | --- |
| 0:00–0:20 | [Analyze a notice](https://ruleshift-analyze-preview.qdworld001.workers.dev/analyze/) | A healthy loan can become eligible for liquidation even if price never moves. |
| 0:20–1:00 | Load the sample and run it once live. Show the exact quote, proposed value, queued value, and decision. | Luna reads the notice. The live Hedera queue decides what we can trust. In the verified case, 68% in the notice disagreed with 69% in the queue, so RuleShift refused. If the queue has changed, show and describe the actual result instead. |
| 1:00–1:45 | [Verify receipts](https://ruleshift-analyze-preview.qdworld001.workers.dev/evidence/), then the prior repayment and activation | The funded testnet agent paid 0.0338 test HBAR 138.2 seconds before activation. The protected loan ended at health 1.020000; the untouched control was 0.985524, eligible but not liquidated. This payment is from a previous live run. |
| 1:45–2:15 | HCS intent 6 and outcome 7, from a separate run | The intent was recorded 8.4 seconds before the separate payment. The outcome links payment to that intent. HCS shows the order and linkage, not that the decision was right. |
| 2:15–2:35 | Return to the borrower page | No wallet to analyze. The agent signs and pays from its funded testnet wallet under the market spending cap. A proposed action over cap is held for human review. The comparison does not deposit collateral or swap. |

**Fallback:** If Luna is unavailable, go to [Check with browser rules](https://ruleshift-analyze-preview.qdworld001.workers.dev/check/) and run the supported notice or active-threshold check against live Hedera. Say it uses browser rules, not a fresh model call. Then verify the historical receipts. Do not rerun live model analysis repeatedly or send a new transaction for the recording.
