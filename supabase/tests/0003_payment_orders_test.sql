-- RLS + constraint test for payment_orders, updated for the schema as it
-- exists after 0005_billers_and_quotes.sql (biller_service_id /
-- onchain_biller_id instead of the old saved_billers uuid FK, plus the
-- quote terms). Run after 0001-0005 are all applied, same stub auth
-- harness as the other test files - see _stub_auth_schema.sql.
--
-- It asserts:
--   1. a user can read only their own payment_orders, not another user's
--   2. an ordinary user cannot INSERT a payment_order directly (only
--      service_role can)
--   3. an ordinary user cannot UPDATE a payment_order's status directly
--   4. idempotency_key is enforced unique at the database level
--   5. order_ref is enforced unique and exactly 32 bytes, and the
--      generated order_ref_hex always matches it
--   6. updated_at is bumped automatically on UPDATE

begin;

insert into public.users (id, stellar_address) values
  ('33333333-3333-3333-3333-333333333333', 'GUSER0000000000000000000000000000000000000000000000000C'),
  ('44444444-4444-4444-4444-444444444444', 'GUSER0000000000000000000000000000000000000000000000000D');

-- A single place that knows the (long) set of NOT NULL columns, so the
-- fixtures below can't drift from the schema one column at a time.
create function pg_temp.seed_order(
  p_user uuid,
  p_key text,
  p_ref_hex text,
  p_asset text,
  p_stellar_address text,
  p_service text default 'ikeja-electric',
  p_onchain text default 'ikeja_electric'
) returns void
language sql
as $$
  insert into public.payment_orders (
    user_id, biller_service_id, onchain_biller_id, biller_name, customer_ref,
    amount_kobo, provider, idempotency_key, stellar_address, asset_code, order_ref,
    asset_amount_stroops, rate_ngn_per_asset, rate_locked_at, expires_at
  ) values (
    p_user, p_service, p_onchain, 'Ikeja Electric', '04521',
    1850000, 'vtpass', p_key, p_stellar_address, p_asset, decode(p_ref_hex, 'hex'),
    52857143, 3500.00000000, now(), now() + interval '10 minutes'
  );
$$;

-- --- Only service_role (the API Edge Function) creates orders -----------
-- order_ref uses repeat('aa', 32) rather than a hand-counted hex literal,
-- specifically to avoid an off-by-one in the fixture itself (32 bytes =
-- exactly BytesN<32> on-chain - see 0004_pivot.sql's column comment).
set role service_role;
select pg_temp.seed_order(
  '33333333-3333-3333-3333-333333333333', 'order-A-001', repeat('aa', 32), 'USDC',
  'GUSER0000000000000000000000000000000000000000000000000C'
);
select pg_temp.seed_order(
  '44444444-4444-4444-4444-444444444444', 'order-B-001', repeat('bb', 32), 'XLM',
  'GUSER0000000000000000000000000000000000000000000000000D'
);
reset role;

-- --- 1. read isolation ---------------------------------------------------
set role authenticated;
set local request.jwt.claim.sub = '33333333-3333-3333-3333-333333333333';
do $$
declare
  n int;
begin
  select count(*) into n from public.payment_orders;
  if n <> 1 then raise exception 'user A should see exactly 1 payment_order (their own), saw %', n; end if;

  select count(*) into n from public.payment_orders where idempotency_key = 'order-B-001';
  if n <> 0 then raise exception 'user A should not be able to select user B''s order by idempotency_key'; end if;
end $$;

-- --- 2. no client-side insert --------------------------------------------
do $$
begin
  begin
    insert into public.payment_orders (
      user_id, biller_service_id, onchain_biller_id, biller_name, customer_ref,
      amount_kobo, provider, idempotency_key, stellar_address, asset_code, order_ref,
      asset_amount_stroops, rate_ngn_per_asset, expires_at
    ) values (
      '33333333-3333-3333-3333-333333333333', 'ikeja-electric', 'ikeja_electric', 'Ikeja Electric', '04521',
      1, 'vtpass', 'forged-order', 'GUSER0000000000000000000000000000000000000000000000000C', 'USDC',
      decode(repeat('cc', 32), 'hex'), 1, 3500, now() + interval '10 minutes'
    );
    raise exception 'ordinary users must not be able to insert payment_orders directly';
  exception
    when insufficient_privilege then
      null; -- expected
  end;
end $$;

-- --- 3. no client-side status update -------------------------------------
-- UPDATE with zero applicable policy filters to "no rows match" rather than
-- raising - assert on the row's actual state, not an exception that was
-- never going to be raised (see 0001_core_rls_test.sql for the same point).
update public.payment_orders set status = 'paid' where idempotency_key = 'order-A-001';
do $$
begin
  if (select status from public.payment_orders where idempotency_key = 'order-A-001') = 'paid' then
    raise exception 'ordinary users must not be able to self-mark their own order as paid';
  end if;
end $$;
reset role;

-- --- 4. idempotency_key is enforced unique at the DB level --------------
set role service_role;
do $$
begin
  begin
    perform pg_temp.seed_order(
      '33333333-3333-3333-3333-333333333333', 'order-A-001', repeat('dd', 32), 'USDC',
      'GUSER0000000000000000000000000000000000000000000000000C'
    );
    raise exception 'a duplicate idempotency_key must be rejected by a UNIQUE constraint, not silently inserted';
  exception
    when unique_violation then
      null; -- expected
  end;
end $$;

-- --- 4b. idempotency_key is scoped per user, not global -------------------
-- 0006 replaces the global UNIQUE with (user_id, idempotency_key): two
-- unrelated users must be able to use the same client-generated key.
do $$
begin
  perform pg_temp.seed_order(
    '44444444-4444-4444-4444-444444444444', 'order-A-001', repeat('ee', 32), 'USDC',
    'GUSER0000000000000000000000000000000000000000000000000D'
  );
exception
  when unique_violation then
    raise exception 'the same idempotency_key must be allowed for a different user';
end $$;

-- Clean up that probe row so later single-row assertions on 'order-A-001'
-- (which belongs to the other user) stay unambiguous.
delete from public.payment_orders
where user_id = '44444444-4444-4444-4444-444444444444'
  and idempotency_key = 'order-A-001';

-- --- 4c. one transaction hash can fund multiple orders (batched pay) ------
-- A single Stellar tx can carry several BillPaymentRouter.pay() operations,
-- each emitting its own BillPaid event keyed by its own order_ref. The
-- order_ref (enforced unique below) is the true idempotency link, so the
-- same tx hash may legitimately fund more than one order. 0008 relaxed the
-- UNIQUE index 0007 added; attaching the same evidence to two orders must
-- no longer raise a unique violation.
set role service_role;
update public.payment_orders
set onchain_tx_hash = 'tx-shared-evidence'
where idempotency_key = 'order-A-001';
update public.payment_orders
set onchain_tx_hash = 'tx-shared-evidence'
where idempotency_key = 'order-B-001';
update public.payment_orders set onchain_tx_hash = null where idempotency_key = 'order-A-001';
update public.payment_orders set onchain_tx_hash = null where idempotency_key = 'order-B-001';

-- --- 5a. order_ref is enforced unique -------------------------------------
do $$
begin
  begin
    perform pg_temp.seed_order(
      '33333333-3333-3333-3333-333333333333', 'order-A-002', repeat('aa', 32), 'USDC',
      'GUSER0000000000000000000000000000000000000000000000000C'
    );
    raise exception 'a duplicate order_ref must be rejected by a UNIQUE constraint - two orders could otherwise claim the same on-chain payment';
  exception
    when unique_violation then
      null; -- expected
  end;
end $$;

-- --- 5b. order_ref must be exactly 32 bytes -------------------------------
do $$
begin
  begin
    perform pg_temp.seed_order(
      '33333333-3333-3333-3333-333333333333', 'order-A-003', repeat('ee', 16), 'USDC',
      'GUSER0000000000000000000000000000000000000000000000000C'
    );
    raise exception 'order_ref must be rejected when it is not exactly 32 bytes';
  exception
    when check_violation then
      null; -- expected
  end;
end $$;

-- --- 5c. generated order_ref_hex always matches order_ref ------------------
do $$
declare
  hex text;
begin
  select order_ref_hex into hex from public.payment_orders where idempotency_key = 'order-A-001';
  if hex <> repeat('aa', 32) then
    raise exception 'order_ref_hex should be the hex encoding of order_ref, got %', hex;
  end if;
end $$;

-- --- 6. updated_at is bumped automatically on UPDATE ---------------------
do $$
declare
  before_ts timestamptz;
  after_ts timestamptz;
begin
  select updated_at into before_ts from public.payment_orders where idempotency_key = 'order-A-001';
  perform pg_sleep(0.01);
  update public.payment_orders set status = 'funded' where idempotency_key = 'order-A-001';
  select updated_at into after_ts from public.payment_orders where idempotency_key = 'order-A-001';
  if after_ts <= before_ts then
    raise exception 'updated_at should advance on UPDATE (before=%, after=%)', before_ts, after_ts;
  end if;
end $$;
reset role;

rollback; -- leave no trace; this file only asserts, it doesn't seed data

\echo '0003/0004/0005 PAYMENT_ORDERS ASSERTIONS PASSED'
