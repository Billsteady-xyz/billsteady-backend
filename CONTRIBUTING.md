# Contributing to billsteady-backend

This repo is the Supabase + Deno Edge Functions (SEP-10 auth, quotes, on-chain confirmation, VTpass settlement). It's one of four BillSteady repos: [`billsteady-web`](https://github.com/Billsteady-xyz/billsteady-web), [`billsteady-contracts`](https://github.com/Billsteady-xyz/billsteady-contracts), [`billsteady-landing`](https://github.com/Billsteady-xyz/billsteady-landing). BillSteady is a non-custodial bill-pay app for Nigeria on Stellar. Users pay electricity, airtime, data and cable bills in XLM or USDC from their own wallet, and we never hold funds or keys.

## Finding and claiming work

1. Pick an open issue. Each one states the problem, evidence, scope, "done when" checks and what's out of scope. Issues labelled `good first issue` don't need knowledge of the whole system. The `size: trivial`, `size: medium` and `size: high` labels give the rough effort.
2. Comment on the issue to claim it, with a sentence on how you plan to do it. The maintainer assigns it to you. Please hold one claimed issue at a time.
3. If an assigned issue has no PR or progress update for 7 days, it may be unassigned so someone else can pick it up.
4. For anything not covered by an issue, open an issue first. PRs without an agreed issue may be closed.

The maintainer aims to reply to new issues, claims and PRs within 2 working days.

## Making a change

You need Deno 2.x (Supabase CLI only if you touch migrations). Before opening a PR, run the same checks CI runs:

```sh
deno task check   # type-check every function
deno task test    # full Deno suite, no network or Supabase needed
```

PR rules:
- Keep each PR to one issue, and put `Closes #N` in the description.
- Add or update tests for the behaviour you change. A fix should come with a test that fails without it.
- Keep the diff focused: no drive-by refactors or reformatting outside the issue's scope.
- CI must be green before review.

## Project rules

- Money is integer minor units (kobo for NGN, stroops on-chain). No floats.
- VTpass is never called before the matching on-chain payment is confirmed and recorded as `funded`. A PR that weakens this ordering won't be merged.
- Migrations are append-only: add a new numbered file, never edit a merged one. Every table has RLS.
- Payment order status moves only forward, using conditional UPDATEs.
- No secrets in code, logs or tests. Use `.env.example` for new variables.

## Reporting a security problem

Don't open a public issue. Report it privately through GitHub: go to the **Security** tab of this repo, then **Report a vulnerability**. See [SECURITY.md](SECURITY.md) for the security model.

## License

By contributing, you agree that your contributions are licensed under this repo's [MIT License](LICENSE).
