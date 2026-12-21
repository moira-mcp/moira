import { randomUUID } from "node:crypto";
import type { WorkflowGraph } from "@mcp-moira/workflow-engine";
import { runCase, type SimulationCase } from "./simulation-cases.js";
import { calculateCoverage } from "./coverage-calculator.js";
import { checkMinimalInputs } from "./minimal-inputs.js";
import { templateRisks } from "./template-paths.js";

/** Only the authored run contributes coverage. A probe can take a different
 * branch without establishing that the resulting behavior is correct. */
export async function auditCases(graph: WorkflowGraph, cases: SimulationCase[]) {
  const results = [];
  for (const example of cases) {
    const executionId = randomUUID();
    const run = await runCase(graph, example, true, executionId);
    const check = await checkMinimalInputs(graph, example, { run, executionId });
    results.push({
      id: run.id,
      title: run.title,
      passed: check.passed,
      errors: check.errors,
      expectedFields: run.expectedFields,
      probes: check.probes,
      visitedNodes: run.visitedNodes,
      visits: run.visits,
    });
  }
  return { results, coverage: calculateCoverage(graph, results), risks: templateRisks(graph) };
}
