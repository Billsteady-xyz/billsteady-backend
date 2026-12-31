-- Assertions for 0012_reconcile_state.sql. Run after all migrations, same
-- stub harness as the other files.

begin;

set role service_role;
do $$
begin
  -- The same shape PostgREST sends for resolution=merge-duplicates.
  for i in 1..2 loop
    insert into public.reconcile_state (router_contract_id, cursor, updated_at) values ('CROUTER', 'c' || i, now())
    on conflict (router_contract_id) do update
      set router_contract_id = excluded.router_contract_id, cursor = excluded.cursor, updated_at = excluded.updated_at;
  end loop;
  if (select array_agg(cursor) from public.reconcile_state) <> '{c2}' then
    raise exception 'a router must have one row, holding its latest cursor';
  end if;
end $$;
reset role;

do $$
declare
  who text;
begin
  foreach who in array array['anon', 'authenticated'] loop
    execute format('set local role %I', who);
    begin
      perform 1 from public.reconcile_state;
      raise exception '% must not be able to read reconcile_state', who;
    exception when insufficient_privilege then null;
    end;
    reset role;
  end loop;

  if not (select relrowsecurity from pg_class where oid = 'public.reconcile_state'::regclass) then
    raise exception 'reconcile_state must have RLS enabled';
  end if;
  if (
    select string_agg(privilege_type, ',' order by privilege_type)
    from information_schema.role_table_grants
    where table_schema = 'public' and table_name = 'reconcile_state' and grantee = 'service_role'
  ) is distinct from 'INSERT,SELECT,UPDATE' then
    raise exception 'service_role must hold exactly INSERT, SELECT and UPDATE on reconcile_state';
  end if;
end $$;

rollback;

\echo '0012 RECONCILE STATE ASSERTIONS PASSED'
