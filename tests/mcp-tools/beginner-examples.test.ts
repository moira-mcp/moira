/**
 * The learning examples run end to end through the MCP tools an agent uses — `start` and `step`
 * against the bundled catalog — in both languages: each step hands the agent the flow's own
 * instruction text, in that flow's language, and the answer the agent gives picks the branch.
 */

import { describe, test, expect, beforeAll, afterAll } from "@jest/globals";
import { createAuthenticatedMCPClient, callMCPTool } from "../utils/mcp-auth.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { caseReplies } from "../helpers/case-replies.js";
import { requireMCPResponseId } from "../utils/mcp-auth.js";

/** Run a flow with the given answers, returning the directive text shown before each answer. */
async function run(
  client: Client,
  slug: string,
  caseId: string,
): Promise<{ shown: string[]; last: string }> {
  const preparation = await callMCPTool<string>(client, "execution", {
    action: "prepare",
    parentExecutionId: "none",
    workflowId: "moira/" + slug,
  });
  let response = await callMCPTool<string>(client, "execution", {
    action: "execute",
    startAttemptId: requireMCPResponseId(preparation, "Start attempt"),
  });
  const processId = requireMCPResponseId(response, "Process");
  const shown: string[] = [];
  for (const { input } of caseReplies(slug, caseId, processId).actions) {
    shown.push(response);
    response = await callMCPTool<string>(client, "execution", {
      action: "step",
      processId,
      attemptId: requireMCPResponseId(response, "Step attempt"),
      input,
    });
  }
  return { shown, last: response };
}

describe("learning examples over MCP", () => {
  let client: Client;
  let cleanup: () => Promise<void>;

  beforeAll(async () => {
    ({ client, cleanup } = await createAuthenticatedMCPClient());
  });

  afterAll(async () => {
    await cleanup();
  });

  test("Example 1 runs its four steps in order and completes", async () => {
    const { shown, last } = await run(client, "example-simple-steps", "rename-file");
    expect(shown[0]).toContain("restate the task in one sentence");
    expect(shown[3]).toContain("what you did and how you checked it");
    expect(last).toContain("Workflow completed");
  });

  test("Example 2 in Russian takes the 'no' branch and says what is missing", async () => {
    const { shown, last } = await run(client, "example-one-choice-ru", "missing-figures");
    expect(shown[1]).toContain("Проверьте результат по запросу");
    expect(shown[2]).toContain("чего не хватает и почему");
    expect(last).toContain("Workflow completed");
  });

  test("Example 3 sends a bug down its own path", async () => {
    const { shown, last } = await run(client, "example-several-paths", "bug");
    expect(shown[1]).toContain("Reproduce the bug");
    expect(last).toContain("Workflow completed");
  });
});
