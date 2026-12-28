-- Assertions for 0009_rate_limits.sql: counting, isolation between keys and
-- windows, cleanup, and that no client role can reach any of it. Run after
-- all migrations, same stub harness as the other files.

begin;

set role service_role;
do $$
declare
  r record;
  i int;
begin
  for i in 1..3 loop
    select * into r from public.consume_rate_limit('t:a', 3, 3600);
    if not r.allowed or r.retry_after_seconds <> 0 then
      raise exception 'hit % of 3 should be allowed, got %', i, r;
    end if;
  end loop;

  for i in 1..5 loop
    select * into r from public.consume_rate_limit('t:a', 3, 3600);
    if r.allowed then raise exception 'a hit over the limit must be refused'; end if;
    if r.retry_after_seconds not between 1 and 3600 then
      raise exception 'retry_after must lie inside the window, got %', r.retry_after_seconds;
    end if;
  end loop;
  if (select hits from public.rate_limits where bucket_key = 't:a') <> 4 then
    raise exception 'hits must stop at limit + 1';
  end if;

  select * into r from public.consume_rate_limit('t:b', 3, 3600);
  if not r.allowed then raise exception 'one key must not use up another key''s allowance'; end if;

  -- A finished window no longer counts.
  update public.rate_limits set window_start = window_start - interval '1 hour',
    expires_at = expires_at - interval '1 hour' where bucket_key = 't:a';
  select * into r from public.consume_rate_limit('t:a', 3, 3600);
  if not r.allowed then raise exception 'a new window must start from zero'; end if;

  -- Cleanup is one call in a hundred: over 3000 calls, missing every time
  -- has odds of about 1 in 10^13.
  for i in 1..3000 loop
    perform public.consume_rate_limit('t:sweep', 1, 3600);
  end loop;
  if exists (select 1 from public.rate_limits where expires_at < now()) then
    raise exception 'finished windows must be cleaned up';
  end if;

  begin
    perform public.consume_rate_limit('', 1, 60);
    raise exception 'an empty key must be refused' using errcode = 'P0001';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.consume_rate_limit('t:c', 0, 60);
    raise exception 'a zero limit must be refused' using errcode = 'P0001';
  exception when invalid_parameter_value then null;
  end;
end $$;
reset role;

do $$
declare
  who text;
begin
  foreach who in array array['anon', 'authenticated'] loop
    execute format('set local role %I', who);
    begin
      perform public.consume_rate_limit('victim', 1, 60);
      raise exception '% must not be able to call consume_rate_limit', who;
    exception when insufficient_privilege then null;
    end;
    begin
      perform 1 from public.rate_limits;
      raise exception '% must not be able to read rate_limits', who;
    exception when insufficient_privilege then null;
    end;
    reset role;
  end loop;

  if not (select relrowsecurity from pg_class where oid = 'public.rate_limits'::regclass) then
    raise exception 'rate_limits must have RLS enabled';
  end if;
  if not exists (
    select 1 from pg_proc where oid = 'public.consume_rate_limit(text,integer,integer)'::regprocedure
      and not prosecdef and proconfig @> array['search_path=""']
  ) then
    raise exception 'consume_rate_limit must be security invoker with an empty search_path';
  end if;
end $$;

-- service_role holds exactly what the migration grants, so passing above
-- proves those grants suffice without the stub's (or a project's) defaults.
do $$
declare
  got text;
begin
  select string_agg(privilege_type, ',' order by privilege_type) into got
  from information_schema.role_table_grants
  where table_schema = 'public' and table_name = 'rate_limits' and grantee = 'service_role';
  if got is distinct from 'DELETE,INSERT,SELECT,UPDATE' then
    raise exception 'service_role privileges on rate_limits are %, expected DELETE,INSERT,SELECT,UPDATE', got;
  end if;
end $$;

rollback;

\echo '0009 RATE LIMIT ASSERTIONS PASSED'
