# BillSteady Backend

Supabase backend for BillSteady: non-custodial Stellar/stablecoin bill pay.
BillSteady never holds user funds or private keys — every on-chain payment
is signed by the user's own wallet and moves straight to a billing
settlement address in one atomic transaction; this backend verifies bills,
confirms on-chain payments, and settles with the biller through VTpass.

## Pivot (2026-11-08)

Went from "naira bill planner, no crypto, phone-OTP login" to this. See
billsteady-landing's CLAUDE.md for the full product reasoning. For this
repo specifically: the `plans`/`reminders`/`extension_requests` tables and
the Termii phone-OTP login flow are gone (`0004_pivot.sql`) — nothing left
to plan or remind about when a user already holds the funds. Login is now
SEP-10 Stellar Web Auth (the user's wallet signs a challenge) bridged into
a self-issued, Supabase-compatible session JWT — see
`supabase/functions/_shared/supabase-jwt.ts`'s header comment for exactly
why, and `supabase/functions/sep10-auth/index.ts` for the flow.

This repo is one of four:
- [billsteady-web](https://github.com/Billsteady-xyz/billsteady-web): the wallet-connect + pay-bill UI
- **billsteady-backend** (this repo): Supabase (Postgres, Auth, Edge Functions)
- [billsteady-contracts](https://github.com/Billsteady-xyz/billsteady-contracts): the BillPaymentRouter Soroban contract
- [billsteady-landing](https://github.com/Billsteady-xyz/billsteady-landing): the public landing page

## Stack
- Supabase: Postgres, Edge Functions (TypeScript) — GoTrue/Supabase Auth is
  deliberately NOT used for login, see above
- SEP-10 Stellar Web Auth via `@stellar/stellar-sdk`'s `WebAuth` helpers
- VTpass for bill verification + payment (sandbox account not yet provisioned)

## Commands
- supabase start | supabase db reset | supabase functions serve
(not yet runnable — no Supabase project provisioned)
- deno test --allow-net --allow-env supabase/functions/
- find supabase/functions -name "*.ts" | xargs deno check

## Rules
- Money is integer minor units: kobo for NGN. Never floats.
- No secrets in code, logs, or committed files. Never read .env; use .env.example.
- Every table has RLS. Every Edge Function checks the user.
- Payment orders are idempotent; status moves only forward through the state machine.
- **Never call VTpass before the matching on-chain payment is confirmed and
  recorded (`status = 'funded'`).** This is the one rule that makes the
  whole pivot honestly non-custodial — see
  `supabase/functions/_shared/payment-orchestration.ts`.
- Migrations are append-only.

## Workflow
- Plan first, write a failing test, implement, run checks, show output, commit.

## Current phase
`0005_billers_and_quotes.sql` + `0006_user_scoped_idempotency.sql` +
`0007_onchain_tx_hash_unique.sql` + `0008_onchain_tx_hash_nonunique.sql` +
`0009_rate_limits.sql` + `0010_sep10_single_use_challenges.sql` +
`0011_payment_findings.sql` + `0012_reconcile_state.sql`, the
`api` Edge Function (HTTP routes + PostgREST store + Stellar RPC verifier),
SEP-10 login wiring, VTpass bill verification and the contract event
indexer/orchestration are written and tested (229 Deno tests). Schema + RLS
verified against a throwaway native Postgres cluster (no Docker on this
machine): all twelve migrations and eight RLS/schema test files run together.

Both HTTP functions answer CORS preflight (without it a deployed browser
never sends the signed SEP-10 POST), every outbound fetch has a timeout,
VTpass verification only accepts the `000` business code, and the session
TTL fails fast at boot instead of issuing tokens with a null `exp`.

`reconcile` (scheduled, secret-protected) recovers payments the browser never
confirmed, resumes `funded` orders, and asks VTpass (`/requery`, never `/pay`)
about orders in `paying`. Both it and the `api` route go through `_shared/payment-check.ts`,
the one place that decides settle / refund / reject. Quote expiry is judged
by ledger close time plus a 5 minute grace. Stellar RPC's getEvents returns
empty pages before the tip: page by cursor, never stop at an empty page.
Its position is saved after each page and nothing before it is read again, so
never let it pass a payment that is not settled, failed or recorded in
`payment_findings`.

New tables: revoke `service_role` too, then grant exactly what is used, so
the SQL tests prove the grants (the test stub grants broad defaults).

Settlement: with `BILLSTEADY_DEMO_MODE=true`, verify/pay are stubs; otherwise
both go to VTpass. An unclear answer is `pending` and the order stays in
`paying`: never turn one into `failed`, or a paid bill gets refunded. Only
electricity and airtime are offered live. Never run against a VTpass account
yet. See README.md for the endpoint table and exactly what is
and isn't proven.

Blocked on external accounts: a Supabase project (so the PostgREST query
strings and self-issued JWT can be exercised live) and a VTpass sandbox
account. No Termii account needed for login (SEP-10 replaced it); optional
SMS payment receipts are a possible future use, not built.
