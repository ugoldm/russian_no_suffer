import { PGlite } from "@electric-sql/pglite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import studentGroups from "../shared/student-groups.json" with { type: "json" };
import { filledAnswers } from "../tests/fixtures/filled-answers.mjs";
import { groupedFixture } from "../tests/fixtures/grouped-test.mjs";
const db = new PGlite();
try {
  await db.exec(
    `create role anon; create role authenticated; grant usage on schema public to authenticated; create schema auth; create table auth.users(id uuid primary key,email text); create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$; create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;`,
  );
  await db.exec(readFileSync("supabase/migrations/001_initial.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/002_demo_test.sql", "utf8"));
  const teacher = "11111111-1111-4111-8111-111111111111",
    student = "22222222-2222-4222-8222-222222222222",
    other = "33333333-3333-4333-8333-333333333333";
  await db.exec(
    `insert into auth.users values ('${teacher}','teacher@example.test'),('${student}',null),('${other}',null);insert into private.teachers values('${teacher}');`,
  );
  async function as(uid, anonymous = true) {
    await db.query(
      `select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)`,
      [uid, JSON.stringify({ is_anonymous: anonymous })],
    );
    await db.exec("set role authenticated");
  }
  async function call(name, args = {}) {
    return (
      await db.query(`select public.${name}($1::jsonb) result`, [
        JSON.stringify(args),
      ])
    ).rows[0].result;
  }
  await as(student);
  await assert.rejects(() => call("teacher_overview"), /преподавателя/);
  await assert.rejects(
    () => db.query("select * from private.tests"),
    /permission denied/,
  );
  await db.exec("reset role");
  await as(teacher, false);
  const overview = await call("teacher_overview");
  assert.equal(overview.tests.length, 1);
  assert.ok(!JSON.stringify(overview.tests).includes("explanation"));
  // Seed a saved result via the old API, then migrate in place.
  const g = await call("teacher_group", { name: "Проверочная группа" });
  const a = await call("teacher_issue", {
    testId: "ege-4-demo",
    groupId: g.id,
  });
  assert.equal(a.groupName, "Проверочная группа");
  await db.exec("reset role");
  await as(student);
  const visible = await call("get_assignment", { token: a.token });
  assert.equal(visible.test.exercises[0].key, undefined);
  const p = await call("start_attempt", {
    groupDay: "monday",
    groupTime: "17:30",
    token: a.token,
    name: "SQL Ученик",
  });
  await assert.rejects(
    () =>
      call("submit_attempt", { attemptId: p.id, answers: { foreign: ["1"] } }),
    /другого теста/,
  );
  await assert.rejects(
    () =>
      call("submit_attempt", {
        attemptId: p.id,
        answers: { "stress-1": ["1", "1"] },
      }),
    /Повторяющиеся/,
  );
  const answers = {
    "stress-1": ["5", "4", "2", "1"],
    "stress-2": ["1", "2", "4", "5"],
    "stress-3": ["1", "2", "3", "4"],
    "stress-4": ["2", "3", "4"],
  };
  const result = await call("submit_attempt", {
    attemptId: p.id,
    answers,
    percentage: 100,
  });
  assert.equal(result.correct, 4);
  assert.equal(result.percentage, 67);
  assert.equal(result.exercises[0].correct, true);
  const retry = await call("submit_attempt", { attemptId: p.id, answers: {} });
  assert.deepEqual(retry, result);
  await db.exec("reset role");
  await as(other);
  await assert.rejects(
    () => call("get_attempt", { attemptId: p.id }),
    /недоступна/,
  );
  await assert.rejects(
    () => call("submit_attempt", { attemptId: p.id, answers: {} }),
    /недоступна/,
  );
  await assert.rejects(() => call("teacher_overview"), /преподавателя/);
  await db.exec("reset role");
  await as(teacher, false);
  assert.equal(
    (await call("teacher_result", { attemptId: p.id })).name,
    "SQL Ученик",
  );
  assert.equal((await call("teacher_overview")).results.length, 1);
  await db.exec("reset role");
  await db.exec(
    readFileSync("supabase/migrations/003_direct_test_links.sql", "utf8"),
  );
  await db.exec(
    readFileSync("supabase/migrations/004_attempt_duration.sql", "utf8"),
  );
  await db.exec(
    readFileSync("supabase/migrations/005_hide_results.sql", "utf8"),
  );
  await db.exec(
    readFileSync("supabase/migrations/006_unread_results.sql", "utf8"),
  );
  await db.exec(
    readFileSync("supabase/migrations/007_student_group.sql", "utf8"),
  );
  await as(teacher, false);
  const upgraded = await call("teacher_overview");
  assert.deepEqual(Object.keys(upgraded).sort(), ["results", "tests"]);
  assert.equal(upgraded.results[0].id, p.id);
  assert.equal(upgraded.results[0].teacherUnread, false);
  assert.equal(upgraded.results[0].testId, "ege-4-demo");
  assert.equal(upgraded.results[0].assignmentId, undefined);
  assert.equal(upgraded.results[0].groupName, undefined);
  assert.equal(upgraded.results[0].group, null);
  assert.equal(
    upgraded.results[0].durationSeconds,
    Math.max(
      0,
      Math.floor(
        (Date.parse(result.submittedAt) - Date.parse(result.startedAt)) / 1000,
      ),
    ),
  );
  assert.deepEqual(
    (await call("teacher_result", { attemptId: p.id })).exercises,
    result.exercises,
  );
  const direct = upgraded.tests[0];
  assert.equal(
    (
      await call("teacher_preview", {
        testId: direct.id,
        versionId: direct.versionId,
      })
    ).versionId,
    direct.versionId,
  );
  await assert.rejects(
    () => call("teacher_preview", { testId: direct.id, versionId: "missing" }),
    /не найден/,
  );
  assert.equal(
    (await call("teacher_overview")).tests[0].shareToken,
    direct.shareToken,
  );
  await assert.rejects(
    () => call("teacher_issue", { testId: direct.id }),
    /does not exist/,
  );
  await db.exec("reset role");
  await as(student);
  assert.equal(
    (await call("get_test", { token: a.token })).versionId,
    direct.versionId,
  );
  const directTest = await call("get_test", { token: direct.shareToken });
  assert.equal(directTest.exercises[0].key, undefined);
  assert.ok(!JSON.stringify(directTest).includes("explanation"));
  const next = await call("start_attempt", {
    groupDay: "monday",
    groupTime: "17:30",
    token: direct.shareToken,
    name: "SQL Ученик",
    startedAt: "2000-01-01T00:00:00Z",
  });
  // Simulate elapsed time without waiting; only the privileged test setup can alter it.
  await db.exec("reset role");
  await db.query(
    "update private.attempts set started_at=now()-interval '125 seconds' where id=$1",
    [next.id],
  );
  await as(student);
  await call("get_test", { token: direct.shareToken });
  await call("get_attempt", { attemptId: next.id });
  const timed = await call("submit_attempt", {
    attemptId: next.id,
    answers: {},
    durationSeconds: 1,
    submittedAt: "2000-01-01T00:00:00Z",
    teacherSeen: true,
  });
  assert.equal(timed.attemptNumber, 2);
  assert.equal(next.group, "ПН 17:30");
  assert.equal(timed.group, "ПН 17:30");
  assert.ok(timed.durationSeconds >= 125 && timed.durationSeconds < 130);
  assert.deepEqual(
    await call("submit_attempt", { attemptId: next.id, answers: {} }),
    timed,
  );
  await db.exec("reset role");
  await as(teacher, false);
  assert.equal(
    (await call("teacher_overview")).results.find((r) => r.id === next.id)
      .teacherUnread,
    true,
  );
  assert.equal(
    (await call("teacher_overview")).results.find((r) => r.id === next.id)
      .group,
    "ПН 17:30",
  );
  for (const attemptIds of [
    undefined,
    null,
    "all",
    [null],
    Array(501).fill(next.id),
  ]) {
    await assert.rejects(
      () => call("teacher_mark_results_seen", { attemptIds }),
      /список/,
    );
  }
  await assert.rejects(
    () =>
      call("teacher_mark_results_seen", {
        attemptIds: [next.id, "99999999-9999-4999-8999-999999999999"],
      }),
    /недоступен/,
  );
  assert.equal(
    (await call("teacher_overview")).results.find((r) => r.id === next.id)
      .teacherUnread,
    true,
  );
  assert.deepEqual(
    await call("teacher_mark_results_seen", { attemptIds: [p.id] }),
    { seenIds: [p.id] },
  );
  assert.equal(
    (await call("teacher_overview")).results.find((r) => r.id === next.id)
      .teacherUnread,
    true,
  );
  assert.deepEqual(
    await call("teacher_mark_results_seen", { attemptIds: [next.id, next.id] }),
    { seenIds: [next.id] },
  );
  assert.deepEqual(
    await call("teacher_mark_results_seen", { attemptIds: [next.id] }),
    { seenIds: [next.id] },
  );
  assert.deepEqual(
    await call("teacher_mark_results_seen", { attemptIds: [] }),
    { seenIds: [] },
  );
  assert.equal(
    (await call("teacher_overview")).results.find((r) => r.id === next.id)
      .teacherUnread,
    false,
  );
  assert.equal(
    (await call("teacher_result", { attemptId: next.id })).durationSeconds,
    timed.durationSeconds,
  );
  assert.equal(
    (await call("teacher_overview")).results.find((p) => p.id === next.id)
      .durationSeconds,
    timed.durationSeconds,
  );
  assert.equal(
    (await call("teacher_overview")).results.find((r) => r.id === next.id)
      .teacherHidden,
    false,
  );
  for (const hidden of [null, "true", 1]) {
    await assert.rejects(
      () => call("teacher_set_result_hidden", { attemptId: next.id, hidden }),
      /нужно ли скрыть/,
    );
  }
  for (const hidden of [true, true, false, false, true]) {
    assert.deepEqual(
      await call("teacher_set_result_hidden", { attemptId: next.id, hidden }),
      { id: next.id, teacherHidden: hidden },
    );
    assert.equal(
      (await call("teacher_overview")).results.find((r) => r.id === next.id)
        .teacherHidden,
      hidden,
    );
    assert.deepEqual(
      await call("teacher_result", { attemptId: next.id }),
      timed,
    );
  }
  await assert.rejects(
    () =>
      call("teacher_set_result_hidden", {
        attemptId: "99999999-9999-4999-8999-999999999999",
        hidden: true,
      }),
    /недоступен/,
  );
  await db.exec("reset role");
  await as(student);
  await assert.rejects(
    () =>
      call("teacher_set_result_hidden", { attemptId: next.id, hidden: false }),
    /преподавателя/,
  );
  await assert.rejects(
    () => call("teacher_mark_results_seen", { attemptIds: [next.id] }),
    /преподавателя/,
  );
  assert.deepEqual(await call("get_attempt", { attemptId: next.id }), timed);
  assert.deepEqual(
    await call("submit_attempt", {
      attemptId: next.id,
      answers: {},
      teacherHidden: false,
    }),
    timed,
  );
  const started = await call("start_attempt", {
    groupDay: "monday",
    groupTime: "17:30",
    token: direct.shareToken,
    name: "SQL Ученик",
  });
  await db.exec("reset role");
  await as(teacher, false);
  await assert.rejects(
    () =>
      call("teacher_set_result_hidden", {
        attemptId: started.id,
        hidden: true,
      }),
    /недоступен/,
  );
  await assert.rejects(
    () => call("teacher_mark_results_seen", { attemptIds: [started.id] }),
    /недоступен/,
  );
  assert.equal(
    (await call("teacher_overview")).results.find((r) => r.id === next.id)
      .teacherUnread,
    false,
  );
  await db.exec("reset role");
  // A second allowlisted teacher still cannot change another teacher's work.
  await db.exec(`insert into private.teachers values('${other}')`);
  await as(other, false);
  await assert.rejects(
    () =>
      call("teacher_set_result_hidden", { attemptId: next.id, hidden: false }),
    /недоступен/,
  );
  await assert.rejects(
    () => call("teacher_mark_results_seen", { attemptIds: [next.id] }),
    /недоступен/,
  );
  assert.equal((await call("teacher_overview")).results.length, 0);
  await db.exec("reset role");
  await db.exec(`delete from private.teachers where user_id='${other}'`);
  await as(teacher, false);
  assert.deepEqual(
    await call("teacher_set_result_hidden", {
      attemptId: next.id,
      hidden: false,
    }),
    { id: next.id, teacherHidden: false },
  );
  await db.exec("reset role");
  await as(student);
  await assert.rejects(
    () => call("get_test", { token: "invalid" }),
    /не найден/,
  );
  await db.exec("reset role");
  await db.exec(
    `update private.tests set data=jsonb_set(data,'{status}','"archived"') where version_id='ege-4-demo-v1'`,
  );
  await as(student);
  await assert.rejects(
    () =>
      call("start_attempt", {
        groupDay: "monday",
        groupTime: "17:30",
        token: direct.shareToken,
        name: "Ученик",
      }),
    /новых попыток/,
  );
  assert.equal(
    (await call("submit_attempt", { attemptId: started.id, answers: {} }))
      .percentage,
    0,
  );
  await db.exec("reset role");
  await db.exec(
    `update private.tests set data=jsonb_set(data,'{status}','"published"') where version_id='ege-4-demo-v1'`,
  );
  await db.exec("reset role");
  await as(other, false);
  await assert.rejects(() => call("teacher_overview"), /преподавателя/);
  await assert.rejects(
    () => call("get_attempt", { attemptId: p.id }),
    /недоступна/,
  );
  await assert.rejects(
    () => call("submit_attempt", { attemptId: p.id, answers: {} }),
    /недоступна/,
  );
  await assert.rejects(
    () => db.query("select * from private.tests"),
    /permission denied/,
  );
  await db.exec("reset role");
  const textExercise = {
    type: "text",
    key: ["ёлка"],
    normalization: { trim: true, ignoreCase: true },
  };
  const textCheck = async (value) =>
    (
      await db.query("select private.grade($1::jsonb,$2::jsonb) correct", [
        JSON.stringify(textExercise),
        JSON.stringify(value),
      ])
    ).rows[0].correct;
  assert.equal(await textCheck(" ЁЛКА "), true);
  assert.equal(await textCheck("елка"), false);
  assert.equal(await textCheck("ё лка"), false);
  await assert.rejects(
    () =>
      db.exec(
        `update private.tests set data=jsonb_set(data,'{title}','"Changed"') where version_id='ege-4-demo-v1'`,
      ),
    /неизменяема/,
  );
  assert.equal(
    (
      await db.query(
        "select to_regclass('private.groups') g,to_regclass('private.assignments') a",
      )
    ).rows[0].g,
    null,
  );
  assert.equal(
    (await db.query("select to_regclass('private.assignments') a")).rows[0].a,
    null,
  );
  await db.exec("set role anon");
  await assert.rejects(
    () => call("teacher_mark_results_seen", { attemptIds: [next.id] }),
    /permission denied/,
  );
  await assert.rejects(
    () =>
      call("teacher_set_result_hidden", { attemptId: next.id, hidden: true }),
    /permission denied/,
  );
  await assert.rejects(() => call("teacher_overview"), /permission denied/);
  await assert.rejects(
    () => call("get_test", { token: direct.shareToken }),
    /permission denied/,
  );
  await db.exec("reset role");
  await as(student);
  await assert.rejects(
    () => db.query("select student_group from private.attempts"),
    /permission denied/,
  );
  for (const args of [
    {},
    { group: "ПН 17:30" },
    { groupDay: "monday" },
    { groupTime: "17:30" },
    { groupDay: "saturday", groupTime: "17:30" },
    { groupDay: "monday", groupTime: "11:00" },
    { groupDay: "sunday", groupTime: "11:30 " },
    { groupDay: ["monday"], groupTime: "17:30" },
    { groupDay: "monday", groupTime: ["17:30"] },
  ]) {
    await assert.rejects(
      () =>
        call("start_attempt", {
          token: direct.shareToken,
          name: "Проверка группы",
          ...args,
        }),
      /Выберите день и время/,
    );
  }
  for (const day of Object.values(studentGroups).flat()) {
    for (const time of day.times) {
      const group = `${day.short} ${time}`;
      const work = await call("start_attempt", {
        token: direct.shareToken,
        name: "SQL Проверка группы",
        groupDay: day.day,
        groupTime: time,
        group: "Подмена",
      });
      assert.equal(work.group, group);
      assert.equal(
        (await call("get_attempt", { attemptId: work.id })).group,
        group,
      );
      const saved = await call("submit_attempt", {
        attemptId: work.id,
        answers: {},
        group: "Подмена",
        groupDay: "sunday",
        groupTime: "11:30",
      });
      assert.equal(saved.group, group);
      assert.deepEqual(
        await call("submit_attempt", {
          attemptId: work.id,
          answers: {},
          group: "Подмена",
        }),
        saved,
      );
      await db.exec("reset role");
      await as(teacher, false);
      assert.equal(
        (await call("teacher_result", { attemptId: work.id })).group,
        group,
      );
      assert.equal(
        (await call("teacher_overview")).results.find((r) => r.id === work.id)
          .group,
        group,
      );
      await db.exec("reset role");
      await as(student);
    }
  }
  // Create historical groups through the previous API, then migrate without rewriting them.
  const oldSavedWork = await call("start_attempt", {
    token: direct.shareToken,
    name: "Прежняя группа",
    groupDay: "friday",
    groupTime: "18:30",
  });
  const oldSavedResult = await call("submit_attempt", {
    attemptId: oldSavedWork.id,
    answers: {},
  });
  const oldGroupDraft = await call("start_attempt", {
    token: direct.shareToken,
    name: "Прежний черновик",
    groupDay: "monday",
    groupTime: "18:30",
  });
  await db.exec("reset role");
  await db.exec(
    readFileSync("supabase/migrations/008_exam_group_schedule.sql", "utf8"),
  );
  await db.query(
    `insert into private.tests(version_id,owner_id,data,share_token)
    select 'oge-schedule-synthetic-v1',$1,
      data || jsonb_build_object('id','oge-schedule-synthetic','versionId','oge-schedule-synthetic-v1','exam','ОГЭ','demo',true),
      'oge-schedule-synthetic-token' from private.tests where version_id=$2`,
    [teacher, direct.versionId],
  );
  await as(student);
  assert.deepEqual(
    await call("get_attempt", { attemptId: oldSavedWork.id }),
    oldSavedResult,
  );
  assert.equal(
    (await call("get_attempt", { attemptId: oldGroupDraft.id })).group,
    "ПН 18:30",
  );
  assert.equal(
    (await call("submit_attempt", { attemptId: oldGroupDraft.id, answers: {} }))
      .group,
    "ПН 18:30",
  );
  await assert.rejects(
    () => db.query("select private.student_group('ЕГЭ','monday','17:30')"),
    /permission denied/,
  );
  await db.exec("reset role");
  await as(other);
  const fridayWork = await call("start_attempt", {
    token: direct.shareToken,
    name: "Прежняя пятничная группа",
    groupDay: "friday",
    groupTime: "17:30",
  });
  const fridayResult = await call("submit_attempt", {
    attemptId: fridayWork.id,
    answers: {},
  });
  const fridayDraft = await call("start_attempt", {
    token: direct.shareToken,
    name: "Прежний пятничный черновик",
    groupDay: "friday",
    groupTime: "17:30",
  });
  await db.exec("reset role");
  await db.exec(
    readFileSync("supabase/migrations/009_remove_friday_group.sql", "utf8"),
  );
  await as(other);
  assert.deepEqual(
    await call("get_attempt", { attemptId: fridayWork.id }),
    fridayResult,
  );
  assert.equal(
    (await call("get_attempt", { attemptId: fridayDraft.id })).group,
    "ПТ 17:30",
  );
  assert.equal(
    (await call("submit_attempt", { attemptId: fridayDraft.id, answers: {} }))
      .group,
    "ПТ 17:30",
  );
  for (const [exam, days] of Object.entries(studentGroups)) {
    const token =
      exam === "ЕГЭ" ? direct.shareToken : "oge-schedule-synthetic-token";
    const otherExam = exam === "ЕГЭ" ? "ОГЭ" : "ЕГЭ";
    const invalid = studentGroups[otherExam].flatMap((day) =>
      day.times.map((time) => ({ groupDay: day.day, groupTime: time })),
    );
    invalid.push({ groupDay: "friday", groupTime: "18:30" });
    invalid.push({ groupDay: "friday", groupTime: "17:30" });
    for (const choice of invalid) {
      await assert.rejects(
        () =>
          call("start_attempt", {
            token,
            name: "Проверка границ экзамена",
            exam: otherExam,
            ...choice,
          }),
        /Выберите день и время/,
      );
    }
    for (const day of days) {
      for (const time of day.times) {
        const work = await call("start_attempt", {
          token,
          name: "Проверка расписания",
          groupDay: day.day,
          groupTime: time,
          exam: otherExam,
        });
        const group = `${day.short} ${time}`;
        assert.equal(work.group, group);
        assert.equal(
          (await call("get_attempt", { attemptId: work.id })).group,
          group,
        );
        const result = await call("submit_attempt", {
          attemptId: work.id,
          answers: {},
          group: "Подмена",
        });
        assert.equal(result.group, group);
        await db.exec("reset role");
        await as(teacher, false);
        assert.equal(
          (await call("teacher_result", { attemptId: work.id })).group,
          group,
        );
        assert.equal(
          (await call("teacher_overview")).results.find((r) => r.id === work.id)
            .group,
          group,
        );
        await db.exec("reset role");
        await as(other);
      }
    }
  }
  await db.exec("reset role");
  await db.exec(
    readFileSync("supabase/migrations/010_digit_set_answers.sql", "utf8"),
  );
  const digitExercise = {
    type: "text",
    key: ["123"],
    normalization: { trim: true, digitSet: true },
  };
  const digitCheck = async (exercise, value) =>
    (
      await db.query("select private.grade($1::jsonb,$2::jsonb) correct", [
        JSON.stringify(exercise),
        JSON.stringify(value),
      ])
    ).rows[0].correct;
  for (const value of ["123", "132", "213", "231", "312", "321", " 231 "])
    assert.equal(await digitCheck(digitExercise, value), true, value);
  for (const value of [
    "",
    " ",
    "12",
    "1234",
    "1123",
    "1223",
    "1,2,3",
    "1 2 3",
    "12a",
    "１２３",
    "1\n23",
    null,
  ])
    assert.equal(await digitCheck(digitExercise, value), false, String(value));
  assert.equal(
    await digitCheck(
      { ...digitExercise, normalization: { trim: true } },
      "321",
    ),
    false,
  );
  assert.equal(await digitCheck({ ...digitExercise, key: ["7"] }, "7"), true);
  assert.equal(await digitCheck({ ...digitExercise, key: ["7"] }, "77"), false);
  await db.exec(
    readFileSync("supabase/migrations/011_grouped_tasks.sql", "utf8"),
  );
  const grouped = groupedFixture();
  await db.query(
    "insert into private.tests(version_id,owner_id,data,share_token) values($1,$2,$3::jsonb,$4)",
    [grouped.versionId, teacher, JSON.stringify(grouped), grouped.shareToken],
  );
  await as(student);
  const publicGroup = await call("get_test", { token: grouped.shareToken });
  assert.equal(publicGroup.exercises.length, 5);
  for (const field of ['"key"', '"normalization"', '"correctAnswer"'])
    assert.ok(!JSON.stringify(publicGroup).includes(field));
  for (const count of [0, 1, 2, 14, 15]) {
    let n = 0;
    const answers = Object.fromEntries(
      grouped.exercises.map((e) => [
        e.id,
        Object.fromEntries(
          e.items.map((item) => [
            item.id,
            n++ < count
              ? item.type === "multiple"
                ? ["b"]
                : item.id === "10"
                  ? " 321 "
                  : " ЁЛКА "
              : item.type === "multiple"
                ? []
                : "",
          ]),
        ),
      ]),
    );
    const p = await call("start_attempt", {
      token: grouped.shareToken,
      name: "SQL группы",
      groupDay: "monday",
      groupTime: "18:30",
    });
    const r = await call("submit_attempt", {
      attemptId: p.id,
      answers,
      correct: 99,
      total: 1,
    });
    assert.equal(r.total, 15);
    assert.equal(r.correct, count);
    assert.equal(r.percentage, Math.round((count / 15) * 100));
    assert.equal(
      r.exercises.flatMap((e) => e.items).filter((e) => e.correct).length,
      count,
    );
    assert.equal(r.exercises[0].items[0].rawAnswer, count ? " 321 " : "");
    assert.deepEqual(
      await call("submit_attempt", { attemptId: p.id, answers: {} }),
      r,
    );
    await db.exec("reset role");
    await as(teacher, false);
    assert.deepEqual(await call("teacher_result", { attemptId: p.id }), r);
    await db.exec("reset role");
    await as(student);
  }
  const invalidGroup = await call("start_attempt", {
    token: grouped.shareToken,
    name: "SQL границы",
    groupDay: "monday",
    groupTime: "18:30",
  });
  for (const raw of [
    [],
    "123",
    { unknown: "123" },
    { 10: ["123"] },
    { 11: ["b", "b"] },
  ])
    await assert.rejects(
      () =>
        call("submit_attempt", {
          attemptId: invalidGroup.id,
          answers: { "text-0": raw },
        }),
      /Некоррект|Повторяющиеся/,
    );
  assert.equal(
    (await call("get_attempt", { attemptId: invalidGroup.id })).status,
    "started",
  );
  const partial = await call("submit_attempt", {
    attemptId: invalidGroup.id,
    answers: { "text-0": { 10: "123" } },
  });
  assert.equal(partial.correct, 1);
  assert.equal(partial.total, 15);
  await db.exec("reset role");
  await db.exec(
    readFileSync("supabase/migrations/012_required_answers.sql", "utf8"),
  );
  await as(student);
  // Replays and previously saved incomplete work keep their original result.
  assert.deepEqual(
    await call("submit_attempt", { attemptId: invalidGroup.id, answers: {} }),
    partial,
  );
  const ordinary = structuredClone(grouped);
  ordinary.versionId = "required-ordinary-v1";
  ordinary.id = "required-ordinary";
  ordinary.shareToken = "required-ordinary-token";
  ordinary.exercises = [
    { id: "word", type: "text", prompt: "Слово", key: ["да"] },
    {
      id: "single",
      type: "single",
      prompt: "Выбор",
      key: ["b"],
      options: [
        { id: "a", text: "Первый" },
        { id: "b", text: "Второй" },
      ],
    },
    structuredClone(grouped.exercises[0].items[1]),
  ];
  await db.exec("reset role");
  await db.query(
    "insert into private.tests(version_id,owner_id,data,share_token) values($1,$2,$3::jsonb,$4)",
    [
      ordinary.versionId,
      teacher,
      JSON.stringify(ordinary),
      ordinary.shareToken,
    ],
  );
  await as(student);
  for (const fixture of [ordinary, grouped]) {
    const work = await call("start_attempt", {
      token: fixture.shareToken,
      name: "Обязательные ответы",
      groupDay: "monday",
      groupTime: "18:30",
    });
    const complete = filledAnswers(fixture);
    const slots = fixture.exercises.flatMap((e, position) =>
      e.type === "group"
        ? e.items.map((item) => ({ e, item, position }))
        : [{ e, item: e, position }],
    );
    for (const { e, item, position } of slots) {
      for (const raw of item.type === "multiple"
        ? [null, []]
        : [null, "", " \n\t\u00a0\u2003\ufeff"]) {
        const answers = structuredClone(complete);
        if (e.type === "group") answers[e.id][item.id] = raw;
        else answers[e.id] = raw;
        await assert.rejects(
          () => call("submit_attempt", { attemptId: work.id, answers }),
          new RegExp("Нельзя сдать работу.*Упражнение " + (position + 1)),
        );
        const draft = await call("get_attempt", { attemptId: work.id });
        assert.equal(draft.status, "started");
        assert.equal(draft.answers, undefined);
        assert.ok(!JSON.stringify(draft).includes('"key"'));
      }
      const answers = structuredClone(complete);
      if (e.type === "group") delete answers[e.id][item.id];
      else delete answers[e.id];
      await assert.rejects(
        () => call("submit_attempt", { attemptId: work.id, answers }),
        /Нельзя сдать работу/,
      );
    }
    const r = await call("submit_attempt", {
      attemptId: work.id,
      answers: complete,
    });
    assert.equal(r.status, "submitted");
    assert.equal(r.correct, 0);
    assert.deepEqual(
      await call("submit_attempt", { attemptId: work.id, answers: {} }),
      r,
    );
  }
  // The migration retains completed legacy results and their stored scores.
  await db.exec("reset role");
  await as(teacher, false);
  assert.deepEqual(await call("teacher_result", { attemptId: next.id }), timed);
  await db.exec("reset role");

  // Archive only the synthetic EGE 4 test, across all versions. Keep both
  // historical results and a started draft usable after the catalog removal.
  await db.exec(`
    insert into private.tests(version_id,owner_id,data)
    select 'ege-4-demo-v2',owner_id,
      data || '{"versionId":"ege-4-demo-v2","version":2}'::jsonb
    from private.tests where version_id='ege-4-demo-v1';
  `);
  await as(student);
  const archiveDraft = await call("start_attempt", {
    token: direct.shareToken,
    name: "Архивный черновик",
    groupDay: "monday",
    groupTime: "17:30",
  });
  await db.exec("reset role");
  const snapshot = async () => ({
    tests: (await db.query("select * from private.tests order by version_id"))
      .rows,
    attempts: (await db.query("select * from private.attempts order by id"))
      .rows,
  });
  const beforeArchive = await snapshot();
  const archiveSql = readFileSync(
    "supabase/migrations/013_archive_ege_4_demo.sql",
    "utf8",
  );
  await db.exec(archiveSql);
  const afterArchive = await snapshot();
  assert.deepEqual(afterArchive.attempts, beforeArchive.attempts);
  assert.deepEqual(
    afterArchive.tests,
    beforeArchive.tests.map((test) =>
      test.data.id === "ege-4-demo"
        ? { ...test, data: { ...test.data, status: "archived" } }
        : test,
    ),
  );
  await db.exec(archiveSql);
  assert.deepEqual(await snapshot(), afterArchive);
  await as(teacher, false);
  const retiredOverview = await call("teacher_overview");
  assert.ok(!retiredOverview.tests.some((test) => test.id === "ege-4-demo"));
  assert.ok(retiredOverview.tests.some((test) => test.id === ordinary.id));
  assert.ok(retiredOverview.results.some((work) => work.id === next.id));
  assert.deepEqual(await call("teacher_result", { attemptId: next.id }), timed);
  await db.exec("reset role");
  const demoTokens = (
    await db.query(
      "select share_token from private.tests where data->>'id'='ege-4-demo'",
    )
  ).rows.map((test) => test.share_token);
  const demoContent = (
    await db.query(
      "select data from private.tests where version_id='ege-4-demo-v1'",
    )
  ).rows[0].data;
  await as(student);
  for (const token of [...demoTokens, a.token]) {
    assert.equal((await call("get_test", { token })).status, "archived");
    await assert.rejects(
      () =>
        call("start_attempt", {
          token,
          name: "Новая работа",
          groupDay: "monday",
          groupTime: "17:30",
        }),
      /новых попыток/,
    );
  }
  assert.deepEqual(await call("get_attempt", { attemptId: next.id }), timed);
  assert.equal(
    (await call("get_attempt", { attemptId: archiveDraft.id })).status,
    "started",
  );
  const completedArchive = await call("submit_attempt", {
    attemptId: archiveDraft.id,
    answers: Object.fromEntries(
      demoContent.exercises.map((e) => [e.id, e.key]),
    ),
  });
  assert.equal(completedArchive.percentage, 100);
  await db.exec("reset role");
  await as(teacher, false);
  assert.deepEqual(
    await call("teacher_result", { attemptId: archiveDraft.id }),
    completedArchive,
  );
  await db.exec("reset role");
  // New positional rule is opt-in; historical work retains its saved score.
  await db.exec(
    readFileSync("supabase/migrations/014_matching_answers.sql", "utf8"),
  );
  await db.exec(
    readFileSync("supabase/migrations/015_positional_scoring.sql", "utf8"),
  );
  const positional = {
    type: "text",
    key: ["12345"],
    scoring: { type: "positional" },
  };
  for (let mask = 0; mask < 32; mask++) {
    const raw = [..."12345"]
      .map((digit, i) => (mask & (1 << i) ? digit : "9"))
      .join("");
    const matches = mask.toString(2).replaceAll("0", "").length;
    const expected = matches === 5 ? 2 : matches >= 3 ? 1 : 0;
    const checked = (
      await db.query("select private.score_answer($1::jsonb,$2::jsonb) score", [
        JSON.stringify(positional),
        JSON.stringify(raw),
      ])
    ).rows[0].score;
    assert.equal(checked, expected);
  }
  for (const raw of ["1234", "123456", "1 345", "12,45", "１２３４５", null])
    assert.equal(
      (
        await db.query(
          "select private.score_answer($1::jsonb,$2::jsonb) score",
          [JSON.stringify(positional), JSON.stringify(raw)],
        )
      ).rows[0].score,
      0,
    );
  await as(teacher, false);
  assert.deepEqual(await call("teacher_result", { attemptId: next.id }), timed);
  await db.exec("reset role");
  const importSql = readFileSync(
    "supabase/migrations/016_test_import.sql",
    "utf8",
  );
  await db.exec(importSql);
  const importKey = "a".repeat(64);
  await db.query(
    "insert into private.test_import_access values ($1, decode($2, 'hex'))",
    [teacher, createHash("sha256").update(importKey).digest("hex")],
  );
  const importTest = async (
    action,
    test = null,
    revision = null,
    key = importKey,
  ) =>
    (
      await db.query("select public.test_import($1,$2,$3::jsonb,$4) result", [
        key,
        action,
        JSON.stringify(test),
        revision,
      ])
    ).rows[0].result;
  const firstVersion = {
    ...groupedFixture(),
    id: "agent-import-synthetic",
    versionId: "agent-import-synthetic-v1",
    title: "ОГЭ. Задания № 10–12. Синтетический импорт",
  };
  await as(student);
  await assert.rejects(() => importTest("check"), /permission denied/);
  await db.exec("reset role");
  await db.exec("set role anon");
  await assert.rejects(
    () => importTest("draft", firstVersion, null, "b".repeat(64)),
    /Доступ к импорту закрыт/,
  );
  await assert.rejects(
    () => db.query("select * from private.attempts"),
    /permission denied/,
  );
  await assert.rejects(
    () => db.query("select * from private.test_import_access"),
    /permission denied/,
  );
  assert.deepEqual(await importTest("check"), { ready: true });
  await assert.rejects(
    () => importTest("publish", firstVersion),
    /черновик отсутствует/,
  );
  const incomplete = structuredClone(firstVersion);
  delete incomplete.exercises[0].items[0].key;
  const draftReceipt = await importTest("draft", incomplete);
  assert.equal(draftReceipt.status, "draft");
  assert.equal(draftReceipt.shareToken, undefined);
  assert.deepEqual(await importTest("draft", incomplete), draftReceipt);
  await assert.rejects(
    () => importTest("publish", incomplete),
    /должен быть ключ/,
  );
  await assert.rejects(
    () => importTest("draft", firstVersion),
    /актуальную ревизию/,
  );
  const reviewed = await importTest(
    "draft",
    firstVersion,
    draftReceipt.revision,
  );
  assert.notEqual(reviewed.revision, draftReceipt.revision);
  await assert.rejects(
    () => importTest("draft", incomplete, draftReceipt.revision),
    /актуальную ревизию/,
  );
  await assert.rejects(() => importTest("publish", incomplete), /отличается/);
  const [draftVersion] = await importTest("versions", { id: firstVersion.id });
  assert.equal(draftVersion.revision, reviewed.revision);
  assert.equal(draftVersion.shareToken, undefined);
  await db.exec("reset role");
  const [storedDraft] = (
    await db.query("select * from private.tests where version_id = $1", [
      firstVersion.versionId,
    ])
  ).rows;
  assert.equal(storedDraft.data.shareToken, undefined);
  await as(student);
  await assert.rejects(
    () => call("get_test", { token: storedDraft.share_token }),
    /Тест не найден/,
  );
  await assert.rejects(
    () => call("start_attempt", { token: storedDraft.share_token }),
    /Тест не найден/,
  );
  await db.exec("reset role");
  await as(teacher, false);
  assert.ok(
    !(await call("teacher_overview")).tests.some(
      (t) => t.id === firstVersion.id,
    ),
  );
  assert.equal(
    (
      await call("teacher_preview", {
        testId: firstVersion.id,
        versionId: firstVersion.versionId,
      })
    ).status,
    "draft",
  );
  await db.exec("reset role");
  await db.exec("set role anon");
  const published = await importTest("publish", firstVersion);
  assert.equal(published.shareToken, storedDraft.share_token);
  assert.deepEqual(await importTest("publish", firstVersion), published);
  await assert.rejects(() => importTest("draft", incomplete), /неизменяема/);
  const duplicate = {
    ...firstVersion,
    id: "duplicate",
    versionId: "duplicate-v1",
  };
  await assert.rejects(() => importTest("draft", duplicate), /той же темы/);
  await db.exec("reset role");
  await as(student);
  const publicV1 = await call("get_test", { token: published.shareToken });
  assert.equal(publicV1.exercises[0].items[0].key, undefined);
  const start = () =>
    call("start_attempt", {
      token: published.shareToken,
      name: "Проверка старой ссылки",
      groupDay: "monday",
      groupTime: "18:30",
    });
  const savedWork = await start();
  const inProgressWork = await start();
  const oldAnswers = filledAnswers(firstVersion);
  const oldResult = await call("submit_attempt", {
    attemptId: savedWork.id,
    answers: oldAnswers,
  });
  await db.exec("reset role");
  await db.exec("set role anon");
  const secondVersion = structuredClone(firstVersion);
  secondVersion.version = 2;
  secondVersion.versionId = "agent-import-synthetic-v2";
  secondVersion.exercises[0].items[0].key = ["456"];
  await importTest("draft", secondVersion);
  await db.exec("reset role");
  await as(teacher, false);
  const catalogEntry = async () =>
    (await call("teacher_overview")).tests.find(
      (t) => t.id === firstVersion.id,
    );
  assert.equal((await catalogEntry()).versionId, firstVersion.versionId);
  await db.exec("reset role");
  await db.exec("set role anon");
  const nextVersion = await importTest("publish", secondVersion);
  assert.notEqual(nextVersion.shareToken, published.shareToken);
  await db.exec("reset role");
  await as(teacher, false);
  assert.equal((await catalogEntry()).versionId, secondVersion.versionId);
  assert.deepEqual(
    await call("teacher_result", { attemptId: savedWork.id }),
    oldResult,
  );
  await db.exec("reset role");
  await as(student);
  assert.deepEqual(
    await call("get_test", { token: published.shareToken }),
    publicV1,
  );
  assert.equal(
    (await call("get_test", { token: nextVersion.shareToken })).versionId,
    secondVersion.versionId,
  );
  assert.equal((await start()).versionId, firstVersion.versionId);
  const oldWorkFinished = await call("submit_attempt", {
    attemptId: inProgressWork.id,
    answers: oldAnswers,
  });
  assert.equal(oldWorkFinished.versionId, firstVersion.versionId);
  assert.deepEqual(oldWorkFinished.exercises, oldResult.exercises);
  await db.exec("reset role");
  await db.exec(importSql);
  await db.exec("set role anon");
  assert.deepEqual(await importTest("check"), { ready: true });
  await db.exec("reset role");
  const timingSql = readFileSync("supabase/migrations/017_active_attempt_time.sql", "utf8");
  await db.exec(timingSql);
  await db.exec(timingSql);
  // Content import bundles may reapply the positional scoring functions.
  await db.exec(readFileSync("supabase/migrations/015_positional_scoring.sql", "utf8"));
  await db.exec("set role anon");
  await assert.rejects(() => call("submit_timed_attempt"), /permission denied/);
  await db.exec("reset role");
  await as(student);
  const legacy = await call("get_attempt", { attemptId: savedWork.id });
  assert.deepEqual(legacy, { ...oldResult, taskCount: 15 });
  const timedDraft = await start();
  const timedArgs = { attemptId: timedDraft.id, answers: oldAnswers, activeSeconds: 20 };
  await db.exec("reset role");
  await db.query("update private.attempts set started_at=now()-interval '120 seconds' where id=$1", [timedDraft.id]);
  await as(other);
  await assert.rejects(() => call("submit_timed_attempt", timedArgs), /Попытка недоступна/);
  await db.exec("reset role");
  await as(student);
  for (const activeSeconds of [null, "20", -1, 0.5]) {
    await assert.rejects(() => call("submit_timed_attempt", { ...timedArgs, activeSeconds }), /Некорректное время/);
  }
  await assert.rejects(() => call("submit_timed_attempt", { ...timedArgs, answers: {} }), /Без ответа/);
  assert.equal((await call("get_attempt", { attemptId: timedDraft.id })).status, "started");
  const focused = await call("submit_timed_attempt", timedArgs);
  assert.equal(focused.durationSeconds, 20);
  assert.equal(focused.taskCount, 15);
  assert.deepEqual(focused.exercises, legacy.exercises);
  assert.deepEqual(await call("submit_timed_attempt", { ...timedArgs, activeSeconds: 90 }), focused);
  assert.deepEqual(await call("get_attempt", { attemptId: timedDraft.id }), focused);
  for (const activeSeconds of [0, 9007199254740991]) {
    const draft = await start();
    const completed = await call("submit_timed_attempt", { ...timedArgs, attemptId: draft.id, activeSeconds });
    const elapsed = Math.floor((Date.parse(completed.submittedAt) - Date.parse(completed.startedAt)) / 1000);
    assert.ok(completed.durationSeconds >= 0 && completed.durationSeconds <= elapsed);
    if (activeSeconds === 0) assert.equal(completed.durationSeconds, 0);
  }
  await db.exec("reset role");
  await as(teacher, false);
  assert.deepEqual(await call("teacher_result", { attemptId: timedDraft.id }), focused);
  const timingOverview = (await call("teacher_overview")).results;
  assert.equal(timingOverview.find((r) => r.id === timedDraft.id).durationSeconds, 20);
  assert.equal(timingOverview.find((r) => r.id === savedWork.id).durationSeconds, oldResult.durationSeconds);
  console.log(
    "Supabase migrations verified, including active attempt timing, draft import, publication, and access to old work.",
  );
} finally {
  await db.close();
}
