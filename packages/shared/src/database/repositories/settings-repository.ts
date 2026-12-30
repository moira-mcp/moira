/**
 * Settings Repository - Domain repository for user settings
 * Drizzle ORM queries for settings operations
 */

import { executeDrizzleWrite } from "../drizzle-write.js";
import { eq, and } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { settingDefinition, userSettingValue } from "../schema.js";
import {
  installedSettingsEncryption,
  type SettingsEncryption,
} from "../../utils/settings-encryption.js";
import type { SettingDefinition } from "@mcp-moira/workflow-engine";
import type * as schema from "../schema.js";
import { ValidationError } from "../../errors/app-error.js";

/**
 * The numeric bounds a built-in definition declares, enforced on every write. Every path that
 * stores a built-in value — the per-key and bulk HTTP routes, the MCP settings tool and the
 * settings service — ends here, so the rule has one home. A number arrives as a number from API
 * clients and as text from the settings screen; both are read as the number they spell.
 */
export function assertSettingValueWithinBounds(
  definition: Pick<SettingDefinition, "key" | "type" | "validation">,
  value: unknown,
): void {
  if (definition.type !== "number" || !definition.validation) return;
  let schema: { minimum?: unknown; maximum?: unknown };
  try {
    schema = JSON.parse(definition.validation) as typeof schema;
  } catch {
    return;
  }
  const minimum = typeof schema.minimum === "number" ? schema.minimum : null;
  const maximum = typeof schema.maximum === "number" ? schema.maximum : null;
  if (minimum === null && maximum === null) return;
  const number =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (
    !Number.isFinite(number) ||
    (minimum !== null && number < minimum) ||
    (maximum !== null && number > maximum)
  ) {
    const range =
      minimum !== null && maximum !== null
        ? `between ${minimum} and ${maximum}`
        : minimum !== null
          ? `at least ${minimum}`
          : `at most ${maximum}`;
    throw new ValidationError(`Value for setting '${definition.key}' must be a number ${range}`, {
      key: definition.key,
    });
  }
}

export class SettingsRepository {
  constructor(
    private db: BetterSQLite3Database<typeof schema>,
    private readonly encryption: SettingsEncryption = installedSettingsEncryption,
  ) {}

  async getSetting<T = unknown>(userId: string, key: string): Promise<T | null> {
    // Get definition
    const [def] = await this.db
      .select()
      .from(settingDefinition)
      .where(eq(settingDefinition.key, key))
      .limit(1);

    if (!def) {
      return null; // Setting doesn't exist
    }

    // Get user value
    const [userValue] = await this.db
      .select()
      .from(userSettingValue)
      .where(and(eq(userSettingValue.userId, userId), eq(userSettingValue.settingKey, key)))
      .limit(1);

    let rawValue: string;

    if (!userValue) {
      // No user value - use default
      if (!def.defaultValue) {
        return null;
      }
      rawValue = def.defaultValue;
    } else {
      rawValue = userValue.value;

      // Decrypt if encrypted
      if (userValue.encrypted && def.type === "encrypted") {
        rawValue = this.encryption.decryptValue(rawValue);
      }
    }

    // Type conversion
    return this.convertToType<T>(rawValue, def.type);
  }

  /**
   * Get raw encrypted value (for masking in API responses)
   * Does NOT decrypt - returns encrypted string as stored in DB
   */
  async getRawSettingValue(userId: string, key: string): Promise<string | null> {
    const [userValue] = await this.db
      .select()
      .from(userSettingValue)
      .where(and(eq(userSettingValue.userId, userId), eq(userSettingValue.settingKey, key)))
      .limit(1);

    return userValue ? userValue.value : null;
  }

  async setSetting(userId: string, key: string, value: unknown): Promise<void> {
    // Get definition
    const [def] = await this.db
      .select()
      .from(settingDefinition)
      .where(eq(settingDefinition.key, key))
      .limit(1);

    if (!def) {
      throw new Error(`Setting definition not found: ${key}`);
    }

    assertSettingValueWithinBounds(
      { key: def.key, type: def.type as SettingDefinition["type"], validation: def.validation },
      value,
    );

    // Convert to string
    let stringValue: string;
    if (typeof value === "object" && value !== null) {
      stringValue = JSON.stringify(value);
    } else {
      stringValue = String(value);
    }

    const shouldEncrypt = def.type === "encrypted";

    // Encrypt if needed
    if (shouldEncrypt) {
      stringValue = this.encryption.encryptValue(stringValue);
    }

    const now = new Date(); // Drizzle expects Date for timestamp_ms

    // Upsert
    const existing = await this.db
      .select()
      .from(userSettingValue)
      .where(and(eq(userSettingValue.userId, userId), eq(userSettingValue.settingKey, key)))
      .limit(1);

    if (existing.length > 0) {
      // Update
      await executeDrizzleWrite(
        this.db,
        this.db
          .update(userSettingValue)
          .set({
            value: stringValue,
            encrypted: shouldEncrypt,
            updatedAt: now,
          })
          .where(and(eq(userSettingValue.userId, userId), eq(userSettingValue.settingKey, key))),
      );
    } else {
      // Insert
      await executeDrizzleWrite(
        this.db,
        this.db.insert(userSettingValue).values({
          userId,
          settingKey: key,
          value: stringValue,
          encrypted: shouldEncrypt,
          updatedAt: now,
        }),
      );
    }
  }

  async getSettings(userId: string, category?: string): Promise<Record<string, unknown>> {
    const definitions = await this.getSettingDefinitions(category);
    return this.projectValues(definitions, await this.listValues(userId), "internal");
  }

  /**
   * Get settings for API/MCP responses - masks encrypted values
   * Safe for client exposure
   */
  async getSettingsForApi(userId: string, category?: string): Promise<Record<string, unknown>> {
    const definitions = await this.getSettingDefinitions(category);
    return this.projectValues(definitions, await this.listValues(userId), "api");
  }

  /** Bulk persisted rows; plaintext/ciphertext remain private to trusted projection owners. */
  async listValues(
    userId: string,
  ): Promise<Array<{ settingKey: string; value: string; encrypted: boolean }>> {
    const rows = await this.db
      .select({
        settingKey: userSettingValue.settingKey,
        value: userSettingValue.value,
        encrypted: userSettingValue.encrypted,
      })
      .from(userSettingValue)
      .where(eq(userSettingValue.userId, userId));
    return rows.map((row) => ({ ...row, encrypted: Boolean(row.encrypted) }));
  }

  /** Resolve one definition/value snapshot without per-key lookups or secret caching. */
  projectValues(
    definitions: SettingDefinition[],
    rows: Array<{ settingKey: string; value: string; encrypted: boolean }>,
    exposure: "internal" | "api" | "browser",
  ): Record<string, unknown> {
    const stored = new Map(rows.map((row) => [row.settingKey, row]));
    const result: Record<string, unknown> = {};
    for (const definition of definitions) {
      const row = stored.get(definition.key);
      if (definition.type === "encrypted" && exposure !== "internal") {
        if (row)
          result[definition.key] =
            exposure === "browser" ? this.encryption.maskEncryptedValue(row.value) : "[encrypted]";
        continue;
      }
      // Keep the built-in empty-default policy; a stored empty string is still a value.
      if (!row && !definition.defaultValue) continue;
      const raw = row?.value ?? definition.defaultValue!;
      const effective =
        row?.encrypted && definition.type === "encrypted" ? this.encryption.decryptValue(raw) : raw;
      // Presence was decided before conversion: JSON null remains a present value.
      result[definition.key] = this.convertToType(effective, definition.type);
    }
    return result;
  }

  async getSettingDefinition(key: string): Promise<SettingDefinition | null> {
    const [def] = await this.db
      .select()
      .from(settingDefinition)
      .where(eq(settingDefinition.key, key))
      .limit(1);

    return def ? this.convertDefinition(def) : null;
  }

  async getSettingDefinitions(category?: string): Promise<SettingDefinition[]> {
    let rows;

    if (category) {
      rows = await this.db
        .select()
        .from(settingDefinition)
        .where(eq(settingDefinition.category, category))
        .orderBy(settingDefinition.key);
    } else {
      rows = await this.db
        .select()
        .from(settingDefinition)
        .orderBy(settingDefinition.category, settingDefinition.key);
    }

    return rows.map((row) => this.convertDefinition(row));
  }

  private convertDefinition(row: typeof settingDefinition.$inferSelect): SettingDefinition {
    return {
      key: row.key,
      type: row.type as "string" | "number" | "boolean" | "json" | "encrypted",
      category: row.category,
      label: row.label,
      description: row.description,
      defaultValue: row.defaultValue,
      required: row.required ?? false,
      validation: row.validation,
      adminOnly: row.adminOnly ?? false,
      protected: row.protected ?? false,
      createdAt: row.createdAt ? (row.createdAt as Date).getTime() : Date.now(),
      updatedAt: row.updatedAt ? (row.updatedAt as Date).getTime() : Date.now(),
    };
  }

  async createSettingDefinition(
    definition: Omit<SettingDefinition, "createdAt" | "updatedAt">,
  ): Promise<void> {
    const now = new Date(); // Drizzle expects Date object for timestamp_ms

    await executeDrizzleWrite(
      this.db,
      this.db.insert(settingDefinition).values({
        ...definition,
        createdAt: now,
        updatedAt: now,
      }),
    );
  }

  async deleteSettingDefinition(key: string): Promise<void> {
    // Check if definition is protected
    const [def] = await this.db
      .select({ protected: settingDefinition.protected })
      .from(settingDefinition)
      .where(eq(settingDefinition.key, key))
      .limit(1);

    if (def?.protected) {
      throw new Error(`Cannot delete protected setting definition: ${key}`);
    }

    // Foreign key cascade deletes userSettingValue rows
    await executeDrizzleWrite(
      this.db,
      this.db.delete(settingDefinition).where(eq(settingDefinition.key, key)),
    );
  }

  async deleteUserSettingValue(userId: string, key: string): Promise<void> {
    await executeDrizzleWrite(
      this.db,
      this.db
        .delete(userSettingValue)
        .where(and(eq(userSettingValue.userId, userId), eq(userSettingValue.settingKey, key))),
    );
  }

  private convertToType<T>(value: string, type: string): T {
    switch (type) {
      case "number":
        return Number(value) as T;
      case "boolean":
        return (value === "true" || value === "1") as T;
      case "json":
        return JSON.parse(value) as T;
      case "string":
      case "encrypted":
      default:
        return value as T;
    }
  }
}
