import { randomUUID } from "node:crypto";
import { ConflictError, ValidationError } from "../errors/app-error.js";
import { metadataRevision } from "../utils/metadata-revision.js";
import { isExecutionTag, MAX_EXECUTION_TAGS, MAX_TAG_LENGTH } from "./tag-limits.js";

export interface ExecutionTagsMutationResult {
  executionId: string;
  tags: string[];
  revision: number;
  tagsRevision: string;
  changed: boolean;
}

/** Both saved and selected tags use exact, case-sensitive membership. */
export function normalizeExecutionTags(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_EXECUTION_TAGS) {
    throw new ValidationError(`Provide an array of at most ${MAX_EXECUTION_TAGS} tags`);
  }
  const tags = new Set<string>();
  for (const item of value) {
    if (!isExecutionTag(item)) {
      throw new ValidationError(
        `Use a single line of 1–${MAX_TAG_LENGTH} UTF-16 code units per tag after trimming. Remove Unicode control and formatting characters.`,
      );
    }
    tags.add(item.trim());
  }
  return [...tags];
}

/** A malformed optional field must not prevent the owner from opening a run. */
export function parseExecutionTags(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    return normalizeExecutionTags(JSON.parse(value));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ValidationError) return [];
    throw error;
  }
}

/** A change ID distinguishes an intervening edit that restored the same set. */
export function executionTagsRevision(tags: string[] = [], changeId: string | null = null): string {
  return metadataRevision({ tags, changeId });
}

/** Both stores call this with the current row inside their write boundary. */
export function prepareExecutionTagsUpdate(
  current: {
    executionId: string;
    userId: string;
    revision: number;
    tags?: string[];
    tagsChangeId?: string | null;
  },
  userId: string,
  expectedRevision: number,
  expectedTagsRevision: string,
  tags: string[],
): { result: ExecutionTagsMutationResult; tagsChangeId: string | null } {
  if (current.userId !== userId) {
    throw new ValidationError("Execution must belong to the authenticated user");
  }
  const previous = current.tags ?? [];
  const revision = executionTagsRevision(previous, current.tagsChangeId);
  if (current.revision !== expectedRevision || revision !== expectedTagsRevision) {
    throw new ConflictError("Execution or tags changed. Reload before changing tags.");
  }
  const next = normalizeExecutionTags(tags);
  const changed = next.length !== previous.length || next.some((tag) => !previous.includes(tag));
  const tagsChangeId = changed ? randomUUID() : (current.tagsChangeId ?? null);
  return {
    tagsChangeId,
    result: {
      executionId: current.executionId,
      revision: current.revision,
      tags: changed ? next : [...previous],
      tagsRevision: changed ? executionTagsRevision(next, tagsChangeId) : revision,
      changed,
    },
  };
}
