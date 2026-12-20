import { expect, test } from "@jest/globals";
import { readFileSync } from "node:fs";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { parseCases, runCase, simulateCases } from "../../helpers/simulation-cases.js";

const suite = parseCases(readFileSync("tests/workflow/cases/robust-task.yaml", "utf8"));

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
