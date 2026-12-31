# Security

The BillSteady backend is non-custodial by architecture, not policy. This
file describes the security model and how to report a problem.

## Security model

- **The backend never holds funds or keys.** A user's Stellar secret never
  leaves their wallet. The backend only verifies bills, issues quotes,
  confirms on-chain payments, and settles with the biller.
- **Never pay a biller before the on-chain payment is confirmed.** VTpass is
  not called until the matching `BillPaid` event is seen and the order is
  durably `funded`. This is enforced in
  `supabase/functions/_shared/payment-orchestration.ts` and tested explicitly
  (including that a redelivered event never triggers a second payment).
- **Login is SEP-10 Stellar Web Auth**, not a password: the user's wallet
  signs a challenge, which is verified with `@stellar/stellar-sdk`'s own
  helpers before a session JWT is issued. GoTrue/Supabase Auth is not used.
- **Every table has RLS; every Edge Function checks the user.** The
  service-role key is server-only and never shipped to a client.
- **Payment orders are idempotent and move only forward.** Status
  transitions are conditional UPDATEs; a zero-row update is a race, not a
  double-settlement.
- **A signed login challenge works once** (0010), so a captured one cannot
  be exchanged for more sessions.
- **Late payments are never settled.** A payment whose ledger closed more
  than 5 minutes after the quote expired is recorded and marked as refund
  owed; the biller is not called.
- **An order is only ever judged by the payment recorded on it.** A second
  payment cannot change its outcome; it is recorded as a refund owed.
- **Payments that need a person are stored** (`payment_findings`), and the
  service role can add them but not change or delete them.
- **Rate limits** are per user on `api`. On `sep10-auth`, valid sign-ins are
  limited per account, and only failures and challenge requests per IP, so
  one device cannot block others on a shared mobile address. They fail open and the IP can be forged if Cloudflare's header is missing,
  so they are a brake on abuse, not an access control.
- **`reconcile` needs its own secret**, compared in constant time, and
  refuses to run without one.
- **Money is integer minor units** (kobo for NGN, stroops on-chain). No
  floats.
- **No secrets in code, logs, or committed files.** Configuration comes from
  environment variables only; see `.env.example`.

## Status (honest)

228 Deno tests pass against in-memory fakes; the schema and RLS were run
against a throwaway native Postgres cluster. Nothing has been exercised
against a live Supabase project, and the self-issued session JWT has not
been confirmed against a real PostgREST gateway. There is no VTpass sandbox
account yet, so settlement is not live.

## Reporting a vulnerability

Please report security issues privately, not in a public issue: use GitHub's
private vulnerability reporting (this repo's **Security** tab → **Report a
vulnerability**). Do not disclose a suspected vulnerability in an issue or PR
until it has been addressed.
