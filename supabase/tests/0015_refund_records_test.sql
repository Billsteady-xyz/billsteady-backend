-- Assertions for 0015_refund_records.sql. Run after all migrations, same stub
-- harness as the other files.

begin;

insert into public.users (id, stellar_address) values
  ('99999999-9999-4999-8999-999999999999', 'GUSER000000000000000000000000000000000000000000000000R1');
insert into public.payment_orders (
  id, user_id, biller_service_id, onchain_biller_id, biller_name, customer_ref, amount_kobo, provider,
  idempotency_key, stellar_address, asset_code, order_ref, asset_amount_stroops, rate_ngn_per_asset,
  expires_at, status, onchain_tx_hash
)
select
  ('0000000' || n || '-0000-4000-8000-000000000015')::uuid, '99999999-9999-4999-8999-999999999999',
  'mtn', 'mtn', 'MTN airtime', '0801', 100000, 'vtpass', 'r' || n, 'GUSER', 'XLM',
  decode(repeat('d' || n, 32), 'hex'), 500, 300, now(), s, repeat('a' || n, 32)
from (values (1, 'failed'), (2, 'paid'), (3, 'paying'), (4, 'failed')) v (n, s);
-- The paid order was paid a second time, in two tokens.
insert into public.payment_findings (order_id, tx_hash, kind, payer, token, amount_stroops, reason)
select '00000002-0000-4000-8000-000000000015', repeat('bb', 32), 'duplicate_payment', 'GUSER', t, 500, 'again'
from unnest(array['CXLM', 'CUSDC']) t;

create function pg_temp.fails(p_sql text, p_like text) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    if sqlerrm not like p_like then raise exception 'wrong error for [%]: %', p_sql, sqlerrm; end if;
    return;
  end;
  raise exception 'should have failed: %', p_sql;
end $$;

do $$
declare
  o1 constant text := '00000001-0000-4000-8000-000000000015';
  o2 constant text := '00000002-0000-4000-8000-000000000015';
  o3 constant text := '00000003-0000-4000-8000-000000000015';
  o4 constant text := '00000004-0000-4000-8000-000000000015';
  call constant text := 'select public.record_refund(%L, %L, %L)';
begin
  -- Not by hand, without proof.
  perform pg_temp.fails(format('update public.payment_orders set status = ''refunded'' where id = %L', o1), '%record_refund%');

  -- Nothing owed: a paid order, one still being paid, the wrong payment.
  perform pg_temp.fails(format(call, o2, repeat('a2', 32), repeat('c1', 32)), 'no refund is owed%');
  perform pg_temp.fails(format(call, o3, repeat('a3', 32), repeat('c1', 32)), 'no refund is owed%');
  perform pg_temp.fails(format(call, o1, repeat('a4', 32), repeat('c1', 32)), 'no refund is owed%');
  perform pg_temp.fails(format(call, o1, repeat('a1', 32), 'not a hash'), '%check constraint%');
  perform pg_temp.fails(format(call, o1, repeat('a1', 32), repeat('a1', 32)), '%refunds_not_the_payment%');
  if exists (select 1 from public.refunds) then raise exception 'a refused refund must leave nothing behind'; end if;

  -- A failed order. Capitals and spaces from copying are fine.
  if public.record_refund(o1::uuid, repeat('a1', 32), ' ' || upper(repeat('c1', 32)) || ' ') <> 'order refunded' then
    raise exception 'unexpected result';
  end if;
  if (select status from public.payment_orders where id = o1::uuid) <> 'refunded' then
    raise exception 'the order must be refunded';
  end if;

  -- Never twice, and never with a hash already used for someone else.
  perform pg_temp.fails(format(call, o1, repeat('a1', 32), repeat('c2', 32)), '%already refunded%');
  perform pg_temp.fails(format(call, o4, repeat('a4', 32), repeat('c1', 32)), '%refunds_pkey%');
  if (select status from public.payment_orders where id = o4::uuid) <> 'failed' then
    raise exception 'a reused hash must not close another order';
  end if;

  -- A second payment: both tokens close, and the paid order stays paid.
  if public.record_refund(o2::uuid, repeat('bb', 32), repeat('c3', 32)) <> '2 finding(s) closed' then
    raise exception 'both findings must close';
  end if;
  if (select status from public.payment_orders where id = o2::uuid) <> 'paid' then
    raise exception 'refunding a duplicate must not touch the order';
  end if;
  if (select count(*) from public.open_payment_issues where order_id in (o1::uuid, o2::uuid)) <> 0 then
    raise exception 'refunded payments must leave the open list';
  end if;
end $$;

-- The app's own key can show refunds, never make one.
set role service_role;
do $$
begin
  if (select count(*) from public.refunds) <> 2 then raise exception 'service_role must be able to read refunds'; end if;
  perform pg_temp.fails('insert into public.refunds values (repeat(''c9'', 32), ''00000004-0000-4000-8000-000000000015'', repeat(''a4'', 32))', 'permission denied%');
  perform pg_temp.fails('select public.record_refund(''00000004-0000-4000-8000-000000000015'', repeat(''a4'', 32), repeat(''c9'', 32))', 'permission denied%');
  perform pg_temp.fails('update public.payment_orders set status = ''refunded'' where id = ''00000004-0000-4000-8000-000000000015''', '%record_refund%');
end $$;
reset role;

set role authenticated;
select pg_temp.fails('select 1 from public.refunds', 'permission denied%');
reset role;

rollback;

\echo '0015 REFUND RECORDS ASSERTIONS PASSED'
