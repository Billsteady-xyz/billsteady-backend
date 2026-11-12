-- 0005: real billers, on-chain biller ids, and quote terms.
--
-- Three problems this fixes, all of which would otherwise be discovered
-- only when a real payment fails:
--
-- 1. payment_orders.biller_id was still a uuid FK to saved_billers (the
--    old planning model). The pay-now flow pays a *biller*, identified by
--    a VTpass serviceID off-chain and by a Soroban Symbol on-chain. Those
--    are not the same string: VTpass serviceIDs contain hyphens
--    ('ikeja-electric'), and a Soroban Symbol only allows [A-Za-z0-9_]
--    (max 32 chars). Store both explicitly, with the on-chain form
--    constrained so a hyphen can never reach the contract.
-- 2. biller_settlements.biller_code is the off-chain mirror of the
--    contract's Settlement(Symbol) map key, so it must use the on-chain
--    id, not the VTpass id.
-- 3. A quote needs the asset amount and the rate it was locked at, not
--    just amount_kobo - otherwise the backend cannot check that the
--    on-chain payment actually covers the bill before settling with
--    VTpass (see issue #23).
--
-- Zero real rows exist in every table this touches (pre-launch, no
-- deployed project), so NOT NULL is added directly rather than
-- backfill-then-constrain. Migrations are append-only.

-- ---------------------------------------------------------------------
-- billers: the catalogue the app reads, keyed by VTpass serviceID
-- ---------------------------------------------------------------------
create table public.billers (
  -- VTpass's own serviceID, e.g. 'ikeja-electric'. Never sent on-chain.
  service_id text primary key,
  -- The Soroban Symbol used as BillPaymentRouter.pay()'s biller_id, e.g.
  -- 'ikeja_electric'. The CHECK below is the guard against a VTpass id
  -- leaking into a Symbol and failing at simulation time.
  onchain_biller_id text not null unique,
  category text not null check (category in ('electricity', 'airtime', 'data', 'cable', 'school')),
  display_name text not null,
  customer_ref_label text not null,
  -- Only used when VTPASS_API_KEY is unset (stub mode). Never used to
  -- price a real VTpass bill: for prepaid electricity etc. VTpass returns
  -- no amount at verify time and the user chooses.
  demo_amount_kobo bigint check (demo_amount_kobo > 0),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  constraint billers_onchain_id_is_a_symbol check (onchain_biller_id ~ '^[A-Za-z0-9_]{1,32}$')
);

alter table public.billers enable row level security;

-- Public reference data: the app needs the catalogue before/while signed
-- in, and it contains nothing secret. Writes are service_role only.
create policy "billers public read" on public.billers
  for select using (true);

grant select on public.billers to anon, authenticated;
grant all on public.billers to service_role;

-- Seed the five categories the UI already offers, with their real VTpass
-- serviceIDs and Symbol-safe on-chain ids. demo_amount_kobo is a demo
-- number, not a price.
insert into public.billers (service_id, onchain_biller_id, category, display_name, customer_ref_label, demo_amount_kobo) values
  ('ikeja-electric', 'ikeja_electric', 'electricity', 'Ikeja Electric', 'Meter number', 500000),
  ('mtn',            'mtn',            'airtime',     'MTN airtime',    'Phone number', 100000),
  ('mtn-data',       'mtn_data',       'data',        'MTN data',       'Phone number', 350000),
  ('dstv',           'dstv',           'cable',       'DStv',           'Smartcard number', 650000),
  ('waec',           'waec',           'school',      'WAEC registration', 'Candidate number', 2000000);

-- ---------------------------------------------------------------------
-- payment_orders: replace the saved_billers FK with a real biller identity
-- ---------------------------------------------------------------------
alter table public.payment_orders drop constraint if exists payment_orders_bill_id_fkey;
drop index if exists public.payment_orders_bill_id_idx;
alter table public.payment_orders drop column if exists biller_id;

alter table public.payment_orders
  add column biller_service_id text not null references public.billers (service_id),
  add column onchain_biller_id text not null references public.billers (onchain_biller_id),
  -- Denormalized on purpose: an order is a historical record of the biller
  -- name at the time it was created, not a live join.
  add column biller_name text not null,
  add column customer_ref text not null,
  -- The exact asset amount the quote locked in, in 7-decimal stroops, and
  -- the NGN/asset rate it was derived from. The on-chain payment must cover
  -- asset_amount_stroops before VTpass is called.
  add column asset_amount_stroops numeric(38,0) not null check (asset_amount_stroops > 0),
  add column rate_ngn_per_asset numeric(20,8) not null check (rate_ngn_per_asset > 0),
  add column rate_locked_at timestamptz not null default now(),
  add column expires_at timestamptz not null,
  add column failure_reason text;

-- Hex form of order_ref for simple PostgREST lookups (`order_ref_hex=eq.…`)
-- without hand-encoding a bytea filter. Generated, so it can never drift
-- from the bytea value the contract call must match.
alter table public.payment_orders
  add column order_ref_hex text generated always as (encode(order_ref, 'hex')) stored;
alter table public.payment_orders
  add constraint payment_orders_order_ref_hex_unique unique (order_ref_hex);

create index payment_orders_biller_service_id_idx on public.payment_orders (biller_service_id);
create index payment_orders_status_expires_at_idx on public.payment_orders (status, expires_at);

-- ---------------------------------------------------------------------
-- biller_settlements: key by the on-chain Symbol, not the VTpass id
-- ---------------------------------------------------------------------
alter table public.biller_settlements rename column biller_code to onchain_biller_id;

alter table public.biller_settlements
  add constraint biller_settlements_onchain_id_is_a_symbol check (onchain_biller_id ~ '^[A-Za-z0-9_]{1,32}$');

alter table public.biller_settlements
  add constraint biller_settlements_biller_fkey
  foreign key (onchain_biller_id) references public.billers (onchain_biller_id);
