import { expect, test } from "@jest/globals";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { WorkflowGraph } from "@mcp-moira/workflow-engine";
import { loadCases, runCase } from "../../helpers/simulation-cases.js";

const root = "tests/fixtures/task-identity-earlier";
// Published versions remain separate from the current catalog's coverage.
const snapshots = readdirSync(root)
  .filter((file) => file.endsWith(".yaml"))
  .flatMap((file) => {
    const base = join(root, file.slice(0, -5));
    const definition = base + ".json";
    const graph: WorkflowGraph = JSON.parse(
      readFileSync(existsSync(definition) ? definition : definition + ".fixture", "utf8"),
    );
    return loadCases(base + ".yaml")
      .cases.filter((example) => example.id.startsWith("identity-"))
      .map((example) => ({ file, id: example.id, graph, example }));
  });
test.each(snapshots)("$file reaches the stored boundary for $id", async ({ graph, example }) => {
  const result = await runCase(graph, example);
  expect(result.error).toBeUndefined();
  expect(result.passed).toBe(true);
});
