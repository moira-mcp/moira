import { expect, test } from "@jest/globals";
import { ConditionBuilder, type WorkflowGraph } from "@mcp-moira/workflow-engine";
import { checkMinimalInputs } from "../../helpers/minimal-inputs.js";
import { parseCases, runCase } from "../../helpers/simulation-cases.js";
import { TestUtils } from "../../utils/test-helpers.js";

function ledger(directive: string): WorkflowGraph {
  return {
    ...TestUtils.createSimpleWorkflow(),
    variableRegistry: {
      receipts: { type: "array", description: "Receipts to review", items: { type: "string" } },
    },
    nodes: [
      { type: "start", id: "start", connections: { default: "opened" } },
      {
        type: "user-notification",
        id: "opened",
        message: "Open",
        connections: { default: "collect" },
      },
      {
        type: "agent-directive",
        id: "collect",
        directive: "Collect receipts",
        completionCondition: "Ready",
        inputSchema: {
          type: "object",
          globalInputs: ["receipts"],
          properties: {
            mode: { type: "string", enum: ["report", "skip"] },
            title: { type: "string" },
            note: { type: "string" },
          },
          required: ["mode"],
          allOf: [
            { if: { properties: { mode: { const: "report" } } }, then: { required: ["title"] } },
          ],
        },
        cases: [{ when: ConditionBuilder.exists("collect.note"), output: "annotated" }],
        connections: { success: "review", annotated: "review" },
      },
      {
        type: "agent-directive",
        id: "review",
        directive,
        completionCondition: "Reviewed",
        connections: { success: "end" },
      },
      { type: "end", id: "end" },
    ],
  };
}

const [example] = parseCases(`
workflow: ledger
cases:
  - id: audit
    title: Prepare a receipt report after correcting a malformed list
    steps:
      - notify: opened
      - at: collect
        input: { mode: report, title: Audit, receipts: "[]" }
        reject: { rule: type, field: receipts, because: A string is not a list }
      - at: collect
        input: { mode: report, title: Audit, receipts: [invoice] }
    expect: { status: waiting, at: review }
`).cases;

test("a valid omission after a retry exposes a missing read, unlike an empty or mistyped list", async () => {
  const graph = ledger("Check {{collect.title}} and {{receipts}}");
  const executionId = "receipt-review";
  const run = await runCase(graph, example, true, executionId);
  expect(run.passed).toBe(true);
  const result = await checkMinimalInputs(graph, example, { run, executionId });
  expect(result.passed).toBe(false);
  expect(result.errors).toEqual([
    expect.stringMatching(/step 3 omit collect.receipts.*review: .*receipts/s),
  ]);
  expect(result.probes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "omit",
        field: "title",
        status: "rejected",
        reason: "required",
      }),
      expect.objectContaining({
        kind: "wrong-type",
        field: "receipts",
        status: "rejected",
        reason: "type",
      }),
      expect.objectContaining({ kind: "empty", field: "receipts", status: "accepted" }),
    ]),
  );
});

test.each(["default", "given", "guard"])(
  "%s keeps the read safe when the global is omitted",
  async (source) => {
    const graph = ledger(
      source === "guard" ? "{{#if receipts}}{{receipts}}{{/if}}" : "{{receipts}}",
    );
    if (source === "default") graph.variableRegistry!.receipts.default = [];
    const given = source === "given" ? { receipts: ["archive"] } : undefined;
    const result = await checkMinimalInputs(graph, { ...example, given });
    expect(result.errors).toEqual([]);
    expect(result.probes).toContainEqual(
      expect.objectContaining({
        kind: "omit",
        field: "receipts",
        status: "accepted",
      }),
    );
  },
);

test("a changed exit to the same target does not count as preserving the original choice", async () => {
  const graph = ledger("Review {{collect.title}}");
  const annotated = structuredClone(example);
  annotated.steps[2] = {
    at: "collect",
    input: { mode: "report", title: "Audit", note: "Late", receipts: [] },
  };
  const result = await checkMinimalInputs(graph, annotated);
  expect(result.errors).toEqual([]);
  expect(result.probes).toContainEqual(
    expect.objectContaining({
      kind: "omit",
      field: "note",
      status: "branch",
      reason: "collect: annotated → success",
    }),
  );
  expect(result.probes).toContainEqual(
    expect.objectContaining({
      kind: "omit",
      field: "receipts",
      status: "accepted",
    }),
  );
});
