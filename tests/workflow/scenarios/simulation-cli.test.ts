import { expect, test } from "@jest/globals";
import { TestUtils } from "../../utils/test-helpers.js";
import type { AgentDirectiveNode, WorkflowGraph } from "@mcp-moira/workflow-engine";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { loadCases, parseCases, runCase, simulateCases } from "../../helpers/simulation-cases.js";

const file = "tests/fixtures/comparison/replies.yaml";
const graphFile = "tests/fixtures/comparison/graph.json";
const suite = loadCases(file);
function fixture(): WorkflowGraph {
  return JSON.parse(readFileSync(graphFile, "utf8"));
}

function compareRetry(graph: WorkflowGraph) {
  const args = [file, "--graph", graphFile, "--case", "retry", "--compare", "/dev/stdin", "--json"];
  const { status, stdout, stderr, error } = spawnSync(
    process.execPath,
    ["--import", "tsx", "tests/simulate.ts", ...args],
    { input: JSON.stringify(graph), encoding: "utf8" },
  );
  if (error) throw error;
  if (!stdout) throw new Error(stderr);
  return { status, results: JSON.parse(stdout).results };
}

function agentNode(graph: WorkflowGraph, id: string) {
  const node = graph.nodes.find((n) => n.id === id);
  if (node?.type !== "agent-directive") throw new Error(`Missing directive: ${id}`);
  return node;
}

test("without a suite or graph the CLI runs the bundled Robust Task cases", () => {
  const output = execFileSync(
    process.execPath,
    ["--import", "tsx", "tests/simulate.ts", "--case", "no-statement", "--json"],
    { encoding: "utf8" },
  );
  expect(JSON.parse(output)).toMatchObject({
    workflow: "robust-task",
    results: [{ id: "no-statement", passed: true }],
  });
});

test("comparison reports rendered handoff and notice changes without flagging the generated intake ID", () => {
  const graph = fixture();
  agentNode(graph, "review").directive = "Plan work in {{subject}}";
  const schema = agentNode(graph, "report").inputSchema!;
  if (!Array.isArray(schema.required)) throw new Error("Missing delivery requirements");
  schema.required = schema.required.filter((key) => key !== "summary");
  const notice = graph.nodes.find((n) => n.id === "announce");
  if (notice?.type !== "user-notification") throw new Error("Missing completion notice");
  notice.message = "Still open — {{summary}}";

  const { status, results } = compareRetry(graph);
  expect(status).toBe(0);
  expect(results).toMatchObject([
    {
      id: "retry",
      passed: true,
      before: { passed: true },
      after: { passed: true },
      differences: [
        {
          kind: "request",
          before: { nodeId: "review" },
          after: { directive: "Plan work in draft" },
        },
        {
          kind: "schema",
          before: {
            nodeId: "report",
            schema: { required: expect.arrayContaining(["summary"]) },
          },
          after: { schema: { required: expect.not.arrayContaining(["summary"]) } },
        },
        {
          kind: "notification",
          before: {
            nodeId: "announce",
            text: expect.stringContaining("Completed with open items"),
          },
          after: {
            text: "Still open — Missing rows",
          },
        },
      ],
    },
  ]);
});

test("a different exit to the same target cannot hide a later missing rejection", () => {
  const graph = fixture();
  const intake = agentNode(graph, "open");
  intake.connections.interactive = intake.connections.success;
  intake.cases = [
    ...(intake.cases ?? []),
    {
      when: { operator: "eq", left: { contextPath: "mode" }, right: "interactive" },
      output: "interactive",
    },
  ];
  delete agentNode(graph, "report").inputSchema?.allOf;

  const { status, results } = compareRetry(graph);
  expect(status).toBe(1);
  const [result] = results;
  expect(result).toMatchObject({
    id: "retry",
    file: suite.locations.get("retry")!.file,
    passed: false,
    before: { passed: true },
    after: {
      passed: false,
      error: expect.stringContaining("report: expected rejection and retry, got completed"),
    },
  });
  const difference = (kind: string) =>
    result.differences.find((entry: { kind: string }) => entry.kind === kind);
  expect(difference("route")).toMatchObject({
    before: { nodeId: "open", exitKey: "success" },
    after: { nodeId: "open", exitKey: "interactive" },
  });
  expect(difference("schema")).toMatchObject({
    before: {
      nodeId: "report",
      schema: { allOf: [{ properties: { delivery_status: { const: "incomplete" } } }] },
    },
    after: { nodeId: "report" },
  });
  expect(difference("rejection")).toMatchObject({
    before: { rejection: { rule: "const", field: "delivery_status" } },
    after: null,
  });
});

test("group search finds even approvals inside a shared sequence and excludes direct work", () => {
  const output = execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "tests/simulate.ts",
      file,
      "--graph",
      graphFile,
      "--group",
      "basic",
      "--node",
      "review",
      "--json",
    ],
    { encoding: "utf8" },
  );
  const { search, results } = JSON.parse(output);
  expect(search.scanned).toBe(
    suite.cases.filter((c) => suite.locations.get(c.id)?.group === "basic").length,
  );
  const ids = results.map((result: { id: string }) => result.id);
  expect(ids).toContain("retry");
  expect(ids).not.toContain("direct");
  expect(ids).not.toContain("separate");
});

test("an author can stop at an open request but cannot silently skip it", async () => {
  const request = (id: string, target: string): AgentDirectiveNode => ({
    id,
    type: "agent-directive",
    directive: id,
    completionCondition: "Answered",
    connections: { success: target },
  });
  const graph: WorkflowGraph = {
    ...TestUtils.createSimpleWorkflow(),
    nodes: [
      { id: "start", type: "start", connections: { default: "first" } },
      request("first", "second"),
      request("second", "third"),
      request("third", "end"),
      { id: "end", type: "end" },
    ],
  };
  const partial = parseCases(`workflow: requests
cases:
  - id: open
    title: Stop at the second question
    steps: [{ at: first, input: {} }]
    expect: { status: waiting, at: second }
`).cases[0];
  const { coverage, results } = await simulateCases(graph, [partial]);
  expect(results[0].passed).toBe(true);
  expect(coverage.uncoveredBranches).toContainEqual({ nodeId: "second", branch: "success" });
  const skipped = await runCase(graph, {
    ...partial,
    steps: [...partial.steps, { at: "third", input: {} }],
    expect: { status: "completed", variables: {} },
  });
  expect(skipped.passed).toBe(false);
  expect(skipped.error).toContain("second");
});

test("a typo cannot stand in for the required rejection of complete delivery", async () => {
  const example = suite.cases.find((c) => c.id === "retry")!;
  const steps = example.steps.map((step) =>
    "reject" in step && step.reject?.field === "delivery_status" && typeof step.input === "object"
      ? {
          ...step,
          input: { ...step.input, delivery_status: "incomplete", delivery_statuz: "complete" },
        }
      : step,
  );
  const result = await runCase(fixture(), { ...example, steps });
  expect(result.passed).toBe(false);
  expect(result.error).toContain(
    "expected const delivery_status, got additionalProperties delivery_statuz",
  );
});

test("examples reject delivery checks that the persisted adapter would skip", () => {
  expect(() =>
    parseCases(`
workflow: ledger
catalog: examples
cases:
  - id: approve
    title: The reviewer must approve the ledger
    delivery: { gates: [review] }
    checks: [{ notify: request, firstLine: Approve the ledger }]
    steps: [{ at: review, input: {} }]
    expect: { status: completed, variables: {} }
`),
  ).toThrow(/approve.*delivery requires the production catalog/);
});

test("a misspelled reference cannot fall back to an empty answer", () => {
  expect(() =>
    parseCases(`
workflow: decision
cases:
  - id: missing
    title: The intake answer is missing
    steps: [unknown-intake]
    expect: {status: completed, variables: {delivery_status: complete}}
`),
  ).toThrow(/missing.*unknown-intake/);
});

test.each([
  ["{ status: completed }", "variables"],
  ["{ status: waiting }", "at"],
  ["{ status: unknown }", "status"],
])("points the author to the invalid field in %s", (outcome, field) => {
  expect(() =>
    parseCases(`
workflow: ledger
cases:
  - id: invalid
    title: The author needs to know which expectation to correct
    steps: [{ at: check, input: {} }]
    expect: ${outcome}
`),
  ).toThrow(`cases[0].expect.${field}`);
});

test("a repeat numbers only its own input values, including shared answers", () => {
  const result = parseCases(`
workflow: ledger
answers:
  accept: { at: review, input: { accepted: true } }
sequences:
  match:
    - at: reconcile
      input:
        rows: [{ day: "Day \${index}" }]
    - accept
cases:
  - id: two-days
    title: Each day is reviewed before moving on
    steps:
      - repeat: 2
        steps: [match]
      - at: finish
        input: { label: 'Literal \${index}' }
    expect: { status: completed, variables: { accepted: true } }
`);
  expect(result.cases[0].steps).toEqual([
    { at: "reconcile", input: { rows: [{ day: "Day 1" }] } },
    { at: "review", input: { accepted: true } },
    { at: "reconcile", input: { rows: [{ day: "Day 2" }] } },
    { at: "review", input: { accepted: true } },
    { at: "finish", input: { label: "Literal ${index}" } },
  ]);
});

test.each([
  ["[again]", /Cyclic/],
  ["[{repeat: 251, steps: [done, done]}]", /500 steps/],
  ["[{repeat: 2, steps: [nested]}]", /Nested repetitions/],
] as const)("refuses unsafe expansion of %s", (sequence, reason) => {
  expect(() =>
    parseCases(`
workflow: ledger
answers:
  done: { at: check, input: {} }
sequences:
  again: ${sequence}
  nested: [{ repeat: 2, steps: [done] }]
cases:
  - id: invalid
    title: A shared sequence cannot bypass the limit
    steps: [again]
    expect: { status: completed, variables: {} }
`),
  ).toThrow(reason);
});
