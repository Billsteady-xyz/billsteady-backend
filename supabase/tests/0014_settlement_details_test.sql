-- Assertions for 0014_settlement_details.sql. Run after all migrations, same
-- stub harness as the other files.

begin;

insert into public.users (id, stellar_address) values
  ('88888888-8888-4888-8888-888888888881', 'GUSER000000000000000000000000000000000000000000000000S1'),
  ('88888888-8888-4888-8888-888888888882', 'GUSER000000000000000000000000000000000000000000000000S2');

set role service_role;
insert into public.payment_orders (
  id, user_id, biller_service_id, onchain_biller_id, biller_name, customer_ref, amount_kobo, provider,
  idempotency_key, stellar_address, asset_code, order_ref, asset_amount_stroops, rate_ngn_per_asset,
  expires_at, payer_phone, meter_type
)
select
  ('0000000' || n || '-0000-4000-8000-000000000014')::uuid,
  ('88888888-8888-4888-8888-88888888888' || n)::uuid,
  'ikeja-electric', 'ikeja_electric', 'Ikeja Electric', '1111111111111', 500000, 'vtpass', 's' || n, 'GUSER', 'XLM',
  decode(repeat('e' || n, 32), 'hex'), 500, 300, now(), '2348031234567', 'prepaid'
from generate_series(1, 2) n;

do $$
declare
  bad text;
begin
  foreach bad in array array['08031234567', '+2348031234567', '234803123456', '447911123456', ''] loop
    begin
      update public.payment_orders set payer_phone = bad where idempotency_key = 's1';
      raise exception 'payer_phone must not accept %', bad;
    exception when check_violation then null;
    end;
  end loop;

  begin
    update public.payment_orders set meter_type = 'other' where idempotency_key = 's1';
    raise exception 'meter_type must be prepaid or postpaid';
  exception when check_violation then null;
  end;

  -- Two orders must never share a purchase id: asking about one would report
  -- the other's result.
  update public.payment_orders set provider_request_id = 'req-1' where idempotency_key = 's1';
  begin
    update public.payment_orders set provider_request_id = 'req-1' where idempotency_key = 's2';
    raise exception 'provider_request_id must be unique';
  exception when unique_violation then null;
  end;
end $$;
reset role;

-- --- a user reads their own phone number and nobody else's ---------------
set role authenticated;
select set_config('request.jwt.claim.sub', '88888888-8888-4888-8888-888888888881', true);
do $$
declare
  owners uuid[];
begin
  if auth.uid() is distinct from '88888888-8888-4888-8888-888888888881'::uuid then
    raise exception 'test harness: auth.uid() is %, so nothing below proves anything', auth.uid();
  end if;
  select array_agg(user_id) into owners from public.payment_orders where payer_phone is not null;
  if owners is distinct from array['88888888-8888-4888-8888-888888888881'::uuid] then
    raise exception 'a user must see only their own payer_phone, saw rows of %', owners;
  end if;
end $$;
select set_config('request.jwt.claim.sub', '', true);
reset role;

set role anon;
do $$
declare
  n int;
begin
  select count(*) into n from public.payment_orders;
  if n <> 0 then raise exception 'anon must not see any order'; end if;
exception when insufficient_privilege then null;
end $$;
reset role;

rollback;

\echo '0014 SETTLEMENT DETAILS ASSERTIONS PASSED'
