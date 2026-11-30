import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { expect, it } from "vitest";

import { TEST_DATABASE_URL } from "./global-setup";

it("upgrades the fork's existing runtime database without losing dashboards or chat history", async () => {
  const databaseName = `od_rebase_${randomUUID().replaceAll("-", "")}_test`;
  const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await admin.connect();
  const directory = await mkdtemp(join(tmpdir(), "od-rebase-migrations-"));
  let client: pg.Client | undefined;
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    const url = new URL(TEST_DATABASE_URL);
    url.pathname = `/${databaseName}`;
    client = new pg.Client({ connectionString: url.href });
    await client.connect();
    const journal = JSON.parse(await readFile("db/migrations/meta/_journal.json", "utf8"));
    const original = journal.entries.slice(0, 6);
    expect(original.at(-1).tag).toBe("0005_owned-runtime");
    await mkdir(join(directory, "meta"));
    await writeFile(join(directory, "meta/_journal.json"), JSON.stringify({ ...journal, entries: original }));
    for (const entry of original) {
      await writeFile(join(directory, `${entry.tag}.sql`), await readFile(`db/migrations/${entry.tag}.sql`));
    }
    await migrate(drizzle(client), { migrationsFolder: directory });
    const { rows: [app] } = await client.query("INSERT INTO apps (user_id,name) VALUES ('existing-owner','Existing app') RETURNING id");
    await client.query("INSERT INTO dashboards (app_id,user_id,artifact_id,title,position) VALUES ($1,'existing-owner','existing-artifact','Revenue',0)", [app.id]);
    await client.query("INSERT INTO dashboard_artifacts (id,app_id,user_id) VALUES ('existing-artifact',$1,'existing-owner')", [app.id]);
    await client.query("INSERT INTO dashboard_versions (artifact_id,version,program,scripts) VALUES ('existing-artifact',1,'existing-program','{}')");
    await client.query("INSERT INTO app_threads (thread_id,app_id,user_id,title) VALUES ('existing-thread',$1,'existing-owner','Existing chat')", [app.id]);
    await client.query("INSERT INTO chat_turns (thread_id,run_id,messages) VALUES ('existing-thread','original-turn','[{\"role\":\"user\",\"content\":\"Revenue?\"}]')");
    const appliedBefore = (await client.query("SELECT hash FROM drizzle.__drizzle_migrations ORDER BY id")).rows;
    await migrate(drizzle(client), { migrationsFolder: "db/migrations" });
    // A second startup must be a no-op.
    await migrate(drizzle(client), { migrationsFolder: "db/migrations" });
    const appliedAfter = (await client.query("SELECT hash FROM drizzle.__drizzle_migrations ORDER BY id")).rows;
    expect(appliedAfter).toHaveLength(journal.entries.length);
    expect(appliedAfter.slice(0, 6)).toEqual(appliedBefore);
    const { rows: [upgraded] } = await client.query("SELECT a.name, a.org_id, m.role FROM apps a JOIN org_members m ON m.org_id=a.org_id AND m.user_id=a.user_id WHERE a.id=$1", [app.id]);
    expect(upgraded).toMatchObject({ name: "Existing app", role: "admin" });
    expect(upgraded.org_id).toBeTruthy();
    expect((await client.query("SELECT program FROM dashboard_versions WHERE artifact_id='existing-artifact'")).rows).toEqual([{ program: "existing-program" }]);
    expect((await client.query("SELECT messages FROM chat_turns WHERE thread_id='existing-thread'")).rows).toEqual([{ messages: [{ role: "user", content: "Revenue?" }] }]);
    expect((await client.query("SELECT to_regclass('public.org_billing') AS table_name")).rows[0].table_name).toBe("org_billing");
  } finally {
    await client?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
    await admin.end();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
