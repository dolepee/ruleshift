# Prospective HCS intent and linked outcome

Status: offline implementation, deterministic tests, and **two** live testnet runs
on 2026-12-05 — the second is **VERIFIED**, the first remains **PARTIAL**. Keep the
verified run separate from the original matched proof when citing evidence.

## Live run 2, 2026-12-05 — VERIFIED

Topic `0.0.11743470`, market `0.0.11729190`, payer `0.0.11726086`.

| Step | Record | Consensus time |
| --- | --- | --- |
| Queue (propose 6800 → 6690) | `0xd8a4dee2ae6579b455805bc945ca802e448598e97dc99c774a96f0a6136ad832` | `1796471681.303122197` |
| Intent | sequence **6**, digest `961771c9…258c4` | `1796472001.725108449` |
| Repayment 4,942,971 tinybar | `0x0db1d88db5410874af680a446a94c24b7923c63d1c1447bdbad1343985a0956e` | `1796472010.163015548` |
| Outcome | sequence **7**, digest `577c25f9…f012` | `1796472016.522911822` |
| Activation | `0x1e45961ea48e9190a779a00beaada0e414633dd90ccaddc5a569d428e8c8c347` | `1796472936.564937942` |

Borrower `0xf7B6dE58C7a08F38F46Ab445D57eb427FD634462`, debt 1.00000000 →
0.95057029, cap 5,000,000 with 4,942,971 consumed, ETA `1796472880`. Order is
strict: queue → intent → repayment → outcome → activation, activation after the
ETA. The intent carries the debt snapshot, the market address and the queue
transaction hash, so each claim is checked against a record rather than a
constant.

```
node scripts/resume-proof.mjs --run evidence/full-run.json   # VERIFIED, exit 0
```

That command reads only; it has no key and cannot send.

## Refusal legs, live on 2026-12-05

Two real runs against the same topic and market. In both the agent itself wrote
nothing: no HCS message and no repayment. The queued proposal behind the HOLD case
was placed by the separate setup step, which is where every queue write in these
runs comes from — it is not an agent action.

| Case | Queue | Result | Topic messages | Payments |
| --- | --- | --- | --- | --- |
| HOLD — setup queues a raise 6690 → 6900 | `0x328367ce…20354a` | `REFUSED: nothing to send: verdict HOLD` | 7 before, 7 after | none |
| REFUSE — notice says only "LTV" | same setup queue | `REFUSED: extraction refused: AMBIGUOUS_LTV` | 7 before, 7 after | none |

The topic sequence count is the evidence: a refusal writes neither an intent nor an
outcome, and no repayment transaction exists for either attempt. This is the
behaviour the suite asserts in-process; here it is observed on the network.

## Live run 1, 2026-12-05 — PARTIAL (superseded)

A single testnet run reached topic `0.0.11743470`: intent at sequence 2, outcome at
sequence 5, a successful repayment of 3,380,000 tinybars (0.0338 HBAR) at
`0x804199da…d5bd0b`, and a successful activation. The payment, its amount,
borrower and the tuple it carried are real, and the outcome at sequence 5 links to
the intent it names.

It is not a full prospective proof, and the evidence says so:

- the anchored intent carries `"debt":"undefined"` — the live driver read the
  borrower's debt from a failed call and stringified the result;
- it has no `contractEvm`, so it does not bind the market address it paid;
- it has no `proposal.txHash` or `proposal.at`, so it carries no queue binding and
  its order cannot be checked against the queue transaction.

Strict verification therefore returns `PARTIAL` and exits non-zero:

```
npm run verify:live     # read-only; no key, no send
```

`scripts/verify-hcs-run.mjs` takes identifiers only from the run file. It reads the
intent at its exact sequence, fetches the queue transaction by the hash the intent
itself carries, and derives every payment expectation from the anchored intent. A
missing or non-numeric debt, or a missing queue binding, is a failure — never a
skipped arithmetic check, and never a hardcoded constant. Earlier versions of this
script compared against a hardcoded debt and injected the expected hash into the
record it reported; both are gone.

The raw mirror responses — the five topic messages as base64 and the contract
results for the queue, refresh, repayment and activation — are preserved verbatim
in `evidence/live-hcs-raw.json`. `evidence/live-hcs-run2.json` keeps the run facts
and carries `status: "PARTIAL"`.

For judge references: the prospective mechanism's clean evidence is the
deterministic suite, `npm run smoke:offline` and the checked-in rehearsal resume.
The original matched proof (`evidence/matched-run.json`, `npm run proof`) is a
separate, unchanged artifact. Do not cite the live run as `VERIFIED`, do not merge
this branch on the strength of it, and do not rewrite or amend the topic.

## Flow

1. **Intent** — canonical, versioned, sealed. Binds network, topic id, submitter,
   market, contract id and its EVM address, borrower, the queued rule (key, value,
   ETA, the queue transaction hash and its consensus time), the expected debt, the
   exact amount in tinybars, the cap, the decision reason and target health, the
   notice hash, the creation time and a nonce.
   Written to the topic before any payment. Every expectation used after the send
   is read back out of this anchored message, never from the caller's object.
2. **Guard re-read** — after the intent's consensus timestamp is known, every guard
   is read again: exact proposal key, queue value and ETA, queued and unused flags,
   position debt, a finite non-negative debt-snapshot age of at most 900 seconds,
   and a remaining cap that covers the exact repayment. Each is a positive
   statement: a missing field, an `undefined` unused flag or an absent cap refuses
   the run. Any change aborts the flow and no payment follows.
3. **Payment** — exactly one call, for the amount the intent names. A failure here
   stops everything; there is no compensating transfer.
4. **Outcome** — sealed, referring to the intent digest and to the real successful
   transaction. Verified link: intent digest, transaction hash, amount equals the
   intent amount, repaid borrower and amount equal the intent, debt after follows
   from the amount.
5. **Order** — strict decimal consensus timestamps: queued change < intent <
   repayment < activation, and repayment < outcome. Outcome after activation is not
   required. Missing or out-of-order stamps are rejected. `VERIFIED` is impossible
   unless the activation record itself passes every check.

## Failure rules

- HCS intent failure: no payment. Tested.
- A submitted intent that cannot be read back, or whose payer, topic or bytes do
  not match: no payment. Tested.
- Stale or changed state after the intent: no payment. Tested, including a missing
  remaining cap, an undefined unused flag, a non-finite or negative age, and a cap
  below the exact repayment.
- Outcome anchor failure: the payment stands, the outcome is marked unanchored and
  the note says it must be re-anchored, never re-paid. Tested — the pay adapter is
  called exactly once.
- A storage failure after the send returns `PAID_BUT_UNPROVEN` with the known hash
  and instructions to reconcile from the mirror, never resend. Tested.
- An unreadable repayment or activation after the send keeps the hash and never
  resends. Tested.
- An activation earlier than the repayment, or an activation whose key, value or
  emitter differs from the anchored rule: order violation or unproven, never
  `VERIFIED`. Tested.

## All-in operator plan

`--max-fee-hbar` is one ceiling for the whole run, not a per-operation setting,
and the plan is all-in: it counts the owner-side steps that make the run
possible as well as what the payer's key spends. Before anything is written,
`src/budget.mjs` plans and sums, in whole tinybars:

Owner-side setup, each with a published upper bound:

- topic creation: `--topic-setup-hbar`, default and maximum 0.25 HBAR (0 is
  allowed only when an existing topic is reused);
- queue/setup: `--queue-setup-hbar`, the owner's `propose` (or the combined
  `setup`) transaction, default and maximum 0.15 HBAR;
- debt refresh: `--debt-refresh-hbar`, the owner's `setPosition` call that
  resets `lastDebtRead` before the intent so the 900-second gate can pass,
  default and maximum 0.2 HBAR;
- activation: `--activation-hbar`, the owner's later `activate` transaction,
  default and maximum 0.1 HBAR.

Those bounds are measured, not guessed: on 2026-12-05 testnet gas was priced at
about 1,980 gwei and the charged fees were 0.22300355 for a topic create, 0.1336
for a cold `propose`, 0.1392 for `setPosition` (73,703 gas) and 0.0626 for
`activate` (33,144 gas). The previous 0.1/0.05 lines were two to three times
below the real charge, which is how a run could pass its preflight and then
break the budget on the first owner-side write.

Payer-side spend:

- both HCS messages, at an explicit `--hcs-fee-hbar` each,
- the repayment value itself,
- an explicit EVM maximum fee (`--evm-max-fee-hbar`, also applied as the
  transaction's `maxFeePerGas` over the gas limit),
- explicit headroom (`--headroom-hbar`).

The plan is refused, with the breakdown, if any owner-side figure exceeds its
bound (`OPERATOR_COST_UNBOUNDED`) or if the all-in total exceeds the ceiling.
On the send path the payer's mirror balance must cover the payer side
(`payerTotalHbar`: messages, repayment, EVM fee and headroom); the owner-side
lines are counted in the ceiling but are not held by the payer. Nothing here
buys or converts HBAR.

At the published defaults the plan is 1.4338 HBAR: 0.7 HBAR of owner-side setup
(0.25 topic + 0.15 queue + 0.2 refresh + 0.1 activation) and 0.7338 HBAR of
payer-side spend (0.1 messages + 0.0338 repayment + 0.5 EVM maximum + 0.1
headroom). That is deliberately conservative on the payer side and honest on
the owner side. A clean run measures about 0.73 HBAR in total today (0.223 topic
+ 0.134 propose + 0.139 refresh + 0.169 repay + 0.002 messages + 0.063
activation), so a 1 HBAR ceiling covers one clean sequence and nothing else: a
single retried owner-side write exhausts it. Authorise 1.5 HBAR if a retry must
be survivable, and treat any further step as a stop-and-ask, not headroom to
spend. Every line is a bound; the real cost of each call is recorded from its
receipt on the run.

A reuse is planned explicitly rather than hidden: reusing an existing topic
sets `--topic-setup-hbar 0`, and a proposal already queued sets
`--queue-setup-hbar 0`, each recorded in the printed breakdown. The refresh is
never planned as zero: a live run cannot pass the staleness gate without it, so
only an explicit figure below the bound is accepted.

## Execution and proof are separate

Execution (`src/prospective.mjs`) writes the intent, re-reads guards, pays once and
persists the hash before waiting. Proof (`src/proof.mjs`) is built from mirror
records only: the intent bytes on the trusted topic with the trusted payer, the
repayment record's own calldata and `Repaid` log, the outcome bytes linked to the
intent digest, and strict order across queue, intent, repayment, outcome and
activation.

Uncertain sends are `UNKNOWN_SEND` and are reconciled from the mirror, never
resent. A payment whose record cannot be proven is `PAID_BUT_UNPROVEN`, which says
the money moved.

## Strict record parsing

Both the runner and the read-only check decode the mirror result itself, through
`src/records.mjs`. A record is accepted only when the mirror supplies its exact
hash, `SUCCESS` result, target and contract id, a decodable `repay` call, the
exact decoded arguments, a positive amount, exactly one `Repaid` log with its own
emitter and matching amount, and the debt arithmetic that follows from those
fields. Nothing is defaulted and nothing is derived from the claim it checks: an
earlier version computed `value` from `amount` and checked it against itself, and
that check is gone.

`node scripts/proof-check.mjs [txHash]` proves the recorded repayment from the
mirror with no key and no write. It prints `PROVEN` only when every check passes
and exits non-zero for a missing, unindexed or rejected record. This proves the
repayment only; it does not prove an intent, an outcome, an activation or their
order. Current output: `PROVEN`, at 1796392958.744448897, amount 3,380,000.

## One runner

`node scripts/prospective-run.mjs` is the only path that wires the adapters:
notice (or a `--decision` fixture) → deterministic decision → queue transaction →
intent → topic read → guard re-read → at most one payment → mirror proof →
activation.

- It is read-only by default. `--send` is the only way to write.
- The EVM RPC endpoint must report chain id 296 before a signer is constructed;
  anything else is refused.
- The market is an `ethers.Contract` on that chain, connected to the signer. The
  previous version called `repay` on the wallet object, which cannot work; the
  tests now decode the broadcast transaction and assert its target and calldata.
- `--send` builds `Client.forTestnet()` explicitly, refuses any other ledger id,
  requires the operator account to be exactly the declared `--payer`, requires the
  signer to be the market's `agent`, and applies explicit `Hbar` transaction and
  query fee ceilings.
- Read-only calls retry with bounded backoff; a send is never retried.
- Proof starts from the SDK receipt's exact topic sequence. The runner waits for
  those exact bytes to index (`/topics/{id}/messages/{seq}`) and checks the
  sequence, contents, topic and payer. A topic listing that merely looks healthy
  is not treated as proof that the new message is there.
- The payment returns its hash before the receipt is awaited, and the hash is
  fsynced to `evidence/prospective-store.jsonl` before any further read. The run
  file (`--run-out`, default `evidence/prospective-run.json`) records the exact
  intent sequence, repayment hash and outcome sequence as each one exists.
- A keyless preflight never calls a model: pass `--decision` with `--no-model`, or
  `--fixture-model` with `--notice`. Without either it refuses.

### The queue is authority, a timestamp is not

`--proposal-at` is refused. `--proposal-tx <hash>` fetches the queue transaction
from the mirror and requires `SUCCESS`, the exact market (target and contract id),
a decodable `propose` call, exactly one `Proposed` event from that market, and that
the call, the event and the live `proposals(key)` read agree on key, value and ETA.
The transaction hash and the record's own consensus timestamp are bound into the
intent and used for every order check.

Activation is searched only for that key and value, and only strictly after the
repayment's consensus time, so a stale activation left behind on the reusable
market cannot be mistaken for this run's.

### Offline smoke

```
node scripts/offline-smoke.mjs     # or: npm run smoke:offline
```

Runs the real CLIs against loopback mirror and RPC servers: a keyless
`--decision` preflight with the queue transaction bound (`DRY_RUN`, exit 0), the
same run without `--proposal-tx` (`DRY_RUN_BLOCKED`, exit 3), a raw
`--proposal-at` (refused, exit 2), and the read-only resume command below on the
checked-in rehearsal fixture (`VERIFIED`, exit 0). No key is read, no message is
submitted and no transaction is signed. `--offline-smoke` is loopback-only and
cannot be combined with `--send`.

### Full rehearsal (send path, zero network)

```
node scripts/simulate-full.mjs     # or: npm run simulate:full
```

Runs the real `runProspective` send path to completion: an in-process Ganache chain
deploys `RuleShiftMarket`, the decision is computed from that chain's own state
(72% → 68% yields `REPAY` of 3,380,000), a synthetic topic with its own clock
supplies the intent and outcome sequences, and a real repayment and activation
produce the contract records. The same run is then handed to
`verify-hcs-run.mjs` through a loopback mirror, which must exit 0 with `VERIFIED`.
It also proves the manifest refuses an absent debt snapshot before signing. No
key, no network, no testnet spend, no paid model call; artifacts land in the
gitignored `tmp/simulation/`.

Dry run against the recorded market (testnet, read-only), from the checked-in
sample input:

```
node scripts/prospective-run.mjs --decision fixtures/decision-sample.json --no-model \
  --max-fee-hbar 1.5 --proposal-tx <queue hash> --topic 0.0.999001 --payer 0.0.11726386
```

With a 1 HBAR ceiling the same command now refuses at preflight with the
breakdown, because the bound plan is 1.4338 HBAR: that is the intended outcome
after the 2026-12-05 attempt, where a 1 HBAR authorisation was spent on retries
before the run could finish.

`fixtures/decision-sample.json` is a sample decision, not authority: the queue
transaction hash still has to be bound from the mirror. The command prints the
queue binding, the aggregate budget, the intent it would write and every guard
that blocks the run.

### Read-only resume

```
npm run demo:resume     # checked-in rehearsal fixture, no network
node scripts/resume-proof.mjs --run evidence/prospective-run.json
```

`resume-proof.mjs` takes only the saved identifiers and reads: the intent at its
exact sequence, the repayment by hash, and the activation for that same key,
value and time. It reports `VERIFIED`, `PENDING_ACTIVATION` or `UNPROVEN`. It has
no key, no client and no submit call, so it cannot send a second message or a
payment; `--send` is refused. The rehearsal fixture under
`fixtures/runs/rehearsal/` is synthetic and says so in `run.json` — it exists so
the command has a checked-in input and a deterministic expected verdict.

## Live path status

The live path stays parked. The 2026-12-05 attempt spent 0.6515 HBAR on retries and
produced no messages; the later PARTIAL run above is the only live repayment and it
fails strict verification. A clean run still needs:

1. An HCS topic in the payer's account, and its topic id.
2. Operator key for the payer, used only to submit messages and to pay; the owner
   holds it, and it never enters the repository or a browser.
3. An agreed HBAR cap before any write.
4. A fresh queued proposal and a funded borrower with an unspent cap, plus a fresh
   debt snapshot.
5. A preflight that refuses before the first write when any measured bound would
   breach the ceiling.
