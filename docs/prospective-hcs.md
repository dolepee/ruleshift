# Prospective HCS intent and linked outcome

Status: offline implementation, deterministic tests, no testnet writes yet.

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

## Aggregate budget

`--max-fee-hbar` is one ceiling for the whole run, not a per-operation setting.
Before anything is written, `src/budget.mjs` plans and sums, in whole tinybars:

- topic/setup (explicit `--topic-setup-hbar`, default 0: this runner does not create topics),
- both HCS messages, at an explicit `--hcs-fee-hbar` each,
- the repayment value itself,
- an explicit EVM maximum fee (`--evm-max-fee-hbar`, also applied as the
  transaction's `maxFeePerGas` over the gas limit),
- explicit headroom (`--headroom-hbar`).

If the sum exceeds the ceiling the run is refused with the breakdown. On the send
path the payer's mirror balance must also cover the planned total; nothing here
buys or converts HBAR. At the current figures the plan is 0.7338 HBAR against a
1 HBAR ceiling.

## Cost estimate for one live run

- HCS topic creation: roughly 0.05–0.1 HBAR depending on the current fee schedule.
- Two consensus messages: 0.1 HBAR at the explicit 0.05 HBAR per-message ceiling.
- One repayment on the existing market: 0.0338 HBAR plus at most 0.5 HBAR of gas
  at the explicit EVM ceiling.
- 0.1 HBAR of named headroom.

Expected total under 0.75 HBAR. Recommended ceiling for the authorisation: 1 HBAR.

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

Dry run against the recorded market (testnet, read-only), from the checked-in
sample input:

```
node scripts/prospective-run.mjs --decision fixtures/decision-sample.json --no-model \
  --proposal-tx <queue hash> --topic 0.0.999001 --payer 0.0.11726386
```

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

## Live run blockers

The live path stays parked until the exact-sequence read, the read-only resume
command and the existing gates have all been reviewed. No testnet write has been
made.

1. An HCS topic in the payer's account, and its topic id.
2. Operator key for the payer, used only to submit messages and to pay; the owner
   holds it, and it never enters the repository or a browser.
3. An agreed HBAR cap (1 HBAR suggested) before any write.
4. A fresh queued proposal and a funded borrower: the recorded market's cumulative
   cap for that borrower is already spent, so the run needs a new proposal and a
   borrower with an unspent cap.
