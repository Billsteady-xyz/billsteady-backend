\set ON_ERROR_STOP on
begin;
set local role service_role;
insert into public.survey_responses (delete_code_hash, country, paid, contact, joins_test, consented)
values (repeat('a', 64), 'uk', 'direct', 'x@example.org', true, true) returning id;
insert into public.survey_responses (delete_code_hash, country, paid) values (repeat('b', 64), 'uk', 'no') returning id;

do $$ begin
  begin perform contact from public.survey_responses; raise exception 'service_role must not read contacts';
  exception when insufficient_privilege then null; end;
  begin delete from public.survey_responses; raise exception 'service_role must not delete freely';
  exception when insufficient_privilege then null; end;
  begin
    insert into public.survey_responses (delete_code_hash, country, paid, contact, joins_test) values (repeat('c', 64), 'uk', 'no', 'x', true);
    raise exception 'a contact without consent must be refused';
  exception when check_violation then null; end;
  if not public.delete_survey_response(repeat('a', 64)) then raise exception 'delete by code must work'; end if;
  if public.delete_survey_response(repeat('a', 64)) then raise exception 'a second delete finds nothing'; end if;
end $$;
reset role;
do $$ declare who text; begin
  if (select count(*) from public.survey_responses) <> 1 then raise exception 'exactly one row must be left'; end if;
  foreach who in array array['anon', 'authenticated'] loop
    execute format('set local role %I', who);
    begin perform id from public.survey_responses; raise exception '% must not read answers', who;
    exception when insufficient_privilege then null; end;
    begin perform public.delete_survey_response(repeat('b', 64)); raise exception '% must not delete', who;
    exception when insufficient_privilege then null; end;
    reset role;
  end loop;
  update public.survey_responses set expires_at = current_date - 1;
  perform public.purge_survey_responses();
  if exists (select 1 from public.survey_responses) then raise exception 'expired answers must be purged'; end if;
end $$;
rollback;
