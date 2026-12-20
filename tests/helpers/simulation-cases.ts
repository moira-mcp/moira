import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, parse as parsePath } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import {
  GraphSimulation,
  type SimulationFrame,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { calculateCoverage } from "./coverage-calculator.js";

// When the input identifies its own schema, preserve that schema's precise
// field errors instead of collapsing them into an invalid union.
function byShape<S extends z.ZodType>(select: (value: unknown) => S) {
  return z.transform((value, ctx): z.output<S> => {
    const result = select(value).safeParse(value);
    if (result.success) return result.data;
    for (const issue of result.error.issues) ctx.addIssue({ ...issue });
    return z.NEVER;
  });
}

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
const limit = 500;
const repetition = z.strictObject({
  repeat: z.number().int().min(1).max(limit),
  steps: z.array(step).min(1),
});
const steps = z
  .array(
    byShape((value) =>
      value && typeof value === "object" && Object.hasOwn(value, "repeat") ? repetition : step,
    ),
  )
  .min(1);
const outcome = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("completed"), variables: fields }),
  z.strictObject({ status: z.literal("waiting"), at: name, variables: fields.optional() }),
]);
const fixtures = z.strictObject({
  answers: z.record(name, answer).default({}),
  sequences: z.record(name, steps).default({}),
  outcomes: z.record(name, outcome).default({}),
});
const group = z.strictObject({
  cases: z
    .array(
      z.strictObject({
        id: name,
        title: name,
        given: fields.optional(),
        steps,
        expect: byShape((value) => (typeof value === "string" ? name : outcome)),
      }),
    )
    .min(1),
});
const suite = z.strictObject({ workflow: name, ...fixtures.shape, ...group.shape });
type Step = Exclude<z.infer<typeof step>, string | { answer: string }>;
type Input = z.infer<typeof answer>["input"];

function numbered(value: Input, index: number): Input {
  if (typeof value === "string") return value.replaceAll("${index}", String(index));
  if (Array.isArray(value)) return value.map((entry) => numbered(entry, index));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, numbered(entry, index)]),
    );
  }
  return value;
}

function document(source: string) {
  return parse(source, { maxAliasCount: 100 });
}

export function parseCases(source: string) {
  const parsed = suite.safeParse(document(source));
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  return compileCases(parsed.data);
}

function compileCases({ workflow, answers, sequences, outcomes, cases }: z.infer<typeof suite>) {
  const ids = new Set<string>();
  const responses = new Map(Object.entries(answers));
  const groups = new Map(Object.entries(sequences));
  const expectations = new Map(Object.entries(outcomes));
  for (const key of groups.keys()) {
    if (responses.has(key)) throw new Error(`Ambiguous answer and sequence: ${key}`);
  }

  function expand(
    item: z.infer<typeof steps>[number],
    path: string[],
    output: Step[],
    index?: number,
  ): void {
    const fail = (message: string): never => {
      throw new Error(`${path.join(" → ")}: ${message}`);
    };
    if (output.length >= limit) fail(`More than ${limit} steps after expansion`);
    if (typeof item === "string") {
      const response = responses.get(item);
      if (response) return expand(response, path, output, index);
      const sequence = groups.get(item) ?? fail(`Unknown answer or sequence "${item}"`);
      if (path.includes(item) || path.length > 20)
        fail(`Cyclic or too deeply nested sequence "${item}"`);
      for (const child of sequence) expand(child, [...path, item], output, index);
    } else if ("repeat" in item) {
      if (index !== undefined) fail("Nested repetitions are not supported");
      for (let n = 1; n <= item.repeat; n++) {
        for (const child of item.steps) expand(child, [...path, `repeat ${n}`], output, n);
      }
    } else if ("answer" in item) {
      const base = responses.get(item.answer) ?? fail(`Unknown answer "${item.answer}"`);
      const input = fields.safeParse(base.input);
      if (!input.success) fail(`Cannot override a non-object answer "${item.answer}"`);
      expand(
        { at: base.at, input: { ...input.data, ...item.with }, reject: item.reject ?? base.reject },
        path,
        output,
        index,
      );
    } else {
      output.push(
        index !== undefined && "input" in item
          ? { ...item, input: numbered(item.input, index) }
          : item,
      );
    }
  }

  return {
    workflow,
    cases: cases.map((c) => {
      if (ids.has(c.id)) throw new Error(`Duplicate case id: ${c.id}`);
      ids.add(c.id);
      const actions: Step[] = [];
      for (const item of c.steps) expand(item, [`case ${c.id}`], actions);
      const expect = typeof c.expect === "string" ? expectations.get(c.expect) : c.expect;
      if (!expect) throw new Error(`case ${c.id}: unknown outcome "${c.expect}"`);
      return { ...c, steps: actions, expect };
    }),
  };
}

type Location = { group?: string; file: string };
const grouped = z.strictObject({ workflow: name, layout: z.literal("grouped") });

function fromFile<T>(file: string, read: (data: unknown) => T): T {
  try {
    return read(document(readFileSync(file, "utf8")));
  } catch (error) {
    const message = error instanceof z.ZodError ? z.prettifyError(error) : String(error);
    throw new Error(`${file}: ${message}`);
  }
}

// A grouped entry owns two flat directories next to it. YAML cannot instruct
// the loader to follow arbitrary paths or linked files.
function yamlFiles(folder: string) {
  if (!lstatSync(folder).isDirectory()) throw new Error(`Expected a directory: ${folder}`);
  const names = readdirSync(folder)
    .filter((f) => /\.ya?ml$/u.test(f))
    .sort();
  return names.map((filename) => {
    const file = join(folder, filename);
    if (!lstatSync(file).isFile()) throw new Error(`Expected a regular file: ${file}`);
    return file;
  });
}

export function loadCases(file: string) {
  const locations = new Map<string, Location>();
  const entry = fromFile(file, (data) =>
    data && typeof data === "object" && Object.hasOwn(data, "layout")
      ? grouped.parse(data)
      : suite.parse(data),
  );
  if (!("layout" in entry)) {
    for (const example of entry.cases) locations.set(example.id, { file });
    return { ...compileCases(entry), locations };
  }
  const { dir, name: stem } = parsePath(file);
  const root = join(dir, stem);
  if (!stem || stem === "." || stem === ".." || !lstatSync(root).isDirectory())
    throw new Error(`Expected a case directory beside ${file}`);
  const library = fixtures.parse({});
  for (const path of yamlFiles(join(root, "fixtures"))) {
    const fragment = fromFile(path, (data) => fixtures.parse(data));
    for (const key of ["answers", "sequences", "outcomes"] as const) {
      for (const id of Object.keys(fragment[key])) {
        if (Object.hasOwn(library[key], id))
          throw new Error(`${path}: duplicate ${key} entry "${id}"`);
      }
      Object.assign(library[key], fragment[key]);
    }
  }
  const examples: z.infer<typeof group>["cases"] = [];
  const seen = new Set<string>();
  for (const path of yamlFiles(join(root, "cases"))) {
    const label = parsePath(path).name;
    if (!label || seen.has(label)) throw new Error(`Invalid or duplicate group: ${path}`);
    seen.add(label);
    const fragment = fromFile(path, (data) => group.parse(data));
    for (const example of fragment.cases) {
      if (locations.has(example.id))
        throw new Error(
          `${path}: duplicate case "${example.id}" in ${locations.get(example.id)?.file}`,
        );
      locations.set(example.id, { file: path, group: label });
      examples.push(example);
    }
  }
  if (!examples.length) throw new Error(`No case groups in ${root}`);
  return { ...compileCases({ workflow: entry.workflow, ...library, cases: examples }), locations };
}

export type SimulationCase = ReturnType<typeof parseCases>["cases"][number];
export type CaseFrame = SimulationFrame & { expectedRejection?: string };

// Consume only declared answers and compare every notice in order. Neither the answer
// nor the expected outcome is chosen from the graph's connections.
export async function runCase(
  graph: WorkflowGraph,
  example: SimulationCase,
  trace = false,
  executionId?: string,
) {
  const simulation = new GraphSimulation(graph, { executionId });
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
    expectedFields: Object.keys(example.expect.variables ?? {}),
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
