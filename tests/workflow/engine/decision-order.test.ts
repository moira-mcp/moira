import { expect, test } from "@jest/globals";
import type { WorkflowGraph } from "@mcp-moira/workflow-engine";
import { parseCases, runCase } from "../../helpers/simulation-cases.js";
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

test("an exact occurrence count rejects both an omitted and a repeated explanation", async () => {
  const example = parseCases(`workflow: decision
cases:
  - id: explain
    title: Explain the decision once
    steps: [{at: ask, input: {}}, {notify: inform}]
    checks: [{notify: inform, includesOnce: [Scope changed]}]
    expect: {status: completed, at: end, variables: {decision: allowed}}`).cases[0];
  expect((await runCase(decision(true, "Scope changed"), example)).passed).toBe(true);
  for (const text of ["Decision recorded", "Scope changed\nScope changed"]) {
    const result = await runCase(decision(true, text), example);
    expect(result.error).toContain('Notice inform: expected exactly one "Scope changed"');
  }
});
