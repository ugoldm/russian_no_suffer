import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { validateTest } from "./import-sql.mjs";

const local = new URL("../.local/", import.meta.url);
const configFile = new URL("supabase-import.env", local);
const setupFile = new URL("supabase-import-setup.sql", local);
const publicSite = "https://ugoldm.github.io/russian_no_suffer/";
const digestPattern = /^[a-f0-9]{64}$/;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/;

function isPublicKey(key) {
  if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(key ?? "")) return true;
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(key ?? "")) return false;
  try {
    return (
      JSON.parse(Buffer.from(key.split(".")[1], "base64url")).role === "anon"
    );
  } catch {
    return false;
  }
}

function checkProject(url, apiKey) {
  if (
    !/^https:\/\/[a-z0-9]{20}\.supabase\.co$/.test(url ?? "") ||
    !isPublicKey(apiKey)
  )
    throw new Error(
      "Укажите URL проекта Supabase и его публичный ключ Publishable или anon.",
    );
}

function readConfig() {
  if (!existsSync(configFile))
    throw new Error("Доступ к импорту ещё не настроен. См. DEPLOYMENT.md.");
  const {
    SUPABASE_IMPORT_URL: url,
    SUPABASE_IMPORT_PUBLIC_KEY: apiKey,
    SUPABASE_IMPORT_KEY: key,
  } = parseEnv(readFileSync(configFile, "utf8"));
  checkProject(url, apiKey);
  if (!digestPattern.test(key ?? ""))
    throw new Error("Некорректный ключ импорта.");
  return { url, apiKey, key };
}

function prepareSetup(project, apiKey, owner) {
  const url = project?.replace(/\/$/, "");
  checkProject(url, apiKey);
  if (owner && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(owner))
    throw new Error("Укажите UUID преподавателя.");

  mkdirSync(local, { recursive: true, mode: 0o700 });
  if (!existsSync(configFile)) {
    const key = randomBytes(32).toString("hex");
    writeFileSync(
      configFile,
      [
        `SUPABASE_IMPORT_URL=${url}`,
        `SUPABASE_IMPORT_PUBLIC_KEY=${apiKey}`,
        `SUPABASE_IMPORT_KEY=${key}`,
        "",
      ].join("\n"),
      { flag: "wx", mode: 0o600 },
    );
  }
  const config = readConfig();
  if (config.url !== url || config.apiKey !== apiKey)
    throw new Error(
      "Локальная настройка уже существует для других параметров проекта.",
    );
  const hash = createHash("sha256").update(config.key).digest("hex");
  const migration = readFileSync(
    new URL("../supabase/migrations/016_test_import.sql", import.meta.url),
    "utf8",
  );
  const provision = `
do $setup$
declare teacher uuid;
begin
  ${
    owner
      ? `select user_id into strict teacher from private.teachers where user_id = '${owner}'::uuid;`
      : "select user_id into strict teacher from private.teachers;"
  }
  insert into private.test_import_access(owner_id, key_hash)
  values (teacher, decode('${hash}', 'hex')) on conflict (owner_id) do nothing;
  if not exists (
    select 1 from private.test_import_access where owner_id = teacher and key_hash = decode('${hash}', 'hex')
  ) then
    raise exception 'У преподавателя уже есть другой ключ импорта.';
  end if;
end
$setup$;
notify pgrst, 'reload schema';
commit;
`;
  writeFileSync(setupFile, migration.replace(/\ncommit;\s*$/i, provision), {
    mode: 0o600,
  });
  console.log(
    "Подготовлен .local/supabase-import-setup.sql. Он содержит только хеш ключа.",
  );
}

async function request(action, test, previousRevision) {
  const { url, apiKey, key } = readConfig();
  const response = await fetch(`${url}/rest/v1/rpc/test_import`, {
    method: "POST",
    headers: { apikey: apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      p_import_key: key,
      p_action: action,
      p_test: test,
      p_previous_revision: previousRevision,
    }),
    signal: AbortSignal.timeout(20000),
    redirect: "error",
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    // Supabase's diagnostic details can echo request parameters.
    const message =
      error.code === "P0001" || error.code === "42501" ? error.message : null;
    throw new Error(
      message ||
        `Supabase вернул ошибку ${response.status} (${error.code ?? "без кода"}).`,
    );
  }
  return response.json();
}

async function main() {
  const [action, input, option, revision, ...extra] = process.argv.slice(2);
  if (action === "setup" && input && option && !extra.length) {
    prepareSetup(input, option, revision);
    return;
  }
  if (action === "check" && !input) {
    if (!(await request("check")).ready) throw new Error("Импорт недоступен.");
    console.log("Доступ к импорту подтверждён.");
    return;
  }
  if (action === "versions" && idPattern.test(input ?? "") && !option) {
    console.log(
      JSON.stringify(await request("versions", { id: input }), null, 2),
    );
    return;
  }
  const replacingDraft =
    action === "draft" &&
    option === "--replace" &&
    digestPattern.test(revision ?? "");
  if (
    !["draft", "publish"].includes(action) ||
    !input ||
    (option && !replacingDraft) ||
    extra.length
  )
    throw new Error(
      "Использование: import:supabase -- check | versions ID | draft test.json [--replace РЕВИЗИЯ] | publish test.json",
    );

  const contents = readFileSync(input, "utf8");
  let raw;
  try {
    raw = JSON.parse(contents);
  } catch {
    throw new Error(
      "Не удалось прочитать данные теста. Проверьте синтаксис JSON.",
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Файл должен содержать объект теста.");
  const test = validateTest({
    ...raw,
    status: action === "publish" ? "published" : "draft",
    demo: false,
  });
  const result = await request(action, test, revision);
  if (action === "publish") {
    if (
      result.status !== "published" ||
      !/^[a-f0-9]{64}$/.test(result.shareToken ?? "")
    )
      throw new Error("Supabase не подтвердил публикацию.");
    const { shareToken, ...receipt } = result;
    console.log(
      JSON.stringify(
        { ...receipt, url: `${publicSite}#/test/${shareToken}` },
        null,
        2,
      ),
    );
  } else {
    if (result.status !== "draft")
      throw new Error("Supabase не подтвердил загрузку черновика.");
    console.log(JSON.stringify(result, null, 2));
  }
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
