/** Browser-safe rules shared by note and execution tags. */
export const MAX_TAG_LENGTH = 50;
export const MIN_TAG_LENGTH = 1;
export const MAX_EXECUTION_TAGS = 10;

export function validateTag(tag: string): { valid: boolean; error?: string } {
  if (!tag || typeof tag !== "string") {
    return { valid: false, error: "Tag is required" };
  }
  const trimmed = tag.trim();
  if (trimmed.length < MIN_TAG_LENGTH) {
    return { valid: false, error: `Tag must be at least ${MIN_TAG_LENGTH} character` };
  }
  if (trimmed.length > MAX_TAG_LENGTH) {
    return { valid: false, error: `Tag must be at most ${MAX_TAG_LENGTH} characters` };
  }
  return { valid: true };
}

/** Keep tags on one line and reject unpaired surrogates before SQLite or URL encoding. */
export function isExecutionTag(value: unknown): value is string {
  return (
    typeof value === "string" &&
    validateTag(value).valid &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)
  );
}
