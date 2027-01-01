import { describe, expect, test } from "@jest/globals";
import type { WorkflowGraph } from "@mcp-moira/workflow-engine";
import { internalValues, prepareNotifications } from "../../helpers/notification-scenario.js";
import { loadCases, runCase } from "../../helpers/simulation-cases.js";
import { TestUtils } from "../../utils/test-helpers.js";

const graph: WorkflowGraph = {
  ...TestUtils.createSimpleWorkflow(),
  variableRegistry: {
    selected_option: { type: "string", description: "Choice", enum: ["defer_choice", "accept"] },
  },
  nodes: [
    { type: "start", id: "start", connections: { default: "choose" } },
    {
      type: "agent-directive",
      id: "choose",
      directive: "Choose an option",
      completionCondition: "An option is recorded",
      inputSchema: {
        type: "object",
        globalInputs: ["selected_option"],
        required: ["selected_option"],
      },
      connections: { success: "send-summary" },
    },
    {
      type: "user-notification",
      id: "send-summary",
      message: "Decision recorded",
      connections: { default: "end" },
    },
    { type: "end", id: "end" },
  ],
};

describe("the internal-value scan", () => {
  test.each([
    [
      "a workspace path in a completion line",
      "Sample finished (complete).\n\nAll steps done.\n\nDetails: final/delivery.md",
      "path final/delivery.md",
    ],
    ["template syntax left in the text", "Plan: {{selected_option}}", "template syntax"],
    ["the undefined placeholder", "Result: [[UNDEFINED_VARIABLE]]", "undefined placeholder"],
    ["a node id", "Answer send-summary to continue", "identifier send-summary"],
    ["a registry key", "The selected_option is ready", "identifier selected_option"],
    ["a run-id prefix", "📋 Process: 0d7c5a9e", "run id prefix"],
    ["an absolute path", "Saved to /Users/someone/out", "path /Users/someone/out"],
    [
      "a workspace directory without an extension",
      "Plans live in moira-ws/sample-1234/plans",
      "path moira-ws/sample-1234/plans",
    ],
    ["a raw enum value", "Decision: defer_choice", "identifier defer_choice"],
  ])("finds %s", (_case, text, finding) => {
    expect(internalValues(text, graph)).toContain(finding);
  });

  test("leaves the heading's link, prose and counts alone", () => {
    const text = [
      "[Sample · Reconcile the ledger](https://moira.example/executions/0d7c5a9e-2f4b-4c1d-9a8e-3b6f1c2d4e5f)",
      "The plan is approved and 2/3 steps are done.",
      "📝 2/3\n✓ 1. Parse the ledger\n✓ 2. Match entries\n▶ 3. Write the report",
      "Keep and/or drop the draft; 1/2 of the rows and 26/09/2026 stay as written.",
    ].join("\n\n");
    expect(internalValues(text, graph)).toEqual([]);
  });
});

test("the persisted adapter stops on an unexpected rejection", async () => {
  const example = loadCases("tests/fixtures/notification-adapter.yaml").cases[0];
  expect((await runCase(graph, example)).passed).toBe(true);
  const run = await prepareNotifications(graph);
  const accepted = await run(example);
  expect(accepted.notifications.map((message) => message.nodeId)).toEqual(["send-summary"]);
  // An expected rejection is skipped by the persisted adapter. Submit an unmarked
  // invalid answer to exercise the actual refusal of the presented attempt.
  const steps = example.steps.map((s) => ("input" in s ? { ...s, input: {} } : s));
  await expect(run({ ...example, steps })).rejects.toThrow(/The answer for choose was rejected/u);
});
