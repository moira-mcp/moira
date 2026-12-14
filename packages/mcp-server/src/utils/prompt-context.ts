/**
 * Prompt Context Extraction Utilities
 * Functions for extracting agent/model identifiers from MCP requests
 * Used for hierarchical prompt override resolution (Issue #398)
 */

import type { Request } from "express";
import type { McpPromptContext } from "@mcp-moira/shared";

// ============================================
// Agent Pattern Matching
// ============================================

/**
 * Agent identifier mapping from OAuth application names
 * Keys are matched case-insensitively against application name patterns
 */
export const AGENT_PATTERNS: Array<{ pattern: RegExp; agent: string }> = [
  { pattern: /^claude\s*(code|desktop)?$/i, agent: "claude" },
  { pattern: /^chatgpt$/i, agent: "chatgpt" },
  { pattern: /^openai\b/i, agent: "chatgpt" },
  { pattern: /^gemini$/i, agent: "gemini" },
  { pattern: /^google\s*ai\b/i, agent: "gemini" },
  { pattern: /^cursor$/i, agent: "cursor" },
];

/**
 * Extract agent identifier from OAuth application name
 * Returns null for unknown applications (uses default prompts)
 *
 * @param appName - OAuth application name (e.g., "Claude Code", "ChatGPT")
 * @returns Agent identifier (e.g., "claude", "chatgpt") or null
 */
export function extractAgentFromOAuthApp(appName: string | null | undefined): string | null {
  if (!appName) return null;

  const trimmedName = appName.trim();
  for (const { pattern, agent } of AGENT_PATTERNS) {
    if (pattern.test(trimmedName)) {
      return agent;
    }
  }

  return null; // Unknown app - use default prompts
}

// ============================================
// Model Header Validation
// ============================================

/**
 * Validate and sanitize model identifier from X-Model-Name header
 * Returns null for invalid or missing model identifiers
 *
 * Validation rules:
 * - Max length: 100 characters
 * - Allowed characters: alphanumeric, hyphen, underscore, dot
 * - Whitespace trimmed, lowercased
 *
 * @param modelHeader - Raw X-Model-Name header value
 * @returns Sanitized model identifier or null
 */
export function validateModelHeader(modelHeader: string | null | undefined): string | null {
  if (!modelHeader) return null;

  // Trim whitespace
  const trimmed = modelHeader.trim();

  // Check max length
  if (trimmed.length === 0 || trimmed.length > 100) return null;

  // Validate allowed characters: alphanumeric, hyphen, underscore, dot
  const validPattern = /^[a-zA-Z0-9._-]+$/;
  if (!validPattern.test(trimmed)) return null;

  // Lowercase for consistency
  return trimmed.toLowerCase();
}

/** Choose presentation settings from the admitted client and the optional model hint. */
export function extractPromptContext(
  req: Pick<Request, "headers">,
  clientName: string | null,
): McpPromptContext {
  const model = req.headers["x-model-name"];
  return {
    agent: extractAgentFromOAuthApp(clientName),
    model: validateModelHeader(Array.isArray(model) ? model[0] : model),
  };
}
