-- Assertions for 0010_sep10_single_use_challenges.sql. Run after all
-- migrations, same stub harness as the other files.

begin;

set role service_role;
do $$
declare
  h text := repeat('ab', 32);
begin
  if not public.consume_sep10_challenge(h) then raise exception 'first use must succeed'; end if;
  if public.consume_sep10_challenge(h) then raise exception 'second use must fail'; end if;
  if not public.consume_sep10_challenge(repeat('cd', 32)) then
    raise exception 'another challenge must be unaffected';
  end if;
end $$;
reset role;

do $$
declare
  who text;
begin
  -- As the owner, so used_at can be backdated.
  update public.sep10_used_challenges set used_at = now() - interval '30 minutes'
    where challenge_hash = repeat('ab', 32);
  if public.consume_sep10_challenge(repeat('ab', 32)) then
    raise exception 'a use from 30 minutes ago must still count';
  end if;

  insert into public.sep10_used_challenges values (repeat('ef', 32), now() - interval '2 hours');
  perform public.consume_sep10_challenge(repeat('12', 32));
  if exists (select 1 from public.sep10_used_challenges where challenge_hash = repeat('ef', 32)) then
    raise exception 'uses older than an hour must be cleaned up';
  end if;

  begin
    perform public.consume_sep10_challenge('not-a-hash');
    raise exception 'a malformed hash must be refused' using errcode = 'P0001';
  exception when check_violation then null;
  end;

  foreach who in array array['anon', 'authenticated'] loop
    execute format('set local role %I', who);
    begin
      perform public.consume_sep10_challenge(repeat('34', 32));
      raise exception '% must not be able to call consume_sep10_challenge', who;
    exception when insufficient_privilege then null;
    end;
    begin
      perform 1 from public.sep10_used_challenges;
      raise exception '% must not be able to read sep10_used_challenges', who;
    exception when insufficient_privilege then null;
    end;
    reset role;
  end loop;

  if not (select relrowsecurity from pg_class where oid = 'public.sep10_used_challenges'::regclass) then
    raise exception 'sep10_used_challenges must have RLS enabled';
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
  where table_schema = 'public' and table_name = 'sep10_used_challenges' and grantee = 'service_role';
  if got is distinct from 'DELETE,INSERT,SELECT,UPDATE' then
    raise exception 'service_role privileges on sep10_used_challenges are %, expected DELETE,INSERT,SELECT,UPDATE', got;
  end if;
end $$;

rollback;

\echo '0010 SEP-10 SINGLE USE ASSERTIONS PASSED'
