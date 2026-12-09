/**
 * The value store appears on a database that already existed.
 *
 * A fresh database is green whatever the migration does, because everything is created at once.
 * The state that matters is an installation whose database was made before this change: the
 * extension migration must add its table without changing existing ones or their data. The full
 * journal also applies explicit later changes, accounted for below. Startup is migration-gated,
 * so a failure here stops an installation rather than merely degrading it.
 */

import { describe, test, expect } from "@jest/globals";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const MIGRATIONS = path.resolve(process.cwd(), "packages/web-backend/drizzle");
const NEW_TABLE = "extensionSettingValue";
const NEW_MIGRATION_TAG = "0022_extension_setting_values";
const ATTEMPT_MIGRATION_TAG = "0024_execution_mutation_attempts";
const WORKSPACE_MIGRATION_TAG = "0028_workspace_resources";
const SUPERSEDED_TABLES: Array<[string, string]> = [
  ["noteVersion", "entityRevision"],
  ["workflowAccess", "accessGrant"],
];

function tableNames(sqlite: ReturnType<typeof Database>): string[] {
  return (
    sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
}

function tableSchemas(sqlite: ReturnType<typeof Database>): Record<string, string> {
  const rows = sqlite
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL")
    .all() as Array<{ name: string; sql: string }>;
  return Object.fromEntries(rows.map((row) => [row.name, row.sql]));
}

describe("Migrating a database created before the extension value store", () => {
  test("the new table appears, the existing ones are untouched, and their rows survive", () => {
    const journal = JSON.parse(
      fs.readFileSync(path.join(MIGRATIONS, "meta/_journal.json"), "utf8"),
    ) as { entries: Array<{ tag: string }> };
    expect(journal.entries.map((entry) => entry.tag)).toContain(NEW_MIGRATION_TAG);
    expect(journal.entries.map((entry) => entry.tag)).toContain(ATTEMPT_MIGRATION_TAG);
    expect(journal.entries.map((entry) => entry.tag)).toContain(WORKSPACE_MIGRATION_TAG);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moira-migration-"));
    const beforeMigrations = path.join(dir, "before-extension-settings");
    fs.cpSync(MIGRATIONS, beforeMigrations, { recursive: true });
    const beforeJournalPath = path.join(beforeMigrations, "meta/_journal.json");
    const beforeJournal = JSON.parse(fs.readFileSync(beforeJournalPath, "utf8")) as {
      entries: Array<{ tag: string }>;
    };
    const extensionMigrationIndex = beforeJournal.entries.findIndex(
      (entry) => entry.tag === NEW_MIGRATION_TAG,
    );
    beforeJournal.entries = beforeJournal.entries.slice(0, extensionMigrationIndex);
    fs.writeFileSync(beforeJournalPath, `${JSON.stringify(beforeJournal, null, 2)}\n`);
    const file = path.join(dir, "moira.db");
    const sqlite = new Database(file);
    sqlite.pragma("foreign_keys = ON");

    try {
      // A database as it was before this change: everything applied except the new migration.
      migrate(drizzle(sqlite), { migrationsFolder: beforeMigrations });
      expect(tableNames(sqlite)).not.toContain(NEW_TABLE);

      // Data an installation would already have, so that "untouched" means something.
      sqlite
        .prepare(
          `INSERT INTO settingDefinition (key, type, category, label, required, adminOnly, protected, createdAt, updatedAt)
           VALUES ('telegram.bot_token', 'encrypted', 'notifications', 'Bot token', 0, 0, 1, 1, 1)`,
        )
        .run();
      const schemaBefore = tableSchemas(sqlite);
      delete schemaBefore.__drizzle_migrations;
      sqlite
        .prepare(
          "INSERT INTO user (id, email, handle, createdAt, updatedAt) VALUES ('old-user', 'old@example.com', 'old-user', '1', '1')",
        )
        .run();
      sqlite
        .prepare(
          "INSERT INTO workflow_tokens (token, user_id, type, expires_at, created_at) VALUES ('old-grant', 'old-user', 'materialize', 2, 1)",
        )
        .run();

      migrate(drizzle(sqlite), { migrationsFolder: MIGRATIONS });

      // Required state: the store is there. Plausible wrong state: the migration is skipped because
      // the journal thinks it ran, and the installation starts without the table.
      expect(tableNames(sqlite)).toContain(NEW_TABLE);

      const allSchemasAfter = tableSchemas(sqlite);
      const schemaAfter = Object.fromEntries(
        Object.keys(schemaBefore).map((name) => [name, allSchemasAfter[name]]),
      );
      // The execution table gained the later route-log column, the workflow table gained its
      // revision, and the audit log gained the durable idempotency key. Account for these explicit
      // later migrations before comparing every table that the extension migration itself owned.
      expect(schemaBefore.workflowExecution).not.toContain("`visits`");
      expect(schemaAfter.workflowExecution).toContain("`visits` text DEFAULT '[]' NOT NULL");
      expect(schemaBefore.workflow).not.toContain("`revision`");
      expect(schemaAfter.workflow).toContain("`revision` integer DEFAULT 0 NOT NULL");
      expect(schemaBefore.auditLog).not.toContain("`dedupeKey`");
      expect(schemaAfter.auditLog).toContain("`dedupeKey` text");
      // The later renewal observation is nullable; compare every previous session
      // column and constraint after accounting for exactly this addition.
      expect(schemaBefore.session).not.toContain("`refreshedAt`");
      expect(schemaAfter.session).toContain(", `refreshedAt` text");
      schemaAfter.session = schemaAfter.session.replace(", `refreshedAt` text", "");
      // The later per-file artifact override is nullable and inherits existing policy.
      // Account for this addition only; every previous user column and constraint stays exact.
      expect(schemaBefore.user).not.toContain("artifactMaxFileSizeMb");
      expect(schemaAfter.user).toContain(", artifactMaxFileSizeMb REAL");
      schemaAfter.user = schemaAfter.user.replace(", artifactMaxFileSizeMb REAL", "");
      // Older grants have no captured archive. Preserve every pre-existing column and constraint.
      expect(schemaBefore.workflow_tokens).not.toContain("materialize_tar");
      expect(schemaAfter.workflow_tokens).toContain(", materialize_tar BLOB,");
      schemaAfter.workflow_tokens = schemaAfter.workflow_tokens.replace(
        ", materialize_tar BLOB,",
        ",",
      );
      expect(
        sqlite
          .prepare(
            "SELECT user_id, type, expires_at, materialize_tar FROM workflow_tokens WHERE token = 'old-grant'",
          )
          .get(),
      ).toEqual({ user_id: "old-user", type: "materialize", expires_at: 2, materialize_tar: null });
      delete schemaBefore.workflowExecution;
      delete schemaAfter.workflowExecution;
      delete schemaBefore.workflow;
      delete schemaAfter.workflow;
      delete schemaBefore.auditLog;
      delete schemaAfter.auditLog;
      // Two tables are superseded rather than kept: note history moved into the shared revision
      // store and workflow sharing into the general access grants, each carrying its rows over.
      for (const [superseded, successor] of SUPERSEDED_TABLES) {
        expect(schemaBefore[superseded]).toBeDefined();
        expect(allSchemasAfter[superseded]).toBeUndefined();
        expect(allSchemasAfter[successor]).toBeDefined();
        delete schemaBefore[superseded];
        delete schemaAfter[superseded];
      }
      // Provider migration preserves each old table under a legacy name until the runtime
      // has converted its credentials. Its replacement has a distinct provider schema.
      for (const [previous, legacy, successor, column] of [
        ["oauthApplication", "legacyOAuthApplication", "oauthClient", "redirectUris"],
        ["oauthAccessToken", "legacyOAuthAccessToken", "oauthAccessToken", "token"],
        ["oauthConsent", "legacyOAuthConsent", "oauthConsent", "referenceId"],
      ]) {
        const definition = (sql: string) => sql.slice(sql.indexOf("("));
        expect(definition(allSchemasAfter[legacy])).toBe(definition(schemaBefore[previous]));
        expect(allSchemasAfter[successor]).toContain(`"${column}"`);
        delete schemaBefore[previous];
        delete schemaAfter[previous];
      }
      expect(schemaAfter).toEqual(schemaBefore);

      const kept = sqlite
        .prepare("SELECT key FROM settingDefinition WHERE key = 'telegram.bot_token'")
        .all();
      expect(kept).toHaveLength(1);

      // And the store has the shape the repository writes into: the columns, their order and the
      // composite key. Asserting the schema rather than inserting a row keeps the observation
      // independent of values present in extension settings.
      const columns = (
        sqlite.prepare(`PRAGMA table_info(${NEW_TABLE})`).all() as Array<{
          name: string;
          notnull: number;
          pk: number;
        }>
      ).map((column) => ({ name: column.name, notnull: column.notnull, pk: column.pk }));

      expect(columns.map((column) => column.name)).toEqual([
        "userId",
        "settingKey",
        "value",
        "encrypted",
        "updatedAt",
      ]);
      expect(columns.filter((column) => column.pk > 0).map((column) => column.name)).toEqual([
        "userId",
        "settingKey",
      ]);
    } finally {
      sqlite.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
