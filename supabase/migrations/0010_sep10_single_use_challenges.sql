-- 0010: a signed SEP-10 challenge can be exchanged for a session once.
--
-- The functions keep no record of the challenges they issue, so a captured
-- signed challenge could be exchanged for a fresh session again and again
-- for as long as the SDK accepts it (its own 5 minutes plus a 5 minute
-- grace). The primary key makes the second exchange fail.
--
-- Append-only: adds one table and one function, touches nothing existing.

create table public.sep10_used_challenges (
  -- Hex hash of the challenge transaction body. Not of the signed envelope:
  -- extra signatures change that without changing the challenge.
  challenge_hash text primary key check (challenge_hash ~ '^[0-9a-f]{64}$'),
  used_at timestamptz not null default now()
);

create index sep10_used_challenges_used_at_idx on public.sep10_used_challenges (used_at);

alter table public.sep10_used_challenges enable row level security;
-- service_role is revoked too, then given exactly what the function uses:
-- the grant below is then what makes it work, not whatever default
-- privileges a project happens to have.
revoke all on public.sep10_used_challenges from public, anon, authenticated, service_role;
-- update: SELECT ... FOR UPDATE in the cleanup below needs it.
grant select, insert, update, delete on public.sep10_used_challenges to service_role;

-- true the first time a hash is seen, false every time after.
create function public.consume_sep10_challenge(p_hash text)
returns boolean
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_inserted integer;
begin
  -- An hour is far beyond the ten minutes a challenge can stay valid, so a
  -- row is only forgotten once its challenge is useless anyway.
  delete from public.sep10_used_challenges d
  where d.challenge_hash in (
    select x.challenge_hash
    from public.sep10_used_challenges x
    where x.used_at < now() - interval '1 hour'
    limit 100
    for update skip locked
  );

  insert into public.sep10_used_challenges (challenge_hash)
  values (p_hash)
  on conflict (challenge_hash) do nothing;
  get diagnostics v_inserted = row_count;
  return v_inserted = 1;
end;
$$;

revoke execute on function public.consume_sep10_challenge(text) from public, anon, authenticated, service_role;
grant execute on function public.consume_sep10_challenge(text) to service_role;
