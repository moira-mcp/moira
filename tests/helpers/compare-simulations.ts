import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { WorkflowGraph } from "@mcp-moira/workflow-engine";
import { calculateCoverage } from "./coverage-calculator.js";
import { runCase, type SimulationCase } from "./simulation-cases.js";

type Run = Awaited<ReturnType<typeof runCase>>;

// Keep separate evidence for each kind. An internal visit inserted near the
// start must not hide a later change in a question, notice or final decision.
function observations(run: Run) {
  const frames = run.frames!;
  const requests = frames.filter((f) => f.status === "waiting");
  return {
    route: run.visits.map(({ nodeId, exitKey, waited }) => ({ nodeId, exitKey, waited })),
    request: requests.map(({ nodeId, directive }) => ({ nodeId, directive })),
    completion: requests.map(({ nodeId, completionCondition }) => ({
      nodeId,
      completionCondition,
    })),
    schema: requests.map(({ nodeId, schema }) => ({ nodeId, schema })),
    notification: frames.flatMap((f) => f.notifications),
    rejection: frames
      .filter((f) => f.status === "rejected")
      .map(({ nodeId, rejection, reason }) => ({ nodeId, rejection, reason })),
    values: run.visits
      .filter((v) => Object.keys(v.changes).length)
      .map(({ nodeId, changes }) => ({ nodeId, changes })),
    outcome: [{ status: run.status, outcome: run.outcome, error: run.error }],
  };
}

function differences(before: Run, after: Run) {
  const left = observations(before);
  const right = observations(after);
  const changes = [];
  for (const kind of Object.keys(left) as Array<keyof typeof left>) {
    const a = left[kind];
    const b = right[kind];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (!isDeepStrictEqual(a[i], b[i])) {
        changes.push({ kind, index: i + 1, before: a[i] ?? null, after: b[i] ?? null });
        break;
      }
    }
  }
  return changes;
}

export async function compareCases(
  baseline: WorkflowGraph,
  candidate: WorkflowGraph,
  examples: SimulationCase[],
  trace: boolean,
  node?: string,
) {
  const beforeRuns = [];
  const afterRuns = [];
  const results = [];
  function summary({ passed, status, outcome, error, frames }: Run) {
    return { passed, status, outcome, error, frames: trace ? frames : undefined };
  }
  for (const example of examples) {
    const id = randomUUID();
    const before = await runCase(baseline, example, true, id);
    const after = await runCase(candidate, example, true, id);
    if (
      node === undefined ||
      before.visitedNodes.includes(node) ||
      after.visitedNodes.includes(node) ||
      !before.passed ||
      !after.passed
    )
      results.push({
        id: example.id,
        title: example.title,
        expectedFields: before.expectedFields,
        passed: before.passed && after.passed,
        before: summary(before),
        after: summary(after),
        differences: differences(before, after),
      });
    // Keep only coverage evidence once each pair has been compared.
    beforeRuns.push({ ...before, frames: undefined });
    afterRuns.push({ ...after, frames: undefined });
  }
  return {
    results,
    coverage: {
      before: calculateCoverage(baseline, beforeRuns),
      after: calculateCoverage(candidate, afterRuns),
    },
  };
}
