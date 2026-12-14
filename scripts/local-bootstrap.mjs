import { randomBytes } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import pg from "pg";

export const workers = {
  parse_cv: ["ojt_cv"],
  check_document: ["ojt_document_check"],
  storage_maintenance: ["ojt_storage_maintenance"],
  discovery: ["ojt_discovery"],
  alert_intake: ["ojt_alert_intake"],
  evaluate_lead: ["ojt_lead_evaluation"],
  tailoring: ["ojt_tailoring"],
  dispatch: ["ojt_dispatch"],
  reconcile: ["ojt_reconcile", "ojt_delivery_recovery", "ojt_scheduler"],
  poll_thread: ["ojt_mail_poll"],
  extract_reply: ["ojt_reply"],
};
const accounts = { api: ["ojt_api", "ojt_oauth"], ...workers };
const fixtureAddress = "candidate@workspace.test";

export async function privateState(stateDir) {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  if ((await stat(stateDir)).mode & 0o077) throw new Error("Set the local state directory permissions to 0700.");
  const path = join(stateDir, "credentials.json");
  const password = () => randomBytes(32).toString("hex");
  const names = [...Object.keys(accounts), "storage-api", "storage-worker", "database", "jwt-secret"];
  try {
    await writeFile(path, JSON.stringify(Object.fromEntries(names.map(name => [name, password()]))), {
      flag: "wx", mode: 0o600,
    });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  if ((await stat(path)).mode & 0o077) throw new Error("Set the local credentials file permissions to 0600.");
  const credentials = JSON.parse(await readFile(path, "utf8"));
  if (!names.every(name => /^[a-f0-9]{64}$/.test(credentials[name]))) throw new Error("Local credentials are invalid.");
  return credentials;
}

export async function provisionWorkspace(db) {
  await db.query("select pg_advisory_xact_lock(600002)");
  const existing = (await db.query("select workspace_id from app.local_workspace")).rows[0];
  if (existing) {
    const { rows } = await db.query("select exists(select from app.profiles where user_id <> $1) as extra_profiles", [existing.workspace_id]);
    if (rows[0].extra_profiles) throw new Error("The local database contains profiles outside the selected workspace.");
    return existing.workspace_id;
  }
  if ((await db.query("select exists(select from app.profiles) as has_profiles")).rows[0].has_profiles) {
    throw new Error("The database already contains profiles. Select and migrate a workspace explicitly.");
  }
  const { rows: [profile] } = await db.query("insert into app.profiles(user_id) values (gen_random_uuid()) returning user_id");
  await db.query("insert into app.local_workspace(workspace_id) values ($1)", [profile.user_id]);
  return profile.user_id;
}

export async function bootstrap({ adminUrl, storageOrigin, adminKey, publishableKey, credentials, fixture }) {
  const db = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 5_000 });
  await db.connect();
  const runtimeUrl = {};
  try {
    await db.query("begin");
    await db.query("set local log_statement = 'none'; set local log_min_error_statement = 'panic'");
    const workspaceId = await provisionWorkspace(db);
    for (const [capability, roles] of Object.entries(accounts)) {
      const login = `ojt_local_${capability}`;
      // Role names are drawn only from the capability table above.
      if (!(await db.query("select 1 from pg_roles where rolname = $1", [login])).rowCount) {
        await db.query(`create role ${login} login inherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls`);
      }
      const { rows: [password] } = await db.query("select quote_literal($1::text) as literal", [credentials[capability]]);
      await db.query(`alter role ${login} password ${password.literal}`);
      await db.query(`grant ${roles.join(", ")} to ${login}`);
      const url = new URL(adminUrl);
      url.username = login;
      url.password = credentials[capability];
      runtimeUrl[capability] = url.href;
    }

    if (fixture) {
      // The placeholder envelope is never read as a provider credential.
      await db.query(`
        insert into app.gmail_connections
          (user_id, google_subject, mailbox_email, state, scopes, connected_at, token_ciphertext, wrapped_key,
           kms_key_ref, nonce, auth_tag, crypto_version)
        select $1, 'local-fixture', $2, 'connected',
          array['https://www.googleapis.com/auth/gmail.send','https://www.googleapis.com/auth/gmail.readonly'],
          now(), '\\x01', '\\x01', 'fixture', decode(repeat('00',12),'hex'), decode(repeat('00',16),'hex'), 1
        where not exists (select from app.gmail_connections where user_id = $1 and state <> 'disconnected')
        on conflict do nothing`, [workspaceId, fixtureAddress]);
    }
    await db.query("commit");
  } catch (error) {
    await db.query("rollback").catch(() => {});
    throw error;
  } finally {
    await db.end();
  }

  const options = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
  const admin = createClient(storageOrigin, adminKey, options);
  const workload = createClient(storageOrigin, publishableKey, options);
  const storage = {};
  for (const purpose of ["api", "worker"]) {
    const email = `ojt-storage-${purpose}@workspace.test`;
    const password = credentials[`storage-${purpose}`];
    let result = await workload.auth.signInWithPassword({ email, password });
    if (result.error) {
      const created = await admin.auth.admin.createUser({ email, password, email_confirm: true, app_metadata: { ojt_storage_role: purpose } });
      if (created.error) throw new Error(`Could not provision the ${purpose} Storage identity.`);
      result = await workload.auth.signInWithPassword({ email, password });
    }
    if (result.error || result.data.user?.app_metadata.ojt_storage_role !== purpose) {
      throw new Error(`Could not authenticate the ${purpose} Storage identity.`);
    }
    storage[purpose] = { LOCAL_STORAGE_EMAIL: email, LOCAL_STORAGE_PASSWORD: password };
  }

  return { runtimeUrl, storage };
}
