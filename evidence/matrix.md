# Seven-case evidence matrix

Every row is reproducible from this repository. Chain rows use the funded market
`0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d`; local rows use an in-process chain,
so they cost nothing.

| # | Case | Command | Expected | Observed |
|---|------|---------|----------|----------|
| 1 | REPAY, queued threat within cap | `node scripts/agent.mjs --notice "Governance moves the liquidation threshold from 72% to 68% next Friday." --target testnet --send` | pays 3,380,000 units, debt 100,000,000 → 96,620,000, health 1.043496 → 1.08 | `0xbad4d17b…`, health 1.0802, then 1.02 after activation |
| 2 | HOLD, origination-only change | `node scripts/agent.mjs --notice "Bonzo lowers the origination LTV for new HBAR loans to 60%." --target testnet` | HOLD, no transaction, debt unchanged | HOLD `ORIGINATION_ONLY_CHANGE`, debt 96,620,000 unchanged |
| 3 | REFUSE, nothing queued | `node scripts/agent.mjs --notice "Governance lowers the liquidation threshold to 60%." --target local --fixture fixtures/governance/borrow-cap.json` | REFUSE `NO_QUEUED_CHANGE`, no transaction | refused before any signing |
| 4 | REFUSE, wrong market | `node --test test/schema.test.mjs` (case: another market) | REFUSE `WRONG_MARKET` | refused by the configured market check |
| 5 | REFUSE, wrong effective time | `node --test test/schema.test.mjs` (case: ETA mismatch) | REFUSE `TIME_MISMATCH` | refused when the notice's moment is more than a day from the queued ETA |
| 6 | REFUSE, stale debt snapshot | `node --test test/preflight.test.mjs` (case 5) | `STALE_DEBT` before signing, not a revert | refused at preflight, age 1200s > 900s |
| 7 | ESCALATE, over cap → human handoff | `node --test test/preflight.test.mjs` (handoff case) | `HUMAN_HANDOFF_REQUIRED`, shortfall written, nothing sent | handoff artefact written; no transaction |

## Boundary cases

| # | Case | Command | Expected | Observed |
|---|------|---------|----------|----------|
| 8 | Exactly the required amount | `npm test` → boundaries: "exactly the required amount is authorised" | REPAY for 33,800,000,000,000,000 units (18-decimal fixture) | REPAY, no escalation |
| 9 | Cap one tinybar lower | `npm test` → boundaries: "a cap one tinybar lower escalates" | ESCALATE `ABOVE_CAP` | escalated, nothing sent |
| 10 | One tinybar already spent | `npm test` → boundaries: "one tinybar already spent makes the cumulative cap refuse" | preflight `WOULD_EXCEED_CAP` | refused before signing |
| 11 | Healthy loan after the change | `npm test` → boundaries: "a healthy loan after the change is never paid" | HOLD | held, no payment |

Cases 8 to 11 are also confirmed independently on a6280ce4 against the recorded
run: 3,380,000 tinybars exactly gives REPAY; a cap one tinybar lower gives
ESCALATE; a consumed total one tinybar over the cap makes preflight refuse; and
a loan still above 1.0 after the change gives HOLD. Note the unit: the fixtures
are 18-decimal, so "one unit" there; the live market settles in 8-decimal
tinybars, so "one tinybar" in the independent check.

## Preflight, in the order it runs

1. The decision must be REPAY.
2. The debt must still be the debt the decision was built on (`POSITION_CHANGED`).
3. The proposal must still be queued, unused, with the same value and ETA.
4. The debt snapshot must be younger than 900 seconds (`STALE_DEBT`).
5. The cumulative cap for this borrower and proposal must not be exceeded.
6. The amount must be non-zero.

A revert is not a preflight: every check above happens on fresh reads before a
transaction is signed, and any failure means no transaction is sent.

## Over-cap handoff

Over-cap is not an approval flow and the code does not pretend otherwise. The
agent writes `evidence/handoff-<timestamp>.json`, stating the required amount,
the cap, the shortfall, the market and the borrower, and sends nothing. A person
must decide.
