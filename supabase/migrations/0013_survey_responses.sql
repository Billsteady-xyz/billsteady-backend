-- 0013: answers to the "keeping the lights on back home" research survey.
--
-- Holds personal data (an optional contact), so: no client role can read it,
-- every row has an end date, and the person can delete theirs with a code
-- only they were given (we keep its hash).
--
-- Append-only: adds one table and two functions, touches nothing existing.

create table public.survey_responses (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  expires_at date not null default date '2027-03-31',
  delete_code_hash text not null unique check (delete_code_hash ~ '^[0-9a-f]{64}$'),
  -- Where the link was shared, e.g. 'reddit-nigeria'. Never a person.
  source text check (source ~ '^[a-z0-9-]{1,40}$'),
  country text not null check (country in ('uk','ireland','europe','us_canada','gulf','nigeria','other')),
  paid text not null check (paid in ('direct','sent_money','both','no')),
  times text check (times in ('1_2','3_5','6_plus','not_sure')),
  knew text check (knew in ('asked','reminder','guessed','lights_out','other')),
  lights_out text check (lights_out in ('never','once','more','not_sure')),
  meter text check (meter in ('prepaid','postpaid','not_sure')),
  used text check (length(used) <= 200),
  hardest text check (length(hardest) <= 500),
  contact text check (length(contact) <= 120),
  joins_test boolean not null default false,
  consented boolean not null default false,
  constraint contact_needs_consent check (contact is null or (joins_test and consented)),
  constraint joining_needs_contact check (not joins_test or contact is not null)
);

alter table public.survey_responses enable row level security;
revoke all on public.survey_responses from public, anon, authenticated, service_role;
-- select covers only what INSERT ... RETURNING needs. The survey function can
-- never read an answer or a contact back.
grant insert on public.survey_responses to service_role;
grant select (id) on public.survey_responses to service_role;

-- security definer: the caller may delete exactly one row, by a secret code,
-- without any right to read or delete the others.
create function public.delete_survey_response(p_code_hash text)
returns boolean
language sql
volatile
security definer
set search_path = ''
as $$
  with gone as (
    delete from public.survey_responses where delete_code_hash = p_code_hash returning 1
  )
  select exists (select 1 from gone);
$$;
revoke execute on function public.delete_survey_response(text) from public, anon, authenticated, service_role;
grant execute on function public.delete_survey_response(text) to service_role;

create function public.purge_survey_responses()
returns void
language sql
volatile
security invoker
set search_path = ''
as $$
  delete from public.survey_responses where expires_at < current_date;
$$;
revoke execute on function public.purge_survey_responses() from public, anon, authenticated, service_role;

-- Guarded only so the SQL tests can run on a Postgres without pg_cron.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('purge-survey-responses', '17 3 * * *', 'select public.purge_survey_responses()');
  else
    raise notice 'pg_cron is missing: survey answers will not be purged automatically';
  end if;
end $$;
