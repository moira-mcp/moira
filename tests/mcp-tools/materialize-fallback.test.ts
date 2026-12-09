/**
 * MCP E2E Tests — materialize delivery fallback
 *
 * Exercises the path a host without a shell must use: the files arrive inside the tool response
 * over a real MCP client instead of through the presented curl command.
 */

import { describe, test, expect, beforeAll, afterAll } from "@jest/globals";
import { execFileSync } from "node:child_process";
import { getTestFetchUrl } from "../utils/test-config.js";
import {
  advanceWorkflowExecution,
  createAuthenticatedMCPClient,
  startWorkflowExecutionState,
} from "../utils/mcp-auth.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

interface TextBlock {
  type: string;
  text: string;
}

async function callForBlocks(
  client: Client,
  args: Record<string, unknown>,
): Promise<{ blocks: TextBlock[]; isError: boolean }> {
  const result = await client.callTool({ name: "execution", arguments: args });
  return {
    blocks: (result.content as TextBlock[]) ?? [],
    isError: result.isError === true,
  };
}

describe("MCP materialize fallback E2E", () => {
  let client: Client;
  let cleanup: () => Promise<void>;
  let execution: Awaited<ReturnType<typeof startWorkflowExecutionState>>;

  beforeAll(async () => {
    const mcpClient = await createAuthenticatedMCPClient();
    client = mcpClient.client;
    cleanup = mcpClient.cleanup;

    // Todo List opens on a materialize node, so the execution is paused exactly where the
    // fallback applies without needing a purpose-built fixture workflow.
    // Todo List notifies; this user has no channel, so the optional notification preflight is
    // skipped as an agent would after the start refusal names the flag.
    execution = await startWorkflowExecutionState(client, "moira/todo-list", {
      skipNotificationCheck: true,
    });
    expect(execution.response).toContain("workflow-guide.md");
    // The deployed image must actually present the fallback, not merely accept the call.
    expect(execution.response).toContain('execution({ action: "materialize"');
  });

  afterAll(async () => {
    await cleanup();
  });

  test("downloads the presented workflow guide without pairing a computer", async () => {
    const path = execution.response.match(/\/api\/public\/executions\/materialize\/[\w-]+/)?.[0];
    if (!path) throw new Error("The current step did not present an archive download");
    const response = await fetch(new URL(path, getTestFetchUrl()));
    expect(response.status).toBe(200);
    const guide = execFileSync("tar", ["-xOf", "-", "workflow-guide.md"], {
      input: Buffer.from(await response.arrayBuffer()),
      encoding: "utf8",
    });
    expect(guide).toContain("# Todo List guide");
  });

  test("delivers the guide body in the response while the node is presented", async () => {
    const { blocks, isError } = await callForBlocks(client, {
      action: "materialize",
      executionId: execution.processId,
    });

    expect(isError).toBe(false);
    // One summary block plus one block per delivered file.
    expect(blocks.length).toBe(2);
    expect(blocks[0]!.text).toContain('- "workflow-guide.md"');

    const fileBlock = blocks[1]!.text;
    expect(fileBlock.startsWith("===== FILE: workflow-guide.md =====\n")).toBe(true);
    // The actual guide content, not an acknowledgement that a file exists.
    expect(fileBlock).toContain("# Todo List guide");
    expect(fileBlock.length).toBeGreaterThan(1000);
  });

  test("refuses once the execution has advanced past the materialize node", async () => {
    await advanceWorkflowExecution(client, execution, {});

    const { blocks } = await callForBlocks(client, {
      action: "materialize",
      executionId: execution.processId,
    });

    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.text).toContain("No materialize delivery is available");
    expect(blocks[0]!.text).not.toContain("# Todo List guide");
  });

  // Ownership scoping is asserted where it is decided rather than a third time here: the grant
  // lookup's user filter in tests/integration/workflow-file-tokens.test.ts, and the resolver's
  // foreign-execution refusal in tests/unit/workflow-engine/materialize-context-delivery.test.ts.

  test("reports the materialize action in the execution tool contract", async () => {
    const tools = await client.listTools();
    const execution = tools.tools.find((tool) => tool.name === "execution");
    expect(execution).toBeDefined();
    const branches = (
      execution!.inputSchema as unknown as {
        anyOf: Array<{ properties: { action: { const: string } }; required: string[] }>;
      }
    ).anyOf;
    expect(
      branches.find((branch) => branch.properties.action.const === "materialize")?.required,
    ).toContain("executionId");
  });
});
