import { expect, test } from "@jest/globals";
import { execFileSync } from "node:child_process";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { loadCases, parseCases, runCase, simulateCases } from "../../helpers/simulation-cases.js";

const suite = loadCases("tests/workflow/cases/robust-task.yaml");

test("group search finds even approvals inside a shared sequence and excludes autonomous work", () => {
  const output = execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "tests/simulate.ts",
      "--group",
      "basic",
      "--node",
      "approve-plan",
      "--json",
    ],
    { encoding: "utf8" },
  );
  const { search, results } = JSON.parse(output);
  expect(search.scanned).toBe(
    suite.cases.filter((c) => suite.locations.get(c.id)?.group === "basic").length,
  );
  const ids = results.map((result: { id: string }) => result.id);
  expect(ids).toContain("late-discrepancy");
  expect(ids).not.toContain("autonomous");
  expect(ids).not.toContain("replan-after-close");
});

test("Robust Task examples satisfy their contracts and traverse every node and exit", async () => {
  expect(suite.workflow).toBe("robust-task");
  const { results, coverage } = await simulateCases(catalogGraph(suite.workflow), suite.cases);
  expect(results.filter((r) => !r.passed).map(({ id, error }) => ({ id, error }))).toEqual([]);
  expect(coverage.unvisitedNodes).toEqual([]);
  expect(coverage.uncoveredBranches).toEqual([]);
});

test("an author can stop at an open request but cannot silently skip it", async () => {
  const graph = catalogGraph(suite.workflow);
  const example = suite.cases.find((c) => c.id === "interactive")!;
  const partial = {
    ...example,
    steps: example.steps.slice(0, 1),
    expect: { status: "waiting" as const, at: "materialize-workflow-guide" },
  };
  const { coverage, results } = await simulateCases(graph, [partial]);
  expect(results[0].passed).toBe(true);
  expect(coverage.uncoveredBranches).toContainEqual({
    nodeId: "materialize-workflow-guide",
    branch: "success",
  });
  const skipped = await runCase(graph, {
    ...example,
    steps: [...partial.steps, ...example.steps.slice(2)],
  });
  expect(skipped.passed).toBe(false);
  expect(skipped.error).toContain("materialize-workflow-guide");
});

test("a typo cannot stand in for the required rejection of complete delivery", async () => {
  const example = suite.cases.find((c) => c.id === "no-statement")!;
  const steps = example.steps.map((step) =>
    "reject" in step && step.reject?.field === "delivery_status" && typeof step.input === "object"
      ? {
          ...step,
          input: { ...step.input, delivery_status: "incomplete", delivery_statuz: "complete" },
        }
      : step,
  );
  const result = await runCase(catalogGraph(suite.workflow), { ...example, steps });
  expect(result.passed).toBe(false);
  expect(result.error).toContain(
    "expected const delivery_status, got additionalProperties delivery_statuz",
  );
});

test("a misspelled reference cannot fall back to an empty answer", () => {
  expect(() =>
    parseCases(`
workflow: robust-task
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
