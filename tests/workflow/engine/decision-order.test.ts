import { expect, test } from "@jest/globals";
import type { WorkflowGraph } from "@mcp-moira/workflow-engine";
import { loadCases, parseCases, runCase } from "../../helpers/simulation-cases.js";
import { TestUtils } from "../../utils/test-helpers.js";

function decision(recordFirst: boolean, message = "Decision recorded"): WorkflowGraph {
  return {
    ...TestUtils.createSimpleWorkflow(),
    variableRegistry: {
      decision: { type: "string", description: "Recorded choice", default: "pending" },
    },
    nodes: [
      { type: "start", id: "start", connections: { default: "ask" } },
      {
        type: "agent-directive",
        id: "ask",
        directive: "Decide",
        completionCondition: "Settled",
        connections: { success: recordFirst ? "record" : "inform" },
      },
      {
        type: "expression",
        id: "record",
        expressions: ['decision = "allowed"'],
        connections: { default: recordFirst ? "inform" : "end" },
      },
      {
        type: "user-notification",
        id: "inform",
        message,
        connections: { default: recordFirst ? "end" : "record" },
      },
      { type: "end", id: "end" },
    ],
  };
}

test("a decision made after the notice cannot satisfy a pre-notice checkpoint", async () => {
  const example = parseCases(`workflow: decision
cases:
  - id: record-before-notice
    title: Record the decision before notifying
    steps: [{at: ask, input: {}}, {notify: inform}]
    checks:
      - from: ask
        before: inform
        changedTo: {decision: allowed}
    expect: {status: completed, at: end, variables: {decision: allowed}}`).cases[0];
  const timely = await runCase(decision(true), example);
  const late = await runCase(decision(false), example);
  expect(timely.passed).toBe(true);
  expect(late.outcome).toEqual(timely.outcome);
  expect(late.error).toContain("Changes from ask before inform.decision is missing");
});

test.each(["start", "ask"])(
  "a default and an equal assignment cannot prove a change from %s",
  async (from) => {
    const example = parseCases(`workflow: decision
cases:
  - id: default-unchanged
    title: Require a transition before informing
    steps: [{at: ask, input: {}}, {notify: inform}]
    checks: [{from: ${from}, before: inform, changedTo: {decision: allowed}}]
    expect: {status: completed, at: end, variables: {decision: allowed}}`).cases[0];
    const graph = decision(true);
    graph.variableRegistry!.decision.default = "allowed";
    const result = await runCase(graph, example);
    expect(result.error).toContain(`Changes from ${from} before inform.decision is missing`);
    expect((await runCase(decision(true), example)).passed).toBe(true);
  },
);

test.each([
  ["decision", "Decision", "Scope changed"],
  ["decision-fr", "Décision", "Périmètre modifié"],
])(
  "%s checks the explanation exactly once in the selected language",
  async (suite, heading, reason) => {
    const example = loadCases(`tests/fixtures/${suite}.yaml`).cases[0];
    const valid = `${heading}\n${reason}`;
    expect((await runCase(decision(true, valid), example)).passed).toBe(true);
    for (const text of [heading, `${valid}\n${reason}`]) {
      const result = await runCase(decision(true, text), example);
      expect(result.error).toContain(`Notice inform: expected exactly one "${reason}"`);
    }
  },
);

test("a repeated request can keep its wording even when the recorded choice changes", async () => {
  const graph: WorkflowGraph = {
    ...TestUtils.createSimpleWorkflow(),
    variableRegistry: { choice: { type: "string", description: "Choice", default: "" } },
    nodes: [
      { type: "start", id: "start", connections: { default: "ask" } },
      {
        type: "agent-directive",
        id: "ask",
        directive: "Choose again or stop",
        completionCondition: "Chosen",
        inputSchema: {
          type: "object",
          globalInputs: ["choice"],
          properties: { reason: { type: "string" } },
        },
        cases: [
          {
            when: { operator: "eq", left: { contextPath: "choice" }, right: "again" },
            output: "retry",
          },
        ],
        connections: { retry: "ask", success: "end" },
      },
      { type: "end", id: "end" },
    ],
  };
  const example = (prior: number, visit = 2) =>
    parseCases(`workflow: repeat
cases:
  - id: second
    title: Return without displaying the earlier choice
    steps: [{at: ask, input: {choice: again, reason: Earlier explanation}}]
    checks: [{at: ask, visit: ${visit}, sameDirectiveAsVisit: ${prior}, notDirective: [Earlier explanation]}]
    expect: {status: waiting, at: ask, variables: {choice: again}}`).cases[0];
  expect((await runCase(graph, example(1))).passed).toBe(true);
  expect((await runCase(graph, example(1, 3))).error).toContain("No request ask at visit 3");
  for (const prior of [2, 3]) {
    expect((await runCase(graph, example(prior))).error).toContain("expected an earlier visit");
  }
  const question = graph.nodes[1];
  if (question.type !== "agent-directive") throw new Error("Missing question");
  question.directive = "Choose again or stop {{choice}}";
  expect((await runCase(graph, example(1))).error).toContain("directive differs from visit 1");
});
