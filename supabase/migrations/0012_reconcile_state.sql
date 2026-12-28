-- 0012: where reconcile's scan of the router's events got to.
--
-- Rescanning a fixed window on every run let anyone stop reconcile from ever
-- finishing: enough cheap pay() calls with made-up order_refs, and the time
-- budget is gone before the real payments behind them are reached. With the
-- position stored, each run continues where the last one ended.
--
-- Keyed by router, so a new router (or mainnet) starts from scratch.
-- Deleting the row makes the next run read RECONCILE_LOOKBACK_LEDGERS back
-- (by default, all the RPC keeps). Payments older than that are then never
-- read, and with the position gone nothing can report them as missed.
--
-- Append-only: adds one table, touches nothing existing.

create table public.reconcile_state (
  router_contract_id text primary key,
  -- Opaque Stellar RPC event cursor. Everything up to it has been dealt with.
  cursor text not null,
  updated_at timestamptz not null default now()
);

alter table public.reconcile_state enable row level security;
revoke all on public.reconcile_state from public, anon, authenticated, service_role;
grant select, insert, update on public.reconcile_state to service_role;
