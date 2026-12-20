import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import {
  GraphSimulation,
  type SimulationFrame,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { calculateCoverage } from "./coverage-calculator.js";

const name = z.string().regex(/\S/);
const fields = z.record(z.string(), z.json());
const reject = z.strictObject({ rule: name, field: name.optional(), because: name }).optional();
const answer = z.strictObject({ at: name, input: z.json(), reject });
const step = z.union([
  name,
  answer,
  z.strictObject({ answer: name, with: fields, reject }),
  z.strictObject({ at: name, teleportTo: name }),
  z.strictObject({ notify: name }),
]);
const steps = z.array(step).min(1);
const suite = z.strictObject({
  workflow: name,
  answers: z.record(name, answer).default({}),
  sequences: z.record(name, steps).default({}),
  cases: z
    .array(
      z.strictObject({
        id: name,
        title: name,
        given: fields.optional(),
        steps,
        expect: z.discriminatedUnion("status", [
          z.strictObject({ status: z.literal("completed"), variables: fields }),
          z.strictObject({ status: z.literal("waiting"), at: name, variables: fields.optional() }),
        ]),
      }),
    )
    .min(1),
});

type Step = Exclude<z.infer<typeof step>, string | { answer: string }>;

export function parseCases(source: string) {
  const parsed = suite.safeParse(parse(source, { maxAliasCount: 100 }));
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  const { workflow, answers, sequences, cases } = parsed.data;
  const ids = new Set<string>();
  const responses = new Map(Object.entries(answers));
  const groups = new Map(Object.entries(sequences));
  for (const key of groups.keys()) {
    if (responses.has(key)) throw new Error(`Ambiguous answer and sequence: ${key}`);
  }

  function expand(item: z.infer<typeof step>, path: string[], output: Step[]) {
    const fail = (message: string): never => {
      throw new Error(`${path.join(" → ")}: ${message}`);
    };
    if (output.length >= 500) fail("More than 500 steps after expanding sequences");
    if (typeof item === "string") {
      const response = responses.get(item);
      if (response) {
        output.push(response);
        return;
      }
      const group = groups.get(item) ?? fail(`Unknown answer or sequence "${item}"`);
      if (path.includes(item) || path.length > 20)
        fail(`Cyclic or too deeply nested sequence "${item}"`);
      for (const child of group) expand(child, [...path, item], output);
    } else if ("answer" in item) {
      const base = responses.get(item.answer) ?? fail(`Unknown answer "${item.answer}"`);
      const input = fields.safeParse(base.input);
      if (!input.success) fail(`Cannot override a non-object answer "${item.answer}"`);
      output.push({
        at: base.at,
        input: { ...input.data, ...item.with },
        reject: item.reject ?? base.reject,
      });
    } else {
      output.push(item);
    }
  }

  return {
    workflow,
    cases: cases.map((c) => {
      if (ids.has(c.id)) throw new Error(`Duplicate case id: ${c.id}`);
      ids.add(c.id);
      const actions: Step[] = [];
      for (const item of c.steps) expand(item, [`case ${c.id}`], actions);
      return { ...c, steps: actions };
    }),
  };
}

export type SimulationCase = ReturnType<typeof parseCases>["cases"][number];
export type CaseFrame = SimulationFrame & { expectedRejection?: string };

// Consume only declared answers and compare every notice in order. Neither the answer
// nor the expected outcome is chosen from the graph's connections.
export async function runCase(graph: WorkflowGraph, example: SimulationCase, trace = false) {
  const simulation = new GraphSimulation(graph);
  const frames: CaseFrame[] = [];
  const visits: SimulationFrame["visits"] = [];
  let cursor = 0;
  function record(frame: SimulationFrame, expectedRejection?: string) {
    if (trace) frames.push({ ...frame, expectedRejection });
    visits.push(...frame.visits);
    return frame;
  }
  let frame = record(await simulation.start(example.given));
  const finish = (error?: string) => ({
    id: example.id,
    title: example.title,
    passed: !error,
    error,
    visits,
    visitedNodes: visits.map((v) => v.nodeId),
    status: frame.status,
    outcome: Object.fromEntries(
      Object.keys(example.expect.variables ?? {}).map((key) => [key, frame.variables[key]]),
    ),
    ...(trace ? { frames } : {}),
  });
  const mismatch = (reason: string) => finish(`Step ${cursor + 1}: ${reason}`);

  while (true) {
    if (frame.status === "stopped") return mismatch(frame.reason ?? "Simulation stopped");
    for (const event of frame.notifications) {
      const next = example.steps[cursor];
      if (!next || !("notify" in next) || next.notify !== event.nodeId) {
        return mismatch(`Expected ${describe(next)}, received notice ${event.nodeId}`);
      }
      cursor++;
    }
    const next = example.steps[cursor];
    if (!next) break;
    const actual = frame.nodeId ?? frame.status;
    if ("notify" in next || next.at !== actual || frame.status === "completed") {
      return mismatch(`Expected ${describe(next)}, reached ${actual}`);
    }
    const before = actual;
    const rejection = "reject" in next ? next.reject : undefined;
    frame = record(
      await simulation.advance(
        "teleportTo" in next ? { teleportTo: next.teleportTo } : { input: next.input },
      ),
      rejection?.because,
    );
    if (frame.status === "stopped") continue;
    if (rejection && (frame.status !== "rejected" || frame.nodeId !== before)) {
      return mismatch(
        `${before}: expected rejection and retry, got ${frame.status}. ${rejection.because}`,
      );
    }
    if (
      rejection &&
      (rejection.rule !== frame.rejection?.rule ||
        (rejection.field && rejection.field !== frame.rejection?.field))
    ) {
      return mismatch(
        `${before}: expected ${rejection.rule} ${rejection.field ?? ""}, got ${frame.rejection?.rule} ${frame.rejection?.field ?? ""}. ${frame.reason}`,
      );
    }
    if (!rejection && frame.status === "rejected") {
      return mismatch(`Unexpected rejection: ${frame.reason}`);
    }
    cursor++;
  }
  const { expect } = example;
  if (
    frame.status !== expect.status ||
    (expect.status === "waiting" && frame.nodeId !== expect.at)
  ) {
    return mismatch(
      `Expected ${expect.status} ${"at" in expect ? expect.at : ""}, got ${frame.status} ${frame.nodeId ?? ""}`,
    );
  }
  // Compare both JSON snapshots in the same realm. In a test VM, the simulator's
  // structured clone and a YAML array can otherwise have different prototypes.
  for (const [key, expected] of Object.entries(structuredClone(expect.variables ?? {}))) {
    if (!isDeepStrictEqual(frame.variables[key], expected)) {
      return finish(
        `Outcome ${key}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(frame.variables[key])}`,
      );
    }
  }
  return finish();
}

function describe(step?: Step) {
  if (!step) return "end of case";
  return "notify" in step ? `notice ${step.notify}` : `request ${step.at}`;
}

export async function simulateCases(graph: WorkflowGraph, cases: SimulationCase[], trace = false) {
  const results = [];
  for (const example of cases) results.push(await runCase(graph, example, trace));
  return { results, coverage: calculateCoverage(graph, results) };
}
