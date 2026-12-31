-- 0009: a shared fixed-window rate limiter for the Edge Functions.
--
-- Functions run as many short-lived isolates, so an in-memory counter would
-- reset constantly and never be shared. One upsert per request in Postgres
-- is atomic across all of them.
--
-- bucket_key looks like 'api:confirm:<user id>' or 'sep10:get:<client ip>'. An IP
-- is personal data, so rows are deleted soon after their window ends.
--
-- Append-only: adds one table and one function, touches nothing existing.

create table public.rate_limits (
  bucket_key text not null,
  window_start timestamptz not null,
  hits integer not null,
  expires_at timestamptz not null,
  primary key (bucket_key, window_start)
);

create index rate_limits_expires_at_idx on public.rate_limits (expires_at);

-- RLS on with no policies: no client role can see or change a counter.
alter table public.rate_limits enable row level security;
-- service_role is revoked too, then given exactly what the function uses:
-- the grant below is then what makes it work, not whatever default
-- privileges a project happens to have.
revoke all on public.rate_limits from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.rate_limits to service_role;

-- Counts one hit and says whether it is within the limit. Runs with the
-- caller's rights (security invoker): service_role already has everything it
-- needs, so there is no reason to hand out more.
create function public.consume_rate_limit(
  p_key text,
  p_limit integer,
  p_window_seconds integer
)
returns table (allowed boolean, retry_after_seconds integer)
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_window interval := make_interval(secs => p_window_seconds);
  v_start timestamptz;
  v_hits integer;
begin
  if p_key is null or p_key = '' or p_limit is null or p_limit < 1
     or p_window_seconds is null or p_window_seconds < 1 then
    raise exception 'consume_rate_limit: key, limit and window are required' using errcode = '22023';
  end if;

  v_start := to_timestamp(floor(extract(epoch from v_now) / p_window_seconds) * p_window_seconds);

  -- Capped at limit + 1: "over" is all we need to know, and a flood can
  -- never overflow the counter.
  insert into public.rate_limits as r (bucket_key, window_start, hits, expires_at)
  values (p_key, v_start, 1, v_start + v_window)
  on conflict (bucket_key, window_start)
    do update set hits = least(r.hits + 1, p_limit + 1)
  returning r.hits into v_hits;

  -- About one call in a hundred clears finished windows. Bounded, and it
  -- skips rows another call holds, so it can neither stall nor deadlock.
  if random() < 0.01 then
    delete from public.rate_limits d
    where (d.bucket_key, d.window_start) in (
      select x.bucket_key, x.window_start
      from public.rate_limits x
      where x.expires_at < v_now
      order by x.expires_at
      limit 1000
      for update skip locked
    );
  end if;

  allowed := v_hits <= p_limit;
  retry_after_seconds := case
    when allowed then 0
    else greatest(1, ceil(extract(epoch from (v_start + v_window - v_now)))::integer)
  end;
  return next;
end;
$$;

-- Supabase grants EXECUTE on new functions to anon and authenticated by
-- name, so revoking from PUBLIC alone would leave this callable through the
-- Data API, where anyone could burn another user's allowance.
revoke execute on function public.consume_rate_limit(text, integer, integer) from public, anon, authenticated, service_role;
grant execute on function public.consume_rate_limit(text, integer, integer) to service_role;
