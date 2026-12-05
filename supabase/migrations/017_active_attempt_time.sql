begin;

alter table private.attempts
  add column if not exists active_seconds bigint check (active_seconds >= 0);

create or replace function private.result_json(p private.attempts)
returns jsonb language sql stable set search_path='' as $$
 select jsonb_build_object(
  'id',p.id,'testId',t.data->>'id','versionId',p.version_id,'name',p.name,
  'group',p.student_group,'status',p.status,'attemptNumber',p.attempt_number,
  'startedAt',p.started_at,'submittedAt',p.submitted_at,
  'durationSeconds',coalesce(p.active_seconds,
    case when p.started_at is not null and p.submitted_at is not null
      then greatest(0,floor(extract(epoch from (p.submitted_at-p.started_at))))::bigint end),
  'correct',p.correct,'total',p.total,
  'percentage',case when p.total=0 then 0 else round(p.correct*100.0/p.total)::integer end,
  'testTitle',t.data->>'title','exam',t.data->>'exam','taskNumber',t.data->'taskNumber',
  'exercises',review.exercises,'taskCount',review.task_count
 )
 from private.tests t
 cross join lateral (
  select jsonb_agg(private.result_exercise(e,p.answers->(e->>'id')) order by n) exercises,
   coalesce(sum(case when e->>'type'='group' then jsonb_array_length(e->'items') else 1 end),0) task_count
  from jsonb_array_elements(t.data->'exercises') with ordinality as child(e,n)
 ) review
 where t.version_id=p.version_id;
$$;

-- Keep timing and grading in the same transaction. The legacy endpoint remains
-- available to older pages, and content imports can reapply its grading logic.
create or replace function public.submit_timed_attempt(p_args jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 u uuid:=private.require_user();
 p private.attempts;
 measured numeric;
begin
 select * into p from private.attempts
 where id=(p_args->>'attemptId')::uuid and owner_id=u for update;
 if p.id is null then raise exception 'Попытка недоступна.';end if;
 if p.status='submitted' then return private.result_json(p);end if;
 if jsonb_typeof(p_args->'activeSeconds') is distinct from 'number' then
  raise exception 'Некорректное время прохождения.';
 end if;
 measured:=(p_args->>'activeSeconds')::numeric;
 if measured<0 or measured<>trunc(measured) or measured>9007199254740991 then
  raise exception 'Некорректное время прохождения.';
 end if;
 update private.attempts set active_seconds=least(
  measured,greatest(0,floor(extract(epoch from (now()-p.started_at))))
 )::bigint where id=p.id;
 return public.submit_attempt(p_args);
end $$;

revoke all on function public.submit_timed_attempt(jsonb) from public,anon;
grant execute on function public.submit_timed_attempt(jsonb) to authenticated;

commit;
