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

This applies the twelve migrations (`supabase/migrations/0001..0012`) and
their RLS policies.

**Always push migrations before deploying functions.** `sep10-auth` calls a
function that 0010 creates: deployed without it, nobody can sign in, and `api`
cannot confirm payments without 0011. 0009 to 0012 only add tables, a view
and functions, so the previously deployed code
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
and `USDC_TOKEN_ADDRESS` are optional on testnet, where both have verified
defaults. Off testnet (by `SEP10_NETWORK_PASSPHRASE` or `STELLAR_RPC_URL`) both
are required: `api` and `reconcile` will not start without them.
Two more are optional: `MAX_ORDER_AMOUNT_KOBO` (default `10000000`, 100,000
naira per order) and `RECONCILE_LOOKBACK_LEDGERS` (default `120960`,
about seven days, used only when there is no saved position). `reconcile` refuses to run (503) unless `RECONCILE_SECRET` is at least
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
select created, status_code, content::jsonb ->> 'status' as status,
       content::jsonb ->> 'openIssues' as open_issues
from net._http_response order by created desc limit 5;
```

**A `200` does not mean nothing is wrong.** Read `status`:

| HTTP | `status` | meaning |
| --- | --- | --- |
| 200 | `clean` | Finished, and nothing is waiting |
| 200 | `needs_person` | Finished, but `openIssues` payments wait on someone, from this run or an earlier one |
| 500 | `incomplete` | Something failed or time ran out. The next run continues from there. Look at `errors` if it repeats |
| 503 | none | `RECONCILE_SECRET` is missing or too short |

To stop it: `select cron.unschedule('reconcile-payments');`.

### Refunds owed and other open issues

Someone must check this list every day. Nothing sends an alert yet.

```sql
-- refunds owed
select * from public.open_payment_issues where payer is not null and kind <> 'stuck_paying' order by since;

-- crashed while paying the biller: check with the biller FIRST
select * from public.open_payment_issues where kind = 'stuck_paying' order by since;

-- things the scan could not read: look on-chain, no order is known
select * from public.open_payment_issues where kind in ('missed_ledgers', 'malformed_events') order by since;
```

| kind | meaning | what to do |
| --- | --- | --- |
| `failed_order` | The user paid, the biller was not paid | Refund `payer` |
| `duplicate_payment` | A second payment for an order that already had one | Refund this transaction |
| `rejected_payment` | The order's own wallet paid the wrong amount, asset or biller | Refund this transaction |
| `ambiguous_payment` | One transaction paid the same order more than once | Refund it, or settle by hand and refund the extra |
| `stuck_paying` | In `paying` for over 10 minutes | Never re-pay or fail it blind. If the transaction closed more than 5 minutes after `expires_at`, the biller was never called |

`amount_stroops` is what moved, except for `failed_order`, where it is the
quoted amount and the user may have sent more. Check `tx_hash` in a block
explorer before refunding.

A payment with a finding is never settled, even after the finding is resolved,
because it may already have been refunded. If the user confirms it again they get
the original reason (such as `underpaid`), or, if it would now pass, "our team is
checking it" (`payment_under_review`).

You can only settle one instead when the reason no longer applies, for example
after correcting a wrong token address. Make sure it was **not** refunded, delete
its row from `payment_findings`, then rescan (below) or let the user confirm
again. An underpaid, ambiguous or duplicate payment just gets its finding back.

Changing a token address: unschedule `reconcile` first, deploy `api` and
`reconcile` together, then schedule it again. While the two disagree, one could
record a refund for a payment the other settles.

**Check that it was not already returned, send it, then record it.** Nothing here
sends money. From the settlement wallet, return the same token and amount to
`payer`, check the transaction in a block explorer, then:

```sql
-- has it been returned already?
select * from public.refunds where order_id = '<order_id>';

select public.record_refund('<order_id>', '<tx_hash>', '<refund transaction hash>');
```

`<tx_hash>` is the one in the list. This closes the issue and shows the refund to
the user. It refuses a payment that was already refunded, one that is not owed a
refund, and a refund hash used before, so send each refund as its own
transaction. An order cannot be marked `refunded` any other way.

A scan gap, once you have looked at those ledgers (if `reconcile` was stuck, one
outage can leave several `missed_ledgers` rows with the same start; the widest
covers the rest):

```sql
update public.scan_gaps set resolved_at = now()
where from_ledger = <from> and to_ledger = <to> and resolved_at is null;
```

Two kinds are only in the response and the function's logs, repeated on every
run: `unverifiable_funded` (a `funded` order whose transaction the RPC no longer
has) and `held_payment` (a `funded` order whose payment has a finding).

### Where it reads from

Each run continues where the last one ended (`public.reconcile_state`). The
RPC keeps about seven days of events: if the schedule is down for longer, the
next run says in `errors` which ledgers were lost, and lists them as an open
issue.

To rescan, delete the row. The next run then reads the last
`RECONCILE_LOOKBACK_LEDGERS`, by default everything the RPC keeps. Nothing is
paid or recorded twice. But the row is also what reveals a gap: if `reconcile`
has been down for longer than the RPC's history, let it run once **before**
deleting the row, or the lost ledgers are never reported. The same goes for
payments older than a lookback you have shortened.

```sql
delete from public.reconcile_state;
```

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
select bucket_key, hits from public.rate_limits where bucket_key like 'sep10:get:%';
```

The key should hold your own public IP. If it holds another address, the
proxy headers are not what `_shared/rate-limit.ts` expects and users may be
sharing one allowance. If there is no row and the function's logs say "no
client IP", the IP limits are off.

## 7. Try it

`scripts/live-smoke.ts` runs the whole flow against the deployment with a
real testnet pay(); see its header for the env vars.

Connect a testnet Stellar wallet → verify a bill → sign & pay. The payment
is a real testnet transaction to the router; the backend confirms it
on-chain and records the order. Settlement is stubbed in demo mode.

## Upgrading to settlement details (migration 0014)

Apply the migration, then deploy the web app, then the functions. The new
`api` requires a meter type and a phone number for electricity, which the old
web app does not send; the old `api` ignores them when the new app does.

## Upgrading to refund records (migration 0015)

Apply the migration before deploying `api` and `reconcile`: both read the new
`refunds` table and fail without it.

## Upgrading to "ask for light" (migration 0016)

Apply the migration, deploy `api`, then the web app. `api` writes the new column
on every order and fails without it. The old web app keeps working.

## Going to real settlement

Try VTpass's sandbox first, on testnet: `BILLSTEADY_DEMO_MODE=false`,
`VTPASS_BASE_URL=https://sandbox.vtpass.com/api`, `VTPASS_API_KEY`,
`VTPASS_SECRET_KEY`. Their test meters cover success (`1111111111111`),
pending (`201000000000`), an odd reply (`500000000000`), no reply
(`400000000000`), a timeout (`300000000000`) and failure (anything else).

`api` and `reconcile` will not start if test coins would meet the live VTpass,
or real coins the sandbox. The check relies on the passphrase and on the RPC
address containing "testnet", so never use a testnet RPC under another name.

Live mode offers electricity and airtime only. Data, TV and exams also need a
plan code that nothing collects yet. The client was written from VTpass's
public documentation and has never run against a real account: do not use real
money until every sandbox meter above has been tried.

Keep the VTpass wallet funded. With a low balance every payment fails and
every payer is owed a refund, which is still sent by hand.
