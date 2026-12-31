-- Assertions for 0016_watch_key.sql. Same stub harness as the other files.
begin;
insert into public.users (id, stellar_address) values
  ('99999999-9999-4999-8999-999999999916', 'GUSER000000000000000000000000000000000000000000000000W1');

create function pg_temp.add(n int, key text) returns void language sql as $$
  insert into public.payment_orders (
    user_id, biller_service_id, onchain_biller_id, biller_name, customer_ref, amount_kobo, provider,
    idempotency_key, stellar_address, asset_code, order_ref, asset_amount_stroops, rate_ngn_per_asset,
    expires_at, status, watch_key
  ) values ('99999999-9999-4999-8999-999999999916', 'ikeja-electric', 'ikeja_electric', 'Ikeja', '45', 100000,
    'vtpass', 'w' || n, 'GUSER', 'XLM', decode(repeat('e' || n, 32), 'hex'), 500, 300, now(), 'quote', key);
$$;

do $$
begin
  perform pg_temp.add(1, null);
  -- Two relatives may answer one request, so the key is not unique.
  perform pg_temp.add(2, repeat('ab', 32));
  perform pg_temp.add(3, repeat('ab', 32));
  begin
    perform pg_temp.add(4, 'the secret itself');
  exception when check_violation then return;
  end;
  raise exception 'only a SHA-256 may be stored';
end $$;

set role anon;
do $$
declare n integer;
begin
  begin
    select count(*) into n from public.payment_orders where watch_key = repeat('ab', 32);
  exception when insufficient_privilege then return;
  end;
  if n <> 0 then raise exception 'a watch key must not open orders through the Data API'; end if;
end $$;
reset role;
rollback;

\echo '0016 WATCH KEY ASSERTIONS PASSED'
