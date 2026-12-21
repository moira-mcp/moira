import { randomUUID } from "node:crypto";
import {
  getNodeOutputScope,
  IsolatedValidation,
  SchemaValidator,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { runCase, substitute, type SimulationCase } from "./simulation-cases.js";

type Run = Awaited<ReturnType<typeof runCase>>;
type Step = SimulationCase["steps"][number];
type Answer = Extract<Step, { input: unknown }>;
type Change = {
  step: number;
  at: string;
  field: string;
  kind: "omit" | "empty" | "wrong-type";
};
type Probe = Change & {
  status: "accepted" | "rejected" | "branch" | "failed";
  reason?: string;
};

function changeAnswer(answer: Answer, { kind, field }: Change): Answer {
  const original = answer.input;
  if (!original || typeof original !== "object" || Array.isArray(original))
    throw new Error(`Expected an object answer at ${answer.at}`);
  const input = { ...original };
  if (kind === "omit") delete input[field];
  else input[field] = kind === "empty" ? [] : "[]";
  return { ...answer, input };
}

// One frame per action, including teleports and refusals. Notices are
// expectations within a frame. A refusal doesn't present the schema again.
function* answers(example: SimulationCase, run: Run) {
  const frames = run.frames!;
  let frame = 0;
  let request = frames[0];
  for (const [index, action] of example.steps.entries()) {
    if ("notify" in action) continue;
    const before = frames[frame++];
    if (before.status === "waiting") request = before;
    if ("input" in action && !action.reject && request.schema)
      yield { step: index + 1, action, schema: request.schema, variables: before.variables };
  }
}

// A different actual exit, including one with the same target, is a different
// decision. A stopped handler or rejected answer has no exit of its own.
function changedExit(before: Run, after: Run) {
  for (const [i, visit] of after.visits.entries()) {
    const earlier = before.visits[i];
    if (!earlier || earlier.nodeId !== visit.nodeId) break;
    if (earlier.exitKey !== visit.exitKey) {
      if (earlier.exitKey && visit.exitKey)
        return `${visit.nodeId}: ${earlier.exitKey} → ${visit.exitKey}`;
      break;
    }
  }
}

/** Exercise smaller answers to an already specified case. The optional
 * baseline is its successful or failed traced run with the same synthetic ID. */
export async function checkMinimalInputs(
  graph: WorkflowGraph,
  example: SimulationCase,
  baseline?: { run: Run; executionId: string },
) {
  const executionId = baseline?.executionId ?? randomUUID();
  const run = baseline?.run ?? (await runCase(graph, example, true, executionId));
  const probes: Probe[] = [];
  const errors: string[] = [];
  const result = () => ({ id: example.id, passed: errors.length === 0, errors, probes });
  if (!run.passed || !run.frames || run.id !== example.id) {
    errors.push(run.error ?? "Expected a traced run of this case");
    return result();
  }

  // Minimize ordinary data with the author's choices held fixed. Probe
  // optional choices separately so a false guard cannot hide a missing read.
  const data: Change[] = [];
  const choices: Change[] = [];
  const empty: Change[] = [];
  const validation = new IsolatedValidation();
  const schemas = new Map<string, Record<string, unknown>>();
  const expected = new Set(run.expectedFields);
  // An end node also exposes globals inside its collected output. Removing
  // one of these inputs would invalidate the author's own example.
  for (const node of graph.nodes) {
    if (node.type !== "end") continue;
    const output = example.expect.variables?.[node.id];
    if (output && typeof output === "object" && !Array.isArray(output)) {
      for (const key of Object.keys(output)) expected.add(key);
    }
  }
  for (const { step, action, schema, variables } of answers(example, run)) {
    const { at } = action;
    const input = substitute(action.input, "${executionId}", executionId);
    if (!input || typeof input !== "object" || Array.isArray(input)) continue;
    const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
    if (!properties) continue;
    const strict = schemas.get(at) ?? SchemaValidator.enforceStrictSchema(schema);
    schemas.set(at, strict);
    const node = graph.nodes.find((n) => n.id === at)!;
    const { globalInputs } = getNodeOutputScope(node);
    const context =
      node.type === "teleport"
        ? variables
        : { ...variables, executionId, workflowId: graph.id ?? "simulation" };
    const reduced = new Map<Change[], Answer>();
    for (const [field, property] of Object.entries(properties)) {
      const candidate = (kind: Change["kind"], batch?: Change[]) => {
        const change = { step, at, field, kind };
        const next = changeAnswer((batch && reduced.get(batch)) ?? { ...action, input }, change);
        const check = validation.run(() => SchemaValidator.validate(next.input, strict, context));
        if (validation.rejection) {
          probes.push({ ...change, status: "rejected", reason: validation.rejection.rule });
        } else if (!check.isValid) {
          const reason = `Step ${step} ${at}.${field}: ${check.errors?.[0]}`;
          probes.push({ ...change, status: "failed", reason });
          errors.push(reason);
        } else if (!batch) {
          const reason = `Step ${step} ${at}.${field}: accepted a string instead of an array`;
          probes.push({ ...change, status: "failed", reason });
          errors.push(reason);
        } else {
          reduced.set(batch, next);
          batch.push(change);
        }
      };
      const value = input[field];
      if (property.type === "array" && Array.isArray(value)) candidate("wrong-type");
      // Don't erase the very data the author explicitly checks. A local
      // answer and an unrelated global with the same name are independent.
      if (expected.has(at) || (globalInputs.has(field) && expected.has(field))) continue;
      if (property.type === "array" && (!Array.isArray(value) || value.length))
        candidate("empty", empty);
      if (!Object.hasOwn(input, field)) continue;
      if (Array.isArray(schema.required) && schema.required.includes(field)) continue;
      candidate("omit", property.enum || property.type === "boolean" ? choices : data);
    }
  }

  async function replay(changes: Change[]): Promise<void> {
    if (!changes.length) return;
    const steps = [...example.steps];
    for (const change of changes) {
      const step = steps[change.step - 1];
      if (!("input" in step)) throw new Error(`Expected an answer at ${change.at}`);
      steps[change.step - 1] = changeAnswer(step, change);
    }
    // The original trace must satisfy every checkpoint. An omission probe changes
    // the input deliberately, so do not demand the original intermediate text or values.
    const trial = await runCase(
      graph,
      { ...example, steps, checks: undefined },
      false,
      executionId,
    );
    const branch = changedExit(run, trial);
    if (trial.status !== "stopped" && branch && changes.length > 1) {
      // Keep exercising later answers even if an earlier omission changed
      // the question. Split disjoint sets, never enumerate combinations.
      const middle = Math.floor(changes.length / 2);
      await replay(changes.slice(0, middle));
      await replay(changes.slice(middle));
      return;
    }
    if (trial.status !== "stopped" && branch) {
      probes.push({ ...changes[0], status: "branch", reason: branch });
    } else if (trial.passed) {
      for (const change of changes) probes.push({ ...change, status: "accepted" });
    } else {
      const labels = changes.map((c) => `step ${c.step} ${c.kind} ${c.at}.${c.field}`);
      errors.push(`${labels.join(", ")}: ${trial.error}`);
      for (const change of changes)
        probes.push({ ...change, status: "failed", reason: trial.error });
    }
  }
  await replay(data);
  await replay(choices);
  await replay(empty);
  return result();
}
