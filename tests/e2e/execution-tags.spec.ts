import { randomUUID } from "node:crypto";
import { test, expect } from "./fixtures.js";
import { loginAsAdmin } from "./helpers/auth-helper.js";
import { MCP_TEST_WORKFLOWS } from "../fixtures/mcp-workflows.js";
import { MCP_TEST_DATA } from "../fixtures/mcp-test-data.js";
import {
  callMCPTool,
  callMCPToolRaw,
  createAuthenticatedMCPClient,
  deleteOwnedTestWorkflow,
  requireMCPResponseId,
} from "../utils/mcp-auth.js";

test("a browser edit keeps the agent's step valid and rejects a stale tag replacement", async ({
  page,
}) => {
  const { client, cleanup } = await createAuthenticatedMCPClient();
  const project = `Atlas-${randomUUID().slice(0, 8)}`;
  const team = "QA, mobile";
  const { metadata, nodes } = MCP_TEST_WORKFLOWS.SIMPLE_LINEAR.workflow;
  let workflowId: string | undefined;
  try {
    const created = await callMCPTool(client, "workflow", {
      action: "create",
      workflow: { metadata: { ...metadata, name: project }, nodes },
    });
    expect(created.success).toBe(true);
    workflowId = created.workflowId;
    const start = async (tags: string[]) => {
      const prepared = await callMCPToolRaw(client, "execution", {
        action: "prepare",
        workflowId,
        parentExecutionId: "none",
        tags,
      });
      return callMCPToolRaw(client, "execution", {
        action: "execute",
        startAttemptId: requireMCPResponseId(prepared, "Start attempt"),
      });
    };
    const receipt = await start([project, team]);
    const executionId = requireMCPResponseId(receipt, "Process");
    await start([project, "QA"]);
    await start([project + "-next", team]);
    const context = { action: "execution_context", executionId, metadataOnly: true };
    const before = await callMCPTool(client, "execution", context);

    await loginAsAdmin(page);
    await page.goto("/executions?lang=en");
    const input = page.getByTestId("execution-tag-filter");
    await input.fill(project);
    await input.press("Enter");
    const cards = page.getByTestId("execution-card");
    await expect(cards.filter({ hasText: executionId.slice(0, 8) })).toBeVisible();
    await expect(cards).toHaveCount(2);
    const withTeam = cards.filter({ hasText: team });
    const tag = withTeam.getByTestId("execution-filter-by-tag").filter({ hasText: team });
    await tag.press("Enter");
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText(executionId.slice(0, 8));
    await cards.getByRole("button", { name: project, exact: true }).click();
    await expect(page).toHaveURL(new RegExp("/executions/" + executionId));
    const editor = page.getByTestId("execution-tags");
    await page.getByTestId("execution-tags-edit").click();
    const draft = page.getByTestId("execution-tag-input");
    await draft.fill("Review");
    await draft.press("Enter");
    await page.getByTestId("execution-tags-save").click();
    await expect(page.getByTestId("execution-tags-edit")).toBeVisible();
    await expect(editor).toContainText("Review");

    const refused = await callMCPToolRaw(client, "execution", {
      action: "update-tags",
      executionId,
      tags: ["old"],
      expectedRevision: before.revision,
      expectedTagsRevision: before.metadataRevisions.tags,
    });
    expect(refused).toContain("Execution or tags changed");
    const step = {
      action: "step",
      processId: executionId,
      attemptId: requireMCPResponseId(receipt, "Step attempt"),
      input: MCP_TEST_DATA.EXECUTION_INPUTS.STEP1_SIMPLE,
    };
    const next = await callMCPToolRaw(client, "execution", step);
    expect(requireMCPResponseId(next, "Step attempt")).not.toBe(step.attemptId);
    expect(await callMCPToolRaw(client, "execution", step)).toBe(next);
    expect(await callMCPTool(client, "execution", context)).toMatchObject({
      currentNodeId: "step2",
      tags: [project, team, "Review"],
      revision: before.revision + 1,
    });
  } finally {
    try {
      if (workflowId) await deleteOwnedTestWorkflow(client, workflowId);
    } finally {
      await cleanup();
    }
  }
});
