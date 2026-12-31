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

This applies the eight migrations (`supabase/migrations/0001..0008`) and
their RLS policies.

## 2. Deploy the Edge Functions

```bash
supabase functions deploy api
supabase functions deploy sep10-auth
```

`supabase/config.toml` sets `verify_jwt = false` for both functions. Keep
it: `sep10-auth` must be reachable before sign-in, and `api` verifies
BillSteady's own session JWT, which the Supabase gateway would reject with
a 401 before the function ever ran.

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
  BILLSTEADY_DEMO_MODE='true'
```

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are injected automatically in
a deployed function; they are only needed when running locally. `XLM_TOKEN_ADDRESS`
and `USDC_TOKEN_ADDRESS` are optional — both have verified testnet defaults.
`SEP10_WEB_AUTH_DOMAIN` must be the *deployed* web origin, not `localhost`.

## 4. Point the web app at it

In `billsteady-web`, set and redeploy:

```
VITE_API_BASE_URL=https://<your-project-ref>.supabase.co/functions/v1
VITE_SEP10_SERVER_SIGNING_KEY=<the G... public key of SEP10_SERVER_SECRET>
VITE_SEP10_HOME_DOMAIN=billsteady.app
VITE_STELLAR_NETWORK=testnet
```

`VITE_ROUTER_CONTRACT_ID` and `VITE_USDC_ISSUER` have verified testnet
defaults and only need setting for a non-default deployment.

## 5. Try it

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
