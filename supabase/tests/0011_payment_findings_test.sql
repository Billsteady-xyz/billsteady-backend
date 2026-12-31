-- Assertions for 0011_payment_findings.sql. Run after all migrations, same
-- stub harness as the other files.

begin;

insert into public.users (id, stellar_address) values
  ('77777777-7777-4777-8777-777777777777', 'GUSER0000000000000000000000000000000000000000000000000F');
insert into public.payment_orders (
  id, user_id, biller_service_id, onchain_biller_id, biller_name, customer_ref, amount_kobo, provider,
  idempotency_key, stellar_address, asset_code, order_ref, asset_amount_stroops, rate_ngn_per_asset,
  expires_at, status, failure_reason
)
select
  ('0000000' || n || '-0000-4000-8000-000000000000')::uuid, '77777777-7777-4777-8777-777777777777',
  'mtn', 'mtn', 'MTN airtime', '0801', 100000, 'vtpass', 'k' || n, 'GUSER', 'XLM',
  decode(repeat('0' || n, 32), 'hex'), 500, 300, now(), s, case s when 'failed' then 'too late' end
from (values (1, 'quote'), (2, 'failed'), (3, 'paying'), (4, 'paid')) v (n, s);

set role service_role;
do $$
declare
  n int;
begin
  -- The same shape PostgREST sends for resolution=ignore-duplicates.
  for i in 1..2 loop
    insert into public.payment_findings (order_id, tx_hash, kind, payer, token, amount_stroops, reason)
    values ('00000001-0000-4000-8000-000000000000', repeat('ab', 32), 'rejected_payment', 'GUSER', 'CXLM',
      170141183460469231731687303715884105727, 'underpaid')
    on conflict (order_id, tx_hash, kind, token) do nothing;
  end loop;
  select count(*) into n from public.payment_findings;
  if n <> 1 then raise exception 'recording the same finding twice must keep one row, saw %', n; end if;

  -- The finding and the failed order. Not the order that only just started
  -- paying, nor the paid one, nor the quote itself.
  if public.count_open_payment_issues() <> 2 then
    raise exception 'expected 2 open issues, saw %', public.count_open_payment_issues();
  end if;
  if (select array_agg(kind order by kind) from public.open_payment_issues) <> '{failed_order,rejected_payment}' then
    raise exception 'unexpected open issue kinds';
  end if;

  begin
    update public.payment_findings set resolved_at = null;
    raise exception 'service_role must not be able to change a finding';
  exception when insufficient_privilege then null;
  end;
  begin
    delete from public.payment_findings;
    raise exception 'service_role must not be able to delete a finding';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.payment_findings (order_id, tx_hash, kind, payer, token, amount_stroops, reason)
    values ('00000001-0000-4000-8000-000000000000', repeat('ab', 32), 'made_up', 'G', 'C', 1, 'x');
    raise exception 'an unknown kind must be refused';
  exception when check_violation then null;
  end;
end $$;
reset role;

-- --- scan_gaps: same rules -------------------------------------------------
set role service_role;
do $$
begin
  for i in 1..2 loop
    insert into public.scan_gaps (router_contract_id, kind, from_ledger, to_ledger, event_count, tx_hashes)
    values ('CR', 'malformed_events', 5, 7, 40, '{aa,bb}'), ('CR', 'missed_ledgers', 1, 4, null, '{}')
    on conflict (router_contract_id, kind, from_ledger, to_ledger, tx_hashes) do nothing;
  end loop;
  if public.count_open_payment_issues() <> 4 then
    raise exception 'two scan gaps must add two open issues, saw %', public.count_open_payment_issues();
  end if;
  if not exists (
    select 1 from public.open_payment_issues
    where kind = 'malformed_events' and order_id is null and reason = 'ledgers 5-7, 40 event(s): aa bb'
  ) then raise exception 'a scan gap must say where to look'; end if;
  begin
    update public.scan_gaps set resolved_at = now();
    raise exception 'service_role must not be able to change a scan gap';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

-- A second page can hold other unreadable events of the very same ledgers.
insert into public.scan_gaps (router_contract_id, kind, from_ledger, to_ledger, event_count, tx_hashes)
values ('CR', 'malformed_events', 5, 7, 1, '{cc}')
on conflict (router_contract_id, kind, from_ledger, to_ledger, tx_hashes) do nothing;
do $$
begin
  if (select count(*) from public.scan_gaps where kind = 'malformed_events') <> 2 then
    raise exception 'unreadable events of a second page were dropped';
  end if;
end $$;
update public.scan_gaps set resolved_at = now();

-- An operator resolves it; reconcile seeing the payment again changes nothing.
update public.payment_findings set resolved_at = now();
set role service_role;
do $$
begin
  insert into public.payment_findings (order_id, tx_hash, kind, payer, token, amount_stroops, reason)
  values ('00000001-0000-4000-8000-000000000000', repeat('ab', 32), 'rejected_payment', 'GUSER', 'CXLM', 1, 'underpaid')
  on conflict (order_id, tx_hash, kind, token) do nothing;
  if (select resolved_at from public.payment_findings) is null then
    raise exception 'recording a finding again must not reopen it';
  end if;
  if public.count_open_payment_issues() <> 1 then
    raise exception 'a resolved finding must leave the open list';
  end if;
end $$;
reset role;

-- An order that has been paying for a while joins the list.
alter table public.payment_orders disable trigger payment_orders_updated_at;
update public.payment_orders set updated_at = now() - interval '11 minutes' where status = 'paying';
do $$
begin
  if not exists (select 1 from public.open_payment_issues where kind = 'stuck_paying') then
    raise exception 'an order stuck in paying must be listed';
  end if;
  begin
    delete from public.payment_orders where id = '00000001-0000-4000-8000-000000000000';
    raise exception 'an order with a finding must not be deletable' using errcode = 'P0001';
  exception when foreign_key_violation then null;
  end;
end $$;

do $$
declare
  who text;
  what text;
begin
  foreach who in array array['anon', 'authenticated'] loop
    foreach what in array array[
      'select 1 from public.payment_findings',
      'select 1 from public.scan_gaps',
      'select 1 from public.open_payment_issues',
      'select public.count_open_payment_issues()'
    ] loop
      execute format('set local role %I', who);
      begin
        execute what;
        raise exception '% must not be able to run: %', who, what;
      exception when insufficient_privilege then null;
      end;
      reset role;
    end loop;
  end loop;

  if exists (
    select 1 from pg_class
    where oid in ('public.payment_findings'::regclass, 'public.scan_gaps'::regclass) and not relrowsecurity
  ) then
    raise exception 'payment_findings and scan_gaps must have RLS enabled';
  end if;
  if (
    select string_agg(privilege_type, ',' order by privilege_type)
    from information_schema.role_table_grants
    where table_schema = 'public' and table_name = 'payment_findings' and grantee = 'service_role'
  ) is distinct from 'INSERT,SELECT' then
    raise exception 'service_role must hold exactly INSERT and SELECT on payment_findings';
  end if;
end $$;

rollback;

\echo '0011 PAYMENT FINDINGS ASSERTIONS PASSED'
