-- 0011: a lasting record of payments that need a person.
--
-- reconcile finds on-chain payments it must not act on by itself: wrong
-- amount or asset, a second payment for the same order, or the same order
-- paid twice in one transaction. Each one is a user's money that has already
-- moved. Reporting them only in an HTTP response meant they were forgotten
-- once they left the scan window. They stay here until someone resolves them.
--
-- scan_gaps does the same for what reconcile could not read at all.
--
-- Append-only: adds two tables, one view and one function.

create table public.payment_findings (
  id bigint generated always as identity primary key,
  -- No ON DELETE rule on purpose: an order with money owed on it must not
  -- disappear, and must not take this record with it.
  order_id uuid not null references public.payment_orders (id),
  tx_hash text not null check (tx_hash ~ '^[0-9a-f]{64}$'),
  kind text not null check (kind in ('rejected_payment', 'duplicate_payment', 'ambiguous_payment')),
  payer text not null,
  -- The token contract that actually moved, which may not be the order's.
  token text not null,
  -- What actually moved, in 7-decimal base units. 39 digits holds any i128.
  amount_stroops numeric(39,0) not null check (amount_stroops > 0),
  reason text not null,
  first_seen_at timestamptz not null default now(),
  -- Set by a person once the money is returned. Nothing else writes it. A
  -- payment with a finding is never settled, resolved or not: deleting the
  -- row is the only way to let it through.
  resolved_at timestamptz,
  constraint payment_findings_unique unique (order_id, tx_hash, kind, token)
);

create index payment_findings_open_idx on public.payment_findings (first_seen_at) where resolved_at is null;

alter table public.payment_findings enable row level security;
-- No UPDATE for service_role: reconcile can add a finding but has no way to
-- reopen, resolve or rewrite one. Operators use the SQL editor.
revoke all on public.payment_findings from public, anon, authenticated, service_role;
grant select, insert on public.payment_findings to service_role;

-- Ledgers the RPC dropped before they were read, and events that could not be
-- decoded. Anyone can send the latter, so there is one row per page of events
-- with a count, not one per event.
create table public.scan_gaps (
  id bigint generated always as identity primary key,
  router_contract_id text not null,
  kind text not null check (kind in ('missed_ledgers', 'malformed_events')),
  from_ledger bigint not null,
  to_ledger bigint not null,
  event_count integer,
  -- A few examples only.
  tx_hashes text[] not null default '{}' check (cardinality(tx_hashes) <= 5),
  first_seen_at timestamptz not null default now(),
  resolved_at timestamptz,
  -- tx_hashes too: two pages can each hold unreadable events of one ledger.
  constraint scan_gaps_unique unique (router_contract_id, kind, from_ledger, to_ledger, tx_hashes)
);

alter table public.scan_gaps enable row level security;
revoke all on public.scan_gaps from public, anon, authenticated, service_role;
grant select, insert on public.scan_gaps to service_role;

-- One list of everything waiting on a person, wherever it is stored.
--   failed_order  refund owed: the payment is on record, the biller was not paid
--   stuck_paying  check with the biller first; not known to be a refund
--   missed_ledgers, malformed_events  look on-chain; no order is known
-- 10 minutes matches STUCK_PAYING_MS in _shared/reconcile.ts.
create view public.open_payment_issues
with (security_invoker = true)
as
  select
    f.kind,
    f.order_id,
    f.tx_hash,
    f.payer,
    f.token as asset,
    f.amount_stroops,
    f.reason,
    f.first_seen_at as since
  from public.payment_findings f
  where f.resolved_at is null
  union all
  select
    case o.status when 'failed' then 'failed_order' else 'stuck_paying' end,
    o.id,
    o.onchain_tx_hash,
    o.stellar_address,
    o.asset_code,
    -- The quoted amount. The payer may have sent more: check the transaction.
    o.asset_amount_stroops,
    o.failure_reason,
    o.updated_at
  from public.payment_orders o
  where o.status = 'failed'
     or (o.status = 'paying' and o.updated_at < now() - interval '10 minutes')
  union all
  select
    g.kind,
    null,
    g.tx_hashes[1],
    null,
    null,
    null,
    format('ledgers %s-%s, %s event(s): %s', g.from_ledger, g.to_ledger,
      coalesce(g.event_count::text, 'unknown'), array_to_string(g.tx_hashes, ' ')),
    g.first_seen_at
  from public.scan_gaps g
  where g.resolved_at is null;

revoke all on public.open_payment_issues from public, anon, authenticated, service_role;
grant select on public.open_payment_issues to service_role;

create function public.count_open_payment_issues()
returns bigint
language sql
stable
security invoker
set search_path = ''
as $$
  select count(*) from public.open_payment_issues;
$$;

revoke execute on function public.count_open_payment_issues() from public, anon, authenticated, service_role;
grant execute on function public.count_open_payment_issues() to service_role;
