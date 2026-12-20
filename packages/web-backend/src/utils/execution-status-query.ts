import { executionStatusFilter } from "@mcp-moira/shared";
import { createApiError } from "../middleware/error-middleware.js";

/** HTTP lists include every status by default and let callers select stopped runs separately. */
export function parseExecutionStatusQuery(value: unknown) {
  if (value === undefined || value === "") return {};
  if (typeof value !== "string") throw createApiError.badRequest("Invalid status");

  const values = value.split(",");
  const statuses = values.filter(
    (s) =>
      s === "running" || s === "waiting" || s === "completed" || s === "failed" || s === "locked",
  );
  const includeStopped = values.includes("stopped");
  if (!statuses.length && !includeStopped) return {};
  return { ...executionStatusFilter(statuses), includeStopped };
}
