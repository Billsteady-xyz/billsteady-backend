# Deploying the backend

A testnet demo deployment is live (project `lxozpxviolshuthqnuat`, eu-west-2, deployed 2026-12-09) and passes `scripts/live-smoke.ts` end to end. These steps take it from "tests pass
locally" to a live, demoable bill-pay flow. There are two stages: a **demo
deployment** (works end-to-end with a stubbed biller) and a **real
settlement** (needs a VTpass sandbox account).

> The demo deployment still makes a **real on-chain testnet payment** — the
> user's wallet signs and sends a real transaction to the router contract,
> and the backend confirms it on-chain before recording the order. Only the
> biller settlement step is stubbed. This is the right way to show the flow
> works without a VTpass account.

## Prerequisites

- A Supabase project (free tier is fine) and the [Supabase CLI](https://supabase.com/docs/guides/cli).
- A Stellar secret (`S…`) to act as the SEP-10 server identity. Generate one
  with any Stellar tool; keep it secret, and note its public key (`G…`).

## 1. Push the schema and RLS

```bash
supabase login
supabase link --project-ref <your-project-ref>
supabase db push --remote   # CLI v3 targets the local stack without --remote
```

This applies the ten migrations (`supabase/migrations/0001..0010`) and
their RLS policies.

**Always push migrations before deploying functions.** `sep10-auth` calls a
function that 0010 creates: deployed without it, nobody can sign in. 0009
and 0010 only add tables and functions, so the previously deployed code
keeps working while you do this, and redeploying the old functions is a safe
rollback.

## 2. Deploy the Edge Functions

```bash
supabase functions deploy api
supabase functions deploy sep10-auth
supabase functions deploy reconcile
```

`supabase/config.toml` sets `verify_jwt = false` for all three functions.
Keep it: `sep10-auth` must be reachable before sign-in, `api` verifies
BillSteady's own session JWT, and `reconcile` checks its own secret. The
Supabase gateway would reject all of them with a 401 before the function
ever ran.

## 3. Set secrets

Put them in a `chmod 600` file outside the repo and run
`supabase secrets set --env-file <file>`, then delete the file, so no
secret lands in shell history. The values:

```bash
supabase secrets set \
  SESSION_JWT_SECRET='<a long random string>' \
  SEP10_SERVER_SECRET='<your S... secret>' \
  SEP10_HOME_DOMAIN='billsteady.app' \
  SEP10_WEB_AUTH_DOMAIN='billsteady-web.vercel.app' \
  SEP10_NETWORK_PASSPHRASE='Test SDF Network ; September 2015' \
  SESSION_JWT_ISSUER='billsteady' \
  SESSION_JWT_TTL_SECONDS='3600' \
  STELLAR_RPC_URL='https://soroban-testnet.stellar.org' \
  ROUTER_CONTRACT_ID='CCTMNS55XRTO54S4FBQ3Y2MBYNONKJ3DFUYZDFEGTABEBPBYZFWSPZOA' \
  QUOTE_TTL_SECONDS='600' \
  RECONCILE_SECRET='<openssl rand -hex 32>' \
  BILLSTEADY_DEMO_MODE='true'
```

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are injected automatically in
a deployed function; they are only needed when running locally. `XLM_TOKEN_ADDRESS`
and `USDC_TOKEN_ADDRESS` are optional — both have verified testnet defaults.
Two more are optional: `MAX_ORDER_AMOUNT_KOBO` (default `10000000`, 100,000
naira per order) and `RECONCILE_LOOKBACK_LEDGERS` (default `17280`, about a
day). `reconcile` refuses to run (503) unless `RECONCILE_SECRET` is at least
32 characters. `reconcile` and `api` read the same `ROUTER_CONTRACT_ID`,
token addresses and `BILLSTEADY_DEMO_MODE`.
`SEP10_WEB_AUTH_DOMAIN` must be the *deployed* web origin, not `localhost`.

## 4. Schedule `reconcile`

Without this, a user whose browser closes right after paying has paid for
nothing: no one else tells the backend. Run it every 5 minutes. In the
Supabase SQL editor (not a migration, because the URL and secret belong to
one project), with `pg_cron` and `pg_net` enabled:

```sql
-- the same value as RECONCILE_SECRET
select vault.create_secret('<RECONCILE_SECRET>', 'reconcile_secret');

select cron.schedule('reconcile-payments', '*/5 * * * *', $$
  select net.http_post(
    url := 'https://<your-project-ref>.supabase.co/functions/v1/reconcile',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'authorization', 'Bearer ' || (
        select decrypted_secret from vault.decrypted_secrets where name = 'reconcile_secret'
      )
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
$$);
```

Check that it works, not just that it is scheduled (`cron.job_run_details`
only shows that the request was sent):

```sql
select created, status_code, content from net._http_response order by created desc limit 5;
```

`200` is a clean run, `500` a run with entries in `errors`, `503` means the
secret is missing. To stop it: `select cron.unschedule('reconcile-payments');`.

### What needs a person

`needsOperator` in the response (also in the function's logs) lists what the
job will not decide by itself. Entries repeat on every run until resolved or
out of the window.

| kind | meaning | what to do |
| --- | --- | --- |
| `stuck_paying` | In `paying` for over 10 minutes: something crashed around the biller payment | Look the order up with the biller **first**. Never re-pay or fail it blind. If the payment was also later than `expires_at` + 5 minutes, the biller was never called |
| `rejected_payment` | The order's own wallet paid the wrong amount, asset or biller | Refund the payer. The order stays `quote` |
| `duplicate_payment` | A second payment for an order that already had one | Refund the second transaction |
| `ambiguous_payment` | One transaction paid the same order twice | Settle or refund by hand |
| `unverifiable_funded` | `funded`, but the RPC no longer has the transaction | Check it on a block explorer, then settle or refund by hand |

Also look at any run where `scan.malformed` is not 0 (a payment event this
code could not read) or `scan.truncated` stays `true`.

The RPC only keeps about seven days of events. If the schedule was down for
more than a day, raise `RECONCILE_LOOKBACK_LEDGERS` (120960 is seven days)
for one run.

## 5. Point the web app at it

In `billsteady-web`, set and redeploy:

```
VITE_API_BASE_URL=https://<your-project-ref>.supabase.co/functions/v1
VITE_SEP10_SERVER_SIGNING_KEY=<the G... public key of SEP10_SERVER_SECRET>
VITE_SEP10_HOME_DOMAIN=billsteady.app
VITE_STELLAR_NETWORK=testnet
```

`VITE_ROUTER_CONTRACT_ID` and `VITE_USDC_ISSUER` have verified testnet
defaults and only need setting for a non-default deployment.

## 6. Check the sign-in rate limit sees real addresses

Sign in once, then:

```sql
select bucket_key, hits from public.rate_limits where bucket_key like 'sep10:%';
```

The key should hold your own public IP. If it says `sep10:unknown` or an
address that is not yours, the proxy headers are not what
`_shared/rate-limit.ts` expects and all users may be sharing one allowance.

## 7. Try it

`scripts/live-smoke.ts` runs the whole flow against the deployment with a
real testnet pay(); see its header for the env vars.

Connect a testnet Stellar wallet → verify a bill → sign & pay. The payment
is a real testnet transaction to the router; the backend confirms it
on-chain and records the order. Settlement is stubbed in demo mode.

## Going to real settlement

Set `BILLSTEADY_DEMO_MODE=false` and provide `VTPASS_BASE_URL`,
`VTPASS_API_KEY`, `VTPASS_SECRET_KEY`. Note that payment settlement is not
fully implemented yet (VTpass `/pay` needs a payer phone the current order
does not carry) — see `README.md` for exactly what is and isn't proven.
