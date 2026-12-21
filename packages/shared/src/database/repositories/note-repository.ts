/**
 * Note Repository - Domain repository for user notes
 * Drizzle ORM queries for note operations with versioning support
 *
 * Key concepts:
 * - id: Internal UUID, auto-generated
 * - key: User-facing identifier, unique per user (alphanumeric, underscore, hyphen)
 * - Versioning: Every update creates a new version, old versions are auto-cleaned (max 50)
 * - Size tracking: For quota enforcement (max 100KB per note, max 1MB per user)
 * - Soft delete: Preserves data for audit trail
 */

import { executeDrizzleWrite } from "../drizzle-write.js";
import { eq, and, or, isNull, like, desc, asc, sql } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { note, entityRevision } from "../schema.js";
import { createLogger } from "../../logging/logger.js";
import type * as schema from "../schema.js";
import { randomUUID } from "node:crypto";
import { clampPagination, type ListQueryConfig } from "../list-query-builder.js";
import { revisionPreviewPrefix, renderRevisionPreview } from "../revision-preview.js";
import { REVISION_ENTITY_TYPES, RevisionRepository } from "./revision-repository.js";

const NOTE_LIST_CONFIG: ListQueryConfig<"updatedAt" | "createdAt" | "key"> = {
  table: note,
  sortableColumns: {
    updatedAt: note.updatedAt,
    createdAt: note.createdAt,
    key: note.key,
  },
  defaultSort: { field: "updatedAt", order: "desc" },
  defaultLimit: 50,
  maxLimit: 100,
};

// ===== Constants =====

/** Maximum number of versions to keep per note */
export const MAX_VERSIONS_PER_NOTE = 50;

/** Maximum size per note in bytes (100 KB) */
export const MAX_NOTE_SIZE = 100 * 1024;

/** Maximum total size per user in bytes (1 MB) */
export const MAX_USER_TOTAL_SIZE = 1024 * 1024;

// ===== Interfaces =====

/**
 * Filter parameters for note list queries
 */
export interface NoteFilter {
  userId: string;
  tag?: string; // Filter by tag
  tagIndex?: number; // Match tag at this zero-based position only
  keySearch?: string; // Search in key (prefix/contains)
  sort?: "updatedAt" | "createdAt" | "key";
  sortOrder?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

/**
 * Result of paginated note list
 */
export interface NoteListResult {
  notes: NoteInfo[];
  total: number;
  allTags: string[]; // All unique tags across user's notes for autocomplete
}

/**
 * Note info for list display
 */
export interface NoteInfo {
  id: string;
  key: string;
  tags: string[];
  size: number;
  currentVersion: number;
  preview: string; // First ~100 characters of content
  createdAt: number;
  updatedAt: number;
}

/**
 * Full note with content
 */
export interface Note {
  id: string;
  key: string;
  tags: string[];
  value: string;
  size: number;
  version: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Note version info
 */
export interface NoteVersionInfo {
  version: number;
  size: number;
  preview: string;
  createdAt: number;
}

/**
 * Options for saving a note
 */
export interface SaveNoteOptions {
  userId: string;
  key: string;
  value: string;
  tags?: string[];
}

/**
 * User quota statistics
 */
export interface NoteStats {
  totalNotes: number;
  totalSize: number;
  limit: number;
  usedPercent: number;
}

export class NoteRepository {
  private logger = createLogger({ component: "NoteRepository" });
  /** Note content lives in the shared revision store; this repository owns only note metadata. */
  private revisions: RevisionRepository;

  constructor(private db: BetterSQLite3Database<typeof schema>) {
    this.revisions = new RevisionRepository(db);
  }

  private revisionTarget(noteId: string) {
    return { entityType: REVISION_ENTITY_TYPES.note, entityId: noteId } as const;
  }

  // ===== List Operations =====

  /**
   * List notes for a user with optional filtering
   */
  async list(filter: NoteFilter): Promise<NoteListResult> {
    const { userId, tag, tagIndex, keySearch } = filter;
    const filterByTag = Boolean(tag) || tagIndex !== undefined;

    this.logger.debug("list() called", {
      userId,
      tag,
      tagIndex,
      keySearch,
      limit: filter.limit,
      offset: filter.offset,
    });

    // Build conditions - always filter by user and exclude deleted
    const conditions = [eq(note.userId, userId), or(eq(note.deleted, false), isNull(note.deleted))];

    if (filterByTag) {
      conditions.push(sql`json_each.value = ${tag ?? null}`);
      if (tagIndex !== undefined) {
        conditions.push(sql`json_each.key = ${tagIndex}`);
      }
    }

    if (keySearch) {
      conditions.push(like(note.key, `%${keySearch}%`));
    }

    const noteSelectColumns = {
      id: note.id,
      key: note.key,
      tags: note.tags,
      size: note.size,
      currentVersion: note.currentVersion,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
      prefix: revisionPreviewPrefix(entityRevision.content),
    };

    const page = this.db
      .select(noteSelectColumns)
      .from(note)
      .leftJoin(
        entityRevision,
        and(
          eq(entityRevision.entityType, REVISION_ENTITY_TYPES.note),
          eq(entityRevision.entityId, note.id),
          eq(entityRevision.revision, note.currentVersion),
        ),
      );
    const { limit, offset } = clampPagination(NOTE_LIST_CONFIG, filter);
    const sortColumn =
      NOTE_LIST_CONFIG.sortableColumns[filter.sort ?? NOTE_LIST_CONFIG.defaultSort.field];
    const sortFn = (filter.sortOrder ?? NOTE_LIST_CONFIG.defaultSort.order) === "asc" ? asc : desc;

    let rows;
    let total: number;

    if (filterByTag) {
      // Tag filtering requires json_each JOIN — custom query with count provided to builder
      const countResult = await this.db
        .select({ count: sql<number>`count(DISTINCT ${note.id})` })
        .from(note)
        .innerJoin(sql`json_each(${note.tags})`, sql`1=1`)
        .where(and(...conditions));
      total = countResult[0]?.count ?? 0;

      // Tag queries need the JOIN and GROUP BY which the builder can't handle
      rows = await page
        .innerJoin(sql`json_each(${note.tags})`, sql`1=1`)
        .where(and(...conditions))
        .groupBy(note.id)
        .orderBy(sortFn(sortColumn), note.id)
        .limit(limit)
        .offset(offset);
    } else {
      const [countResult] = await this.db
        .select({ count: sql<number>`count(*)` })
        .from(note)
        .where(and(...conditions));
      total = countResult?.count ?? 0;
      rows = await page
        .where(and(...conditions))
        .orderBy(sortFn(sortColumn), note.id)
        .limit(limit)
        .offset(offset);
    }

    // Get previews for each note (latest version content)
    const notes: NoteInfo[] = [];
    for (const row of rows) {
      notes.push({
        id: row.id,
        key: row.key,
        tags: row.tags ? JSON.parse(row.tags) : [],
        size: row.size,
        currentVersion: row.currentVersion,
        preview: renderRevisionPreview(row.prefix),
        createdAt: (row.createdAt as Date).getTime(),
        updatedAt: (row.updatedAt as Date).getTime(),
      });
    }

    // Get all unique tags for autocomplete
    const allTagsResult = await this.db
      .select({ tag: sql<string>`DISTINCT json_each.value` })
      .from(note)
      .innerJoin(sql`json_each(${note.tags})`, sql`1=1`)
      .where(and(eq(note.userId, userId), or(eq(note.deleted, false), isNull(note.deleted))));
    const allTags = allTagsResult
      .map((r) => r.tag)
      .filter(Boolean)
      .sort();

    this.logger.debug("list() returned", {
      count: notes.length,
      total,
      allTagsCount: allTags.length,
    });

    return { notes, total, allTags };
  }

  // ===== Get Operations =====

  /**
   * Get note by key for a user
   */
  async getByKey(key: string, userId: string): Promise<Note | null> {
    const [row] = await this.db
      .select({
        id: note.id,
        key: note.key,
        tags: note.tags,
        size: note.size,
        currentVersion: note.currentVersion,
        createdAt: note.createdAt,
        updatedAt: note.updatedAt,
      })
      .from(note)
      .where(
        and(
          eq(note.key, key),
          eq(note.userId, userId),
          or(eq(note.deleted, false), isNull(note.deleted)),
        ),
      )
      .limit(1);

    if (!row) {
      return null;
    }

    // Get current version content
    const current = await this.revisions.get(this.revisionTarget(row.id), row.currentVersion);

    return {
      id: row.id,
      key: row.key,
      tags: row.tags ? JSON.parse(row.tags) : [],
      value: current?.content || "",
      size: row.size,
      version: row.currentVersion,
      createdAt: (row.createdAt as Date).getTime(),
      updatedAt: (row.updatedAt as Date).getTime(),
    };
  }

  /**
   * Get note by key with specific version
   */
  async getByKeyWithVersion(key: string, userId: string, version: number): Promise<Note | null> {
    const [row] = await this.db
      .select({
        id: note.id,
        key: note.key,
        tags: note.tags,
        size: note.size,
        currentVersion: note.currentVersion,
        createdAt: note.createdAt,
        updatedAt: note.updatedAt,
      })
      .from(note)
      .where(
        and(
          eq(note.key, key),
          eq(note.userId, userId),
          or(eq(note.deleted, false), isNull(note.deleted)),
        ),
      )
      .limit(1);

    if (!row) {
      return null;
    }

    // Get specific version content
    const requested = await this.revisions.get(this.revisionTarget(row.id), version);

    if (!requested) {
      return null; // Version doesn't exist
    }

    return {
      id: row.id,
      key: row.key,
      tags: row.tags ? JSON.parse(row.tags) : [],
      value: requested.content ?? "",
      size: requested.size,
      version,
      createdAt: (row.createdAt as Date).getTime(),
      updatedAt: (row.updatedAt as Date).getTime(),
    };
  }

  /**
   * Get version history for a note
   */
  async getHistory(key: string, userId: string): Promise<NoteVersionInfo[]> {
    // First get the note
    const [noteRow] = await this.db
      .select({ id: note.id })
      .from(note)
      .where(
        and(
          eq(note.key, key),
          eq(note.userId, userId),
          or(eq(note.deleted, false), isNull(note.deleted)),
        ),
      )
      .limit(1);

    if (!noteRow) {
      return [];
    }

    // Get all versions
    const revisions = await this.revisions.list(this.revisionTarget(noteRow.id));

    return revisions.map((revision) => ({
      version: revision.revision,
      size: revision.size,
      preview: revision.preview,
      createdAt: revision.createdAt,
    }));
  }

  // ===== Stats Operations =====

  /**
   * Get user's note statistics
   */
  async getStats(userId: string): Promise<NoteStats> {
    // Count non-deleted notes
    const countResult = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(note)
      .where(and(eq(note.userId, userId), or(eq(note.deleted, false), isNull(note.deleted))));
    const totalNotes = countResult[0]?.count ?? 0;

    // Sum sizes of non-deleted notes
    const sizeResult = await this.db
      .select({ total: sql<number>`COALESCE(SUM(${note.size}), 0)` })
      .from(note)
      .where(and(eq(note.userId, userId), or(eq(note.deleted, false), isNull(note.deleted))));
    const totalSize = sizeResult[0]?.total ?? 0;

    const usedPercent = (totalSize / MAX_USER_TOTAL_SIZE) * 100;

    return {
      totalNotes,
      totalSize,
      limit: MAX_USER_TOTAL_SIZE,
      usedPercent: Math.round(usedPercent * 10) / 10, // Round to 1 decimal
    };
  }

  /**
   * Get total size of user's notes (for quota checking)
   */
  async getTotalSize(userId: string): Promise<number> {
    const result = await this.db
      .select({ total: sql<number>`COALESCE(SUM(${note.size}), 0)` })
      .from(note)
      .where(and(eq(note.userId, userId), or(eq(note.deleted, false), isNull(note.deleted))));
    return result[0]?.total ?? 0;
  }

  // ===== Save Operations =====

  /**
   * Save (create or update) a note
   * Creates new version on every save
   * @returns Note ID and version number
   */
  async save(
    options: SaveNoteOptions,
    maxVersions: number = MAX_VERSIONS_PER_NOTE,
  ): Promise<{ id: string; version: number }> {
    const { userId, key, value, tags = [] } = options;
    const now = new Date();
    const size = Buffer.byteLength(value, "utf8");

    this.logger.debug("save() called", { userId, key, size, tagsCount: tags.length });

    // Check if note exists
    const [existingNote] = await this.db
      .select({
        id: note.id,
        currentVersion: note.currentVersion,
        size: note.size,
      })
      .from(note)
      .where(and(eq(note.key, key), eq(note.userId, userId)))
      .limit(1);

    if (existingNote) {
      // Update existing note - create new version
      // Append the new content and let the shared store assign the revision number.
      const appended = await this.revisions.append({
        ...this.revisionTarget(existingNote.id),
        content: value,
        authorId: userId,
        maxRevisions: maxVersions,
      });
      const newVersion = appended.revision;

      // Update note metadata
      await executeDrizzleWrite(
        this.db,
        this.db
          .update(note)
          .set({
            tags: JSON.stringify(tags),
            size,
            currentVersion: newVersion,
            deleted: false, // Restore if was soft-deleted
            deletedAt: null,
            deletedBy: null,
            updatedAt: now,
          })
          .where(eq(note.id, existingNote.id)),
      );

      this.logger.debug("save() updated existing note", {
        id: existingNote.id,
        version: newVersion,
      });
      return { id: existingNote.id, version: newVersion };
    } else {
      // Create new note
      const noteId = randomUUID();
      const version = 1;

      // Insert note
      await executeDrizzleWrite(
        this.db,
        this.db.insert(note).values({
          id: noteId,
          userId,
          key,
          tags: JSON.stringify(tags),
          size,
          currentVersion: version,
          createdAt: now,
          updatedAt: now,
        }),
      );

      // Insert first version
      await this.revisions.append({
        ...this.revisionTarget(noteId),
        content: value,
        authorId: userId,
        maxRevisions: maxVersions,
      });

      this.logger.debug("save() created new note", { id: noteId, version });
      return { id: noteId, version };
    }
  }

  // ===== Delete Operations =====

  /**
   * Soft delete a note
   */
  async softDelete(key: string, userId: string): Promise<boolean> {
    const now = new Date();

    const result = await executeDrizzleWrite(
      this.db,
      this.db
        .update(note)
        .set({
          deleted: true,
          deletedAt: now,
          deletedBy: userId,
          updatedAt: now,
        })
        .where(
          and(
            eq(note.key, key),
            eq(note.userId, userId),
            or(eq(note.deleted, false), isNull(note.deleted)),
          ),
        ),
    );

    return result.changes > 0;
  }

  /**
   * Hard delete a note and all its versions
   */
  async hardDelete(key: string, userId: string): Promise<boolean> {
    // Get note ID first
    const [noteRow] = await this.db
      .select({ id: note.id })
      .from(note)
      .where(and(eq(note.key, key), eq(note.userId, userId)))
      .limit(1);

    if (!noteRow) {
      return false;
    }

    // Drop the note's history before the note itself: the shared revision store holds no foreign
    // key back to the note, so nothing else would remove it.
    await this.revisions.deleteHistory(this.revisionTarget(noteRow.id));

    // Delete note
    await executeDrizzleWrite(this.db, this.db.delete(note).where(eq(note.id, noteRow.id)));

    return true;
  }

  /**
   * Restore a soft-deleted note
   */
  async restore(key: string, userId: string): Promise<boolean> {
    const now = new Date();

    const result = await executeDrizzleWrite(
      this.db,
      this.db
        .update(note)
        .set({
          deleted: false,
          deletedAt: null,
          deletedBy: null,
          updatedAt: now,
        })
        .where(and(eq(note.key, key), eq(note.userId, userId), eq(note.deleted, true))),
    );

    return result.changes > 0;
  }

  // ===== Batch Operations =====

  /**
   * Save multiple notes in a batch
   * @returns Array of results with id, key, and version
   */
  async saveBatch(
    userId: string,
    notes: Array<{ key: string; value: string; tags?: string[] }>,
  ): Promise<Array<{ id: string; key: string; version: number }>> {
    const results: Array<{ id: string; key: string; version: number }> = [];

    for (const n of notes) {
      const result = await this.save({
        userId,
        key: n.key,
        value: n.value,
        tags: n.tags,
      });
      results.push({ id: result.id, key: n.key, version: result.version });
    }

    return results;
  }

  // ===== Key Existence Check =====

  /**
   * Check if a note with the given key exists for a user
   */
  async keyExists(key: string, userId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: note.id })
      .from(note)
      .where(
        and(
          eq(note.key, key),
          eq(note.userId, userId),
          or(eq(note.deleted, false), isNull(note.deleted)),
        ),
      )
      .limit(1);

    return !!row;
  }
}
