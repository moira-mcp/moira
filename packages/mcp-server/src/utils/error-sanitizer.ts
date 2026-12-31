/**
 * Error Sanitization for MCP Server
 * Prevents sensitive information from leaking to MCP clients
 *
 * Security issue #276: Sensitive error messages leak to frontend
 */

/**
 * Patterns that indicate sensitive information in error messages
 */
// Repeated calls must classify the same input independently. Keep these expressions stateless.
const SENSITIVE_PATTERNS = [
  // Environment variables
  /\b[A-Z][A-Z0-9_]*_KEY\b/i,
  /\b[A-Z][A-Z0-9_]*_SECRET\b/i,
  /\b[A-Z][A-Z0-9_]*_TOKEN\b/i,
  /\b[A-Z][A-Z0-9_]*_PASSWORD\b/i,
  /environment variable/i,
  /process\.env/i,

  // File system paths
  /\/Users\/[^/\s]+/i,
  /\/home\/[^/\s]+/i,
  /C:\\Users\\[^\\]+/i,
  /\/var\/[^/\s]+/i,
  /\/etc\/[^/\s]+/i,
  /\/opt\/[^/\s]+/i,

  // Database details
  /SQLITE_ERROR/i,
  /ENOENT/i,
  /EACCES/i,
  /EPERM/i,
  /table\s+['"`]?\w+['"`]?\s+(not found|doesn't exist)/i,
  /no such table/i,
  /no such column/i,

  // Internal service names and ports
  /localhost:\d+/i,
  /127\.0\.0\.1:\d+/i,

  // Stack trace indicators
  /at\s+[\w.]+\s+\([^)]+:\d+:\d+\)/,
  /^\s+at\s+/m,

  // Module internals
  /node_modules/i,
];

/**
 * Check if an error message contains sensitive information
 */
function containsSensitiveInfo(message: string): boolean {
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Sanitize an error message for MCP client response
 * Returns generic message if sensitive info is detected
 */
export function sanitizeMcpError(error: Error | unknown): string {
  let message: string;

  if (error instanceof Error) {
    message = error.message;
  } else if (typeof error === "string") {
    message = error;
  } else {
    return "An error occurred";
  }

  // Check for sensitive information
  if (containsSensitiveInfo(message)) {
    return "Internal server error";
  }

  // Very long messages often contain stack traces
  if (message.length > 500) {
    return "Internal server error";
  }

  return message;
}
