-- Delegated content import. Existing versions, links and attempts are untouched.
begin;

create table if not exists private.test_import_access (
  owner_id uuid primary key references private.teachers(user_id) on delete cascade,
  key_hash bytea not null unique check (octet_length(key_hash) = 32)
);
alter table private.test_import_access enable row level security;
revoke all on private.test_import_access from public, anon, authenticated;

create or replace function private.test_import_topic(t jsonb) returns text
language sql immutable set search_path = '' as $$
  select case
    when starts_with(t->>'title', (t->>'exam') || '. Задание № ' || (t->>'taskNumber') || '. ')
      then btrim(substr(t->>'title', length((t->>'exam') || '. Задание № ' || (t->>'taskNumber') || '. ') + 1))
    when starts_with(t->>'title', (t->>'exam') || '. Задания № ')
      or starts_with(t->>'title', (t->>'exam') || '. Пробник')
      then substr(t->>'title', length(t->>'exam') + 3)
    else ''
  end
$$;
revoke all on function private.test_import_topic(jsonb) from public, anon, authenticated;

create or replace function public.test_import(
  p_import_key text,
  p_action text,
  p_test jsonb default null,
  p_previous_revision text default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  teacher uuid;
  incoming jsonb;
  existing private.tests;
  version_number integer;
  existing_status text;
  revision text;
  topic text;
  exercise jsonb;
  answer jsonb;
begin
  if p_import_key ~ '^[0-9a-f]{64}$' then
    select owner_id into teacher from private.test_import_access
    where key_hash = sha256(convert_to(p_import_key, 'UTF8'));
  end if;
  if teacher is null then
    raise exception 'Доступ к импорту закрыт.' using errcode = '42501';
  end if;
  if p_action = 'check' then
    return '{"ready":true}'::jsonb;
  end if;
  if p_action = 'versions' then
    if coalesce(p_test->>'id', '') !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$' then
      raise exception 'Укажите ID теста.';
    end if;
    return coalesce((
      select jsonb_agg(jsonb_build_object(
        'versionId', t.version_id, 'version', t.data->'version', 'status', t.data->>'status',
        'revision', encode(sha256(convert_to(t.data::text, 'UTF8')), 'hex')
      ) order by (t.data->>'version')::integer desc)
      from private.tests t where t.owner_id = teacher and t.data->>'id' = p_test->>'id'
    ), '[]'::jsonb);
  end if;
  if p_action is null or p_action not in ('draft', 'publish') then
    raise exception 'Неизвестное действие импорта.';
  end if;
  if jsonb_typeof(p_test) is distinct from 'object' or octet_length(p_test::text) > 1048576
    or coalesce(p_test->>'id', '') !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$'
    or coalesce(p_test->>'versionId', '') !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$'
    or jsonb_typeof(p_test->'version') is distinct from 'number'
    or coalesce(p_test->>'version', '') !~ '^[1-9][0-9]{0,8}$'
    or jsonb_typeof(p_test->'taskNumber') is distinct from 'number'
    or coalesce(p_test->>'taskNumber', '') !~ '^[1-9][0-9]{0,8}$'
    or coalesce(p_test->>'exam', '') not in ('ЕГЭ', 'ОГЭ')
    or jsonb_typeof(p_test->'exercises') is distinct from 'array'
    or exists (
      select 1 from unnest(array['id','versionId','title','subtitle','year','description','source']) as field(name)
      where jsonb_typeof(p_test->field.name) is distinct from 'string' or btrim(p_test->>field.name) = ''
    )
  then
    raise exception 'Некорректные данные теста.';
  end if;
  if jsonb_array_length(p_test->'exercises') not between 1 and 100 then
    raise exception 'Нужно от 1 до 100 упражнений.';
  end if;

  -- The server owns the status, version link and exercise count.
  incoming := (p_test - array['shareToken','legacyTokens']) || jsonb_build_object(
    'status', 'draft', 'demo', false, 'exerciseCount', jsonb_array_length(p_test->'exercises')
  );
  version_number := (incoming->>'version')::integer;
  topic := private.test_import_topic(incoming);

  -- Serializes imports for this catalog, including two new IDs for the same topic.
  perform pg_advisory_xact_lock(hashtextextended('test-import:' || teacher::text, 0));
  select * into existing from private.tests where version_id = incoming->>'versionId' for update;
  if found and (
    existing.owner_id is distinct from teacher
    or existing.data->>'id' is distinct from incoming->>'id'
    or existing.data->'version' is distinct from incoming->'version'
  ) then
    raise exception 'Идентификатор версии уже занят.';
  end if;
  existing_status := existing.data->>'status';

  if existing_status = 'published' then
    if p_action <> 'publish' or jsonb_set(existing.data, '{status}', '"draft"') is distinct from incoming then
      raise exception 'Опубликованная версия неизменяема. Создайте новую версию.';
    end if;
  else
    if existing.version_id is not null and existing_status is distinct from 'draft' then
      raise exception 'Изменять можно только черновик.';
    end if;
    if exists (
      select 1 from private.tests t
      where (t.owner_id = teacher or t.owner_id is null)
        and t.version_id <> incoming->>'versionId'
        and (
          (t.data->>'id' = incoming->>'id'
            and ((t.data->>'version')::integer >= version_number or t.owner_id is null))
          or (t.owner_id = teacher and t.data->>'id' <> incoming->>'id'
            and t.data->>'exam' = incoming->>'exam' and t.data->>'year' = incoming->>'year'
            and t.data->'taskNumber' = incoming->'taskNumber' and private.test_import_topic(t.data) = topic)
        )
    ) then
      raise exception 'Есть более новая версия или тест с другим ID для той же темы.';
    end if;

    if p_action = 'draft' then
      if existing.version_id is null then
        if p_previous_revision is not null then
          raise exception 'Черновик для замены не найден.';
        end if;
        insert into private.tests(version_id, owner_id, data)
        values (incoming->>'versionId', teacher, incoming) returning * into existing;
      elsif existing.data is distinct from incoming then
        revision := encode(sha256(convert_to(existing.data::text, 'UTF8')), 'hex');
        if p_previous_revision is distinct from revision then
          raise exception 'Черновик отличается. Для замены укажите его актуальную ревизию.';
        end if;
        update private.tests set data = incoming where version_id = existing.version_id
        returning * into existing;
      end if;
    else
      if existing.version_id is null or existing.data is distinct from incoming then
        raise exception 'Содержание отличается от загруженного черновика или черновик отсутствует.';
      end if;
      if exists (
        select 1 from jsonb_array_elements(incoming->'exercises') parent(value)
        where parent.value->>'type' = 'group'
          and case when jsonb_typeof(parent.value->'items') = 'array'
            then jsonb_array_length(parent.value->'items') not between 1 and 20 else true end
      ) then
        raise exception 'В группе должно быть от 1 до 20 заданий.';
      end if;
      for exercise in
        select item.exercise from jsonb_array_elements(incoming->'exercises') parent(value)
        cross join lateral private.answer_items(parent.value, null) item
      loop
        if coalesce(exercise->>'type', '') not in ('single','multiple','text')
          or jsonb_typeof(exercise->'key') is distinct from 'array' then
          raise exception 'Для публикации у каждого задания должен быть ключ.';
        end if;
        if jsonb_array_length(exercise->'key') = 0
          or (exercise->>'type' = 'single' and jsonb_array_length(exercise->'key') <> 1)
          or exists (select 1 from jsonb_array_elements(exercise->'key') k(value)
                     where jsonb_typeof(k.value) is distinct from 'string') then
          raise exception 'Для публикации у каждого задания должен быть ключ.';
        end if;
        for answer in
          select exercise->'key' where exercise->>'type' = 'multiple'
          union all
          select value from jsonb_array_elements(exercise->'key') where exercise->>'type' <> 'multiple'
        loop
          if not private.answer_filled(exercise, answer)
            or private.score_answer(exercise, answer) <> private.maximum_points(exercise) then
            raise exception 'Ключ не соответствует правилам оценивания.';
          end if;
        end loop;
      end loop;
      update private.tests set data = jsonb_set(data, '{status}', '"published"')
      where version_id = existing.version_id returning * into existing;
    end if;
  end if;

  return jsonb_build_object('id', existing.data->>'id', 'versionId', existing.version_id,
    'version', version_number, 'status', existing.data->>'status',
    'revision', encode(sha256(convert_to(existing.data::text, 'UTF8')), 'hex'))
    || case when p_action = 'publish' then jsonb_build_object('shareToken', existing.share_token)
       else '{}'::jsonb end;
end
$$;
revoke all on function public.test_import(text,text,jsonb,text) from public, anon, authenticated;
grant execute on function public.test_import(text,text,jsonb,text) to anon;

commit;
