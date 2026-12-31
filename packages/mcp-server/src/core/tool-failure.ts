import { isOperationalError, normalizeError } from "@mcp-moira/shared";
import {
  getRequestContext,
  runWithContext,
  updateContext,
} from "@mcp-moira/shared/logging/context";
import type { ServiceLogger } from "@mcp-moira/shared/logging/logger";
import { sanitizeMcpError } from "../utils/error-sanitizer.js";

export type ToolLogger = Pick<ServiceLogger, "error" | "warn">;

/** Keep the original failure at the server boundary, without attaching request arguments. */
export function logToolFailure(logger: ToolLogger, tool: string, error: unknown, message: string) {
  const level = isOperationalError(normalizeError(error)) ? "warn" : "error";
  const request = getRequestContext();
  const record = () => logger[level](message, error, { tool });
  if (request) {
    runWithContext(request, () => {
      updateContext({ operation: request.operation });
      record();
    });
  } else record();
}

export function toolFailure(logger: ToolLogger, tool: string, error: unknown) {
  logToolFailure(logger, tool, error, "MCP tool failed");
  return {
    content: [{ type: "text" as const, text: `Error: ${sanitizeMcpError(error)}` }],
    isError: true,
  };
}
