# BillSteady Backend

Supabase backend (Postgres, Edge Functions) for
[BillSteady](https://github.com/Billsteady-xyz/billsteady-web): pay real
Nigerian bills — electricity, airtime, data, school fees — directly from a
Stellar wallet, in XLM or USDC, non-custodially.

## Status: pivoted and rebuilt (2026-11-08), not yet verified against a real Supabase project

BillSteady pivoted from a naira-only, no-crypto bill planner to this. See
[CLAUDE.md](CLAUDE.md) and
[billsteady-landing's CLAUDE.md](https://github.com/Billsteady-xyz/billsteady-landing/blob/main/CLAUDE.md)
for the full reasoning. This README describes the backend as it exists
after that pivot; the prior naira-planner version is still in git history
(commits up to `027c04a`) if useful context, but nothing below assumes it.

### What exists and is actually proven

- **`supabase/migrations/0004_pivot.sql`** — drops `plans`, `reminders`,
  `extension_requests`, and the `auth.users`-driven signup trigger (nothing
  left to plan/remind about, and login no longer goes through Supabase
  Auth — see below). Renames `bills` to `saved_billers` and strips its
  planning columns (amount/due-date/recurrence/paid-so-far — the amount due
  is always looked up live from VTpass now, never pre-stored). Makes
  `users.id` a free-standing uuid (no longer FK'd to `auth.users`) with a
  new `stellar_address` identity column. Adds `biller_settlements`
  (public-read, service-role-write: which on-chain address a biller's
  payment settles to, per asset) and extends `payment_orders` with
  `stellar_address`, `asset_code`, `order_ref` (32 bytes, UNIQUE, must match
  the on-chain `BillPaymentRouter.pay()` call byte-for-byte), and
  `onchain_tx_hash`.
- **Why login isn't Supabase Auth anymore**: Supabase Auth has no Stellar
  provider (checked `supabase/config.toml`'s `[auth.web3.*]` blocks —
  Solana and Ethereum exist, Stellar doesn't). `supabase/functions/sep10-auth/`
  implements SEP-10 (Stellar Web Auth) using `@stellar/stellar-sdk`'s own
  `WebAuth.buildChallengeTx`/`readChallengeTx`/`verifyChallengeTxSigners` —
  not hand-rolled, SEP-10 is a precise spec and getting it subtly wrong is a
  security bug, not a style choice. A verified challenge mints a
  self-issued, Supabase-compatible session JWT
  (`supabase/functions/_shared/supabase-jwt.ts`) with `sub` set to the
  user's `public.users.id`, which is why `auth.uid()` (and therefore every
  existing `auth.uid() = user_id` RLS policy) keeps working unchanged even
  though GoTrue never issued the token — see that file's header comment for
  the full reasoning and what's and isn't confirmed about Supabase
  accepting a token it didn't issue (a documented pattern, not yet
  confirmed against a live project).
- **Real finding while testing SEP-10**: `@stellar/stellar-sdk` 13.3.0's
  `readChallengeTx` grants a **5-minute grace period** past a challenge's
  own expiry before treating it as expired (confirmed by reading the
  compiled source, not assumed from the spec text — see
  `stellar-webauth.test.ts`'s comment on the expiry test, which originally
  waited 1.3s past a 1s timeout and wrongly expected rejection). Worth
  knowing if `sep10-auth`'s challenge timeout is ever tuned down for UX.
- **`supabase/functions/_shared/vtpass.ts`** — bill verification client
  (meter/smartcard number → customer name + amount due, where VTpass
  returns one). Endpoint shape follows VTpass's publicly documented API;
  like `TERMII_BASE_URL` before it, this has **not** been confirmed against
  a real VTpass account (none exists yet — billsteady-backend issue #4).
- **`supabase/functions/_shared/payment-event-indexer.ts`** — parses a
  `BillPaymentRouter.pay()` success event from Stellar RPC's `getEvents`
  shape. Checked against the soroban-sdk-generated snapshot in
  `billsteady-contracts/router/test_snapshots/`: topics are
  `["bill_paid", payer, biller_id]` and the event data is a field-name-keyed
  map `{ order_ref, amount }` — not an ordered array. Both earlier versions
  of this parser (1 topic/4 data, then 2-element array data) would have
  silently rejected every real payment; the tests now build events with the
  SDK's own encoder so that class of mistake cannot recur unnoticed.
- **`supabase/functions/_shared/payment-orchestration.ts`** — the rule that
  makes this honestly non-custodial: VTpass is never called until the
  matching on-chain payment is confirmed and `payment_orders.status` is
  durably `funded`. Tested explicitly, not just by convention — one test
  asserts the actual call order (`markOrderFunded` before `payViaVtpass`,
  every time), another confirms a duplicate/redelivered on-chain event
  (order already `funded`) never triggers a second VTpass payment.
- **`supabase/functions/sep10-auth/`** — the login HTTP handler (GET issues
  a challenge, POST verifies it and issues a session). 8 tests covering the
  full round trip, the unsigned-challenge rejection path, and the CORS
  preflight/error headers a real browser needs before it will send the
  signed-challenge POST cross-origin.
- **`payment-order-state-machine.ts`** — unchanged from the pre-pivot
  version (`quote → funded → paying → paid|failed`, `failed → refunded`);
  only what each state *means* changed (`funded` now specifically means
  "on-chain payment confirmed," not "naira cash available").
- **`supabase/migrations/0005_billers_and_quotes.sql`** — a public
  `billers` catalogue keyed by VTpass `service_id`, with a separate
  Symbol-safe `onchain_biller_id` (VTpass ids contain hyphens, which a
  Soroban Symbol cannot); `payment_orders` now references that real biller
  identity instead of the old `saved_billers` uuid, and stores the locked
  quote (`asset_amount_stroops`, `rate_ngn_per_asset`,
  `rate_locked_at`, `expires_at`) plus a generated `order_ref_hex` for
  simple PostgREST lookups.
- **`supabase/migrations/0006_user_scoped_idempotency.sql`** — makes
  `(user_id, idempotency_key)` the uniqueness boundary instead of the key
  alone, so one user's client-generated key cannot collide with another's
  and the replay lookup can be scoped to the caller.
- **`supabase/migrations/0007_onchain_tx_hash_unique.sql` + `0008_onchain_tx_hash_nonunique.sql`** — 0007 added a partial unique index on `onchain_tx_hash` asserting one tx funds one order; 0008 relaxed it, because a single Stellar transaction can carry several `pay()` ops (a batched payment funding multiple orders). The API selects the `BillPaid` event matching the order's unguessable `order_ref` — the true idempotency link — not the tx hash.
- **`supabase/functions/_shared/api-handler.ts`** — the HTTP API, as one
  Edge Function with a small router (`GET /billers`, `POST /bills/verify`,
  `POST /payment-orders`, `GET /payment-orders`,
  `POST /payment-orders/:id/onchain-confirmed`). Two invariants are
  enforced here, not left to the client: the server owns the quote (rate,
  stroops, 32-byte `order_ref`, expiry), and the server verifies the
  on-chain payment itself — a client `txHash` is only a lookup key.
- **`supabase/functions/_shared/supabase-db.ts`** — the PostgREST-backed
  store. Every status transition is a conditional UPDATE
  (`status = <expected from>`); a zero-row update is an `OrderRaceError`,
  and the handler returns the winner's order instead of settling twice.
  `asset_amount_stroops` is cast to text on the way out and sent as a
  string on the way in, so a 38-digit numeric never passes through a
  lossy JS number.
- **`supabase/functions/_shared/stellar-rpc.ts`** — turns a tx hash into
  verified evidence: `getTransaction` must report `SUCCESS`, then
  `getEvents` for that ledger is filtered to the router contract and
  matched by tx hash, and the base64 ScVals are decoded with the SDK's
  own `scValToNative` before `parseBillPaidEvent` sees them.
- **`supabase/functions/_shared/user-store.ts`** — the one DB write SEP-10
  login needs: an upsert on `users.stellar_address`, so two first-time
  logins from the same wallet cannot race into two users.
- **`supabase/functions/api/index.ts` + `sep10-auth/index.ts`** — the live
  composition roots (env → store/RPC/VTpass/rates → handler → `Deno.serve`).
  Settlement mode is explicit: `BILLSTEADY_DEMO_MODE=true` gives stub
  verify/pay; otherwise VTpass is used for real.
- **`supabase/functions/_shared/vtpass.ts`** — buying has three outcomes, not
  two. Only a documented failure becomes `failed` (refund owed). A timeout, no
  reply or an unknown code leaves the order in `paying`, and `/requery` settles
  it later, from `reconcile` or when the user opens History. The purchase id is
  saved before VTpass is called, and nothing ever buys twice. Written from
  VTpass's documentation; not yet run against a sandbox account.

### HTTP surface (the `api` function)

All routes require `Authorization: Bearer <session JWT>` except `OPTIONS`.
Both `api` and `sep10-auth` answer `OPTIONS` with the CORS preflight headers
a cross-origin browser needs; without that, the signed-challenge POST is
blocked before it is ever sent.

| Method | Path | Body | Notes |
| --- | --- | --- | --- |
| GET | `/billers` | — | Catalogue (needs a session, like every route): `serviceId` (VTpass), `onchainBillerId` (Symbol), category, display name, customer-ref label, demo amount |
| POST | `/bills/verify` | `{ billerId, customerRef }` | VTpass verify; returns `customerName`, `amountKobo` (nullable when the payer chooses) |
| POST | `/payment-orders` | `{ billerId, customerRef, amountKobo, assetCode, stellarAddress, idempotencyKey }` | Creates a quote. The server generates the rate, stroops, `orderRefHex` and expiry; replaying the key returns the same order |
| GET | `/payment-orders` | — | The caller's 50 most recent payments (unpaid quotes are left out) |
| POST | `/payment-orders/:id/onchain-confirmed` | `{ txHash }` | Verifies the on-chain event (payer, biller, order_ref, amount ≥ quote), marks funded, then settles |

`assetAmountStroops` is a decimal string on the wire, never a JS number.

Errors are `{ error, code }`, and `error` is written to be shown to a user.
Beyond the per-route codes:

- `429 rate_limited`, with `Retry-After` in seconds (readable cross-origin).
  Per user per minute: 120 confirmations, 120 reads, 20 verifications, 20 new
  orders. `sep10-auth`, per minute: 10 valid sign-ins per account; 120 failed
  sign-ins and 600 challenge requests per client IP.
- `413 body_too_large`: over 4 KB on `api`, 16 KB on `sep10-auth`.
- `400 invalid_request`: among others, `customerRef` over 40 characters or
  outside `A-Z a-z 0-9 space + . / _ -`, `idempotencyKey` over 128 or outside
  `A-Z a-z 0-9 . _ : -`, or `amountKobo` outside 5,000 to
  `MAX_ORDER_AMOUNT_KOBO` (default 10,000,000).
- `409 payment_under_review` from `onchain-confirmed`: the payment was put aside
  for a person. Tell the user not to pay again; retrying will not help.
- `409 idempotency_conflict`: the key was already used for different terms.
- `401 challenge_used` / `challenge_invalid` from `sep10-auth`: ask for a new
  challenge and sign again.

`onchain-confirmed` answers 200 with `status: "failed"` when the payment
landed more than 5 minutes after `expiresAt`. The payment is recorded, the
biller is not paid, and `failureReason` tells the user a refund is owed.

### The `reconcile` function

`POST` with `Authorization: Bearer <RECONCILE_SECRET>`, run on a schedule. It
reads the router's `BillPaid` events from where the last run ended and confirms
payments the browser never reported, resumes orders left in `funded`, records
payments that need a refund, and asks VTpass about orders left in `paying`
(it never buys again; without a clear answer they are only reported). The response's `status` is `clean`, `needs_person` or `incomplete`. See [DEPLOY.md](DEPLOY.md) for scheduling and what
to do with its report.

### What was and wasn't verified, precisely

Docker is still not installed on this machine, so `supabase start` doesn't
work here. All fifteen migrations and all eleven RLS/schema test files in
`supabase/tests/` were run
together, in sequence, for real, against a throwaway native PostgreSQL 15
cluster with a stand-in `auth` schema/roles —
**this time committed to the repo**
(`supabase/tests/_stub_auth_schema.sql`) instead of living only in `/tmp`
like in prior sessions, so it doesn't have to be reconstructed from scratch
again. Doing that reconstruction surfaced a real gap: the first version was
missing the table-level grants real Supabase gives `anon`/`authenticated`
by default (RLS filters *rows*, but the role still needs a base GRANT to
attempt the operation at all) — every RLS test failed with "permission
denied" until `alter default privileges ... grant select, insert, update,
delete on tables to anon, authenticated` was added.

0001/0003's RLS test files were rewritten to match the post-pivot schema
(bills→saved_billers, bill_id→biller_id, the dropped tables' sections
removed) rather than left to assert against tables that no longer exist —
updating a *test* to match a schema change is normal; only *migrations* are
append-only. `0001_core_rls_test.sql` now covers only `users` and
`audit_log` (what's still true from 0001); `saved_billers`/
`biller_settlements`/`payment_orders` ownership and constraints are covered
in `0003_payment_orders_test.sql` and the new `0004_pivot_test.sql`.

`0002_reminders.sql`'s `pg_cron`/`pg_net` statements still fail on a plain
local Postgres (those extensions aren't installable without Docker) — moot
now, since `0004_pivot.sql` drops the `reminders` table those statements
were scheduling against anyway.

The Deno suite is now 229 tests (`deno test --allow-net --allow-env
supabase/functions/`) and covers the HTTP routes, the store's conditional
transitions and idempotent replay, RPC decoding against
soroban-sdk-encoded events, SEP-10 (including CORS preflight), and the
user upsert — all with in-memory fakes, no network. Every outbound fetch
(VTpass, CoinGecko, Stellar RPC, PostgREST) has a bounded timeout, and
VTpass responses are only accepted on the documented `000` business code.

**Not verified, stated plainly:**
- Nothing against a real `supabase start` or hosted project. The PostgREST
  query strings and the self-issued session JWT are the parts most likely
  to need adjustment on first contact with a live deployment.
- Whether Supabase's real PostgREST deployment accepts the self-issued
  session JWT (a documented pattern, not yet confirmed live).
- VTpass's actual API shape (no sandbox account). Bill verification is
  implemented against the documented shape; payment settlement is not
  implemented at all.
- The contract event shape against a *live* testnet deployment. The parser
  now matches the real `#[contractevent]` encoding in
  `billsteady-contracts/router/test_snapshots/` (topic
  `["bill_paid", payer, biller_id]`, data a name-keyed map), and the RPC
  decoder is tested against events built with the same SDK encoding.
- Any real on-chain payment flowing through this backend end to end.

### Closed/updated issues from the pre-pivot backlog

- **#2** (confirm Termii opt-out webhook) — closed, moot: Termii/SMS-OTP is
  no longer the login path, and `sms-opt-out` was removed.
- **#3** (payment_orders state machine) — was already closed pre-pivot;
  superseded in spirit by this work, which extends rather than replaces it.
- **#4** (VTpass integration) — left open, still accurate: still blocked on
  a real VTpass sandbox account, now with a real client (`vtpass.ts`)
  waiting for one.
- **#5** (reconciliation job) — built as the `reconcile` function; close it
  once it is deployed and scheduled (see [DEPLOY.md](DEPLOY.md)).
- **#6** (WhatsApp reminders) — closed: there's nothing left to remind
  about in the new flow.

## Deploying

See [DEPLOY.md](DEPLOY.md) for a step-by-step from zero to a live **demo**
deployment (real on-chain testnet payments, stubbed settlement), and what
changes for real VTpass settlement.

## Security

See [SECURITY.md](SECURITY.md) for the security model and how to report a
vulnerability.

## Related repos

- [billsteady-web](https://github.com/Billsteady-xyz/billsteady-web) — the wallet-connect + pay-bill UI
- [billsteady-contracts](https://github.com/Billsteady-xyz/billsteady-contracts) — the BillPaymentRouter Soroban contract
- [billsteady-landing](https://github.com/Billsteady-xyz/billsteady-landing) — the public landing page

## License

MIT — see [LICENSE](LICENSE).
