-- Assertions for 0005_billers_and_quotes.sql: the public biller catalogue,
-- the Symbol-safe on-chain id guard, and the payment_orders columns that
-- carry the locked quote. Run after 0001-0005 are applied, same stub auth
-- harness as the other test files - see _stub_auth_schema.sql.
--
-- 0003/0004 tests already cover order_ref/order_ref_hex uniqueness and the
-- biller_settlements ownership rules on the post-0005 schema; this file
-- covers what 0005 itself introduces.

begin;

-- A real user row, so the FK assertion below fails on the biller reference
-- (what it is testing) and not on user_id first.
insert into public.users (id, stellar_address) values
  ('66666666-6666-4666-8666-666666666666', 'GUSER0000000000000000000000000000000000000000000000000Y');

-- --- the catalogue is seeded and every on-chain id is a Soroban Symbol --
do $$
declare
  n int;
  bad int;
begin
  select count(*) into n from public.billers;
  if n <> 5 then raise exception 'expected the five seeded billers, saw %', n; end if;

  select count(*) into bad from public.billers where onchain_biller_id !~ '^[A-Za-z0-9_]{1,32}$';
  if bad <> 0 then raise exception '% biller(s) have an on-chain id that is not a valid Soroban Symbol', bad; end if;

  -- The VTpass id and the on-chain id are deliberately different strings.
  if not exists (
    select 1 from public.billers
    where service_id = 'ikeja-electric' and onchain_biller_id = 'ikeja_electric'
  ) then
    raise exception 'ikeja-electric must map to the Symbol-safe ikeja_electric on-chain id';
  end if;
end $$;

-- --- a hyphen can never reach the contract through this table -----------
set role service_role;
do $$
begin
  begin
    insert into public.billers (service_id, onchain_biller_id, category, display_name, customer_ref_label)
    values ('bad-service', 'bad-service', 'electricity', 'Bad', 'Meter');
    raise exception 'a VTpass id containing a hyphen must not be accepted as an on-chain id';
  exception
    when check_violation then
      null; -- expected
  end;

  begin
    insert into public.billers (service_id, onchain_biller_id, category, display_name, customer_ref_label)
    values ('mtn-second', 'mtn', 'airtime', 'Duplicate MTN', 'Phone');
    raise exception 'two billers must not share an on-chain id - the contract map key would be ambiguous';
  exception
    when unique_violation then
      null; -- expected
  end;
end $$;
reset role;

-- --- public read, service-role-only write --------------------------------
set role anon;
do $$
declare
  n int;
begin
  select count(*) into n from public.billers;
  if n <> 5 then raise exception 'anon must be able to read the public biller catalogue, saw %', n; end if;

  begin
    insert into public.billers (service_id, onchain_biller_id, category, display_name, customer_ref_label)
    values ('forged', 'forged', 'airtime', 'Forged', 'Phone');
    raise exception 'anon must not be able to add billers';
  exception
    when insufficient_privilege then
      null; -- expected
  end;
end $$;
reset role;

-- --- payment_orders now references a real biller identity ----------------
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'payment_orders' and column_name = 'biller_id'
  ) then
    raise exception 'the old saved_billers uuid biller_id column should be gone after 0005';
  end if;

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'payment_orders'
      and column_name in (
        'biller_service_id', 'onchain_biller_id', 'biller_name', 'customer_ref',
        'asset_amount_stroops', 'rate_ngn_per_asset', 'rate_locked_at', 'expires_at',
        'failure_reason', 'order_ref_hex'
      )
    group by 1
    having count(*) <> 10
  ) then
    raise exception 'payment_orders is missing one or more 0005 quote columns';
  end if;
end $$;

-- A nonexistent VTpass service id must be rejected by the FK, not stored.
set role service_role;
do $$
begin
  begin
    insert into public.payment_orders (
      user_id, biller_service_id, onchain_biller_id, biller_name, customer_ref,
      amount_kobo, provider, idempotency_key, stellar_address, asset_code, order_ref,
      asset_amount_stroops, rate_ngn_per_asset, expires_at
    ) values (
      '66666666-6666-4666-8666-666666666666', 'not-a-biller', 'not_a_biller', 'Nope', 'x',
      100, 'vtpass', 'fk-check', 'GUSER0000000000000000000000000000000000000000000000000Z', 'USDC',
      decode(repeat('12', 32), 'hex'), 1, 1500, now() + interval '10 minutes'
    );
    raise exception 'an order for an unknown biller must be rejected by the FK';
  exception
    when foreign_key_violation then
      null; -- expected
  end;
end $$;

-- --- biller_settlements keys on the on-chain id, not the VTpass id ------
do $$
begin
  begin
    insert into public.biller_settlements (onchain_biller_id, asset_code, settlement_address)
    values ('not-a-symbol', 'USDC', 'GSETTLEMENT00000000000000000000000000000000000000000000');
    raise exception 'a hyphenated VTpass id must not be accepted as a settlement key';
  exception
    when check_violation then
      null; -- expected
  end;

  begin
    insert into public.biller_settlements (onchain_biller_id, asset_code, settlement_address)
    values ('biller_not_in_catalogue', 'USDC', 'GSETTLEMENT00000000000000000000000000000000000000000000');
    raise exception 'a settlement must point at a biller in the catalogue';
  exception
    when foreign_key_violation then
      null; -- expected
  end;
end $$;
reset role;

rollback; -- leave no trace; this file only asserts, it doesn't seed data

\echo '0005 BILLERS/QUOTE ASSERTIONS PASSED'
