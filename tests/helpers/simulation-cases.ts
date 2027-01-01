import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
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
import { checkTrace, difference, observation } from "./case-observations.js";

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
  z
    .strictObject({
      answer: name,
      with: fields.optional(),
      without: z.array(name).min(1).optional(),
      reject,
    })
    .refine((v) => v.with || v.without, "Specify with or without for a named answer"),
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
  z.strictObject({
    status: z.literal("completed"),
    at: name.optional(),
    variables: fields,
    reaches: z.array(name).optional(),
    avoids: z.array(name).optional(),
    absent: z.array(name).optional(),
  }),
  z.strictObject({ status: z.literal("waiting"), at: name, variables: fields.optional() }),
  z.strictObject({ status: z.literal("rejected"), at: name, variables: fields.optional() }),
]);
const fixtures = z.strictObject({
  strings: z
    .record(
      z.string().regex(/^(?!(?:index|executionId)$)[a-zA-Z][\w-]*$/u),
      z.strictObject({ text: z.string().length(1), repeat: z.number().int().min(1).max(10000) }),
    )
    .default({}),
  answers: z.record(name, answer).default({}),
  sequences: z.record(name, steps).default({}),
  outcomes: z.record(name, outcome).default({}),
  observations: z.record(name, z.array(observation).min(1)).default({}),
});
const group = z.strictObject({
  cases: z
    .array(
      z.strictObject({
        id: name,
        title: name,
        given: fields.optional(),
        checks: z
          .array(z.union([name, observation]))
          .min(1)
          .optional(),
        delivery: z
          .strictObject({
            gates: z.array(name).optional(),
            questions: z.array(name).optional(),
            private: z.array(name).optional(),
            title: z
              .strictObject({
                at: name,
                text: name,
                format: z.enum(["plain", "markdown"]).optional(),
              })
              .optional(),
            noRequests: z.boolean().optional(),
            note: name.optional(),
          })
          .optional(),
        fixtures: z
          .strictObject({
            playbooks: z.record(name, z.string()).optional(),
            telegram: z.array(z.enum(["sent", "skipped", "error"])).optional(),
            notification: z
              .enum(["delivered", "partial", "no_configured_channels", "all_failed"])
              .optional(),
            materializeError: z.boolean().optional(),
            notes: z
              .strictObject({
                entries: z
                  .record(
                    name,
                    z.strictObject({ value: z.string(), tags: z.array(name).optional() }),
                  )
                  .optional(),
                missing: z.array(name).optional(),
                fail: z.enum(["write-note", "upsert-note", "read-note"]).optional(),
              })
              .refine(
                ({ entries, missing }) =>
                  !missing?.some((key) => Object.hasOwn(entries ?? {}, key)),
                {
                  message: "A note cannot be both present and missing",
                },
              )
              .optional(),
          })
          .optional(),
        steps,
        expect: byShape((value) => (typeof value === "string" ? name : outcome)),
      }),
    )
    .min(1),
});
const source = { workflow: name, catalog: z.literal("examples").optional() };
const suite = z.strictObject({ ...source, ...fixtures.shape, ...group.shape });
type Step = Exclude<z.infer<typeof step>, string | { answer: string }>;
type Input = z.infer<typeof answer>["input"];

export function substitute(value: Input, token: string, replacement: string): Input {
  if (typeof value === "string") return value.replaceAll(token, replacement);
  if (Array.isArray(value)) return value.map((entry) => substitute(entry, token, replacement));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, substitute(entry, token, replacement)]),
    );
  }
  return value;
}

function document(source: string) {
  return parse(source, { maxAliasCount: 100 });
}

// Only walk own properties. A literal key takes priority over a dotted path.
function resolveField(data: object, field: string) {
  const parts = Object.hasOwn(data, field) ? [field] : field.split(".");
  const key = parts.pop()!;
  let parent: unknown = data;
  for (const part of parts) {
    if (!parent || typeof parent !== "object" || !Object.hasOwn(parent, part)) return;
    parent = Reflect.get(parent, part);
  }
  if (parent && typeof parent === "object") return { parent, key };
}

export function parseCases(source: string) {
  const parsed = suite.safeParse(document(source));
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  return compileCases(parsed.data);
}

function compileCases({
  workflow,
  catalog,
  answers,
  sequences,
  outcomes,
  observations,
  strings,
  cases,
}: z.infer<typeof suite>) {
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
      const changed = structuredClone(input.data!);
      for (const [field, value] of Object.entries(item.with ?? {})) {
        const target = resolveField(changed, field);
        if (!target || (field.includes(".") && !Object.hasOwn(target.parent, target.key)))
          throw new Error(`Unknown override field "${field}" in ${item.answer}`);
        Object.defineProperty(target.parent, target.key, {
          value: structuredClone(value),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      for (const field of item.without ?? []) {
        const target = resolveField(changed, field);
        if (!target || Array.isArray(target.parent) || !Object.hasOwn(target.parent, target.key))
          throw new Error(`${path.join(" → ")}: missing object field "${field}" in ${item.answer}`);
        Reflect.deleteProperty(target.parent, target.key);
      }
      expand(
        { at: base.at, input: changed, reject: item.reject ?? base.reject },
        path,
        output,
        index,
      );
    } else {
      output.push(
        index !== undefined && "input" in item
          ? { ...item, input: substitute(item.input, "${index}", String(index)) }
          : item,
      );
    }
  }

  return {
    workflow,
    catalog,
    cases: cases.map((c) => {
      if (ids.has(c.id)) throw new Error(`Duplicate case id: ${c.id}`);
      if (catalog === "examples" && c.delivery)
        throw new Error(
          `case ${c.id}: delivery requires the production catalog. Use notify for examples.`,
        );
      ids.add(c.id);
      const actions: Step[] = [];
      for (const item of c.steps) expand(item, [`case ${c.id}`], actions);
      const expect = typeof c.expect === "string" ? expectations.get(c.expect) : c.expect;
      if (!expect) throw new Error(`case ${c.id}: unknown outcome "${c.expect}"`);
      const checks = c.checks?.flatMap((check) => {
        if (typeof check !== "string") return [check];
        if (!Object.hasOwn(observations, check))
          throw new Error(`case ${c.id}: unknown observations "${check}"`);
        return observations[check];
      });
      if (!c.delivery && checks?.some((o) => "progressList" in o))
        throw new Error(`case ${c.id}: progressList requires delivery`);
      const compiled = { ...c, checks, steps: actions, expect };
      // Expand bounded test data, e.g. an answer exactly at a schema's length limit.
      // No expressions or lookup outside the suite.
      for (const [key, { text, repeat }] of Object.entries(strings)) {
        const token = "${" + key + "}";
        const value = text.repeat(repeat);
        compiled.steps = compiled.steps.map((s) =>
          "input" in s ? { ...s, input: substitute(s.input, token, value) } : s,
        );
        compiled.checks = compiled.checks?.map((c) =>
          observation.parse(substitute(c, token, value)),
        );
        compiled.expect = outcome.parse(substitute(compiled.expect, token, value));
      }
      return compiled;
    }),
  };
}

type Location = { group?: string; file: string };
const localization = z.strictObject({
  suite: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  wording: z.record(name, z.record(name, name)),
});
const grouped = z.strictObject({
  ...source,
  layout: z.literal("grouped"),
  localization: localization.optional(),
});

// Translate only prose. Selectors, answers, variables and expected routes stay shared.
function localize(
  cases: z.infer<typeof group>["cases"],
  { wording }: z.infer<typeof localization>,
) {
  const unused = new Map(
    Object.entries(wording).map(([node, table]) => [node, new Set(Object.keys(table))]),
  );
  for (const example of cases) {
    for (const check of example.checks ?? []) {
      if (typeof check === "string") continue;
      const node = "at" in check ? check.at : "notify" in check ? check.notify : undefined;
      if (!node || !unused.has(node)) continue;
      const translate = (text: string) => {
        unused.get(node)?.delete(text);
        return Object.hasOwn(wording[node], text) ? wording[node][text] : text;
      };
      if ("at" in check) {
        for (const key of ["directive", "directiveOnce", "notDirective"] as const)
          if (check[key]) check[key] = check[key].map(translate);
      } else if ("notify" in check) {
        if (check.includes) check.includes = check.includes.map(translate);
        if (check.excludes) check.excludes = check.excludes.map(translate);
        if (check.firstLine) check.firstLine = translate(check.firstLine);
        if (check.progressList) check.progressList = translate(check.progressList);
      }
    }
  }
  for (const [node, texts] of unused)
    if (texts.size)
      throw new Error(`Unused localized expectations for ${node}: ${[...texts].join(", ")}`);
}

function fromFile<T>(file: string, read: (data: unknown) => T): T {
  try {
    return read(document(readFileSync(file === "-" || file === "/dev/stdin" ? 0 : file, "utf8")));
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
  if (file === "-" || file === "/dev/stdin")
    throw new Error("Standard input needs a standalone suite. Expand the group first.");
  const { dir, name: stem } = parsePath(file);
  const root = join(dir, entry.localization?.suite ?? stem);
  if (!stem || stem === "." || stem === ".." || !lstatSync(root).isDirectory())
    throw new Error(`Expected a case directory beside ${file}`);
  const library = fixtures.parse({});
  for (const path of yamlFiles(join(root, "fixtures"))) {
    const fragment = fromFile(path, (data) => fixtures.parse(data));
    for (const key of ["answers", "sequences", "outcomes", "observations", "strings"] as const) {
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
  if (entry.localization) localize(examples, entry.localization);
  return { ...compileCases({ ...entry, ...library, cases: examples }), locations };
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
  const id = executionId ?? randomUUID();
  const simulation = new GraphSimulation(graph, { executionId: id, fixtures: example.fixtures });
  const frames: CaseFrame[] = [];
  const visits: SimulationFrame["visits"] = [];
  let cursor = 0;
  function record(frame: SimulationFrame, expectedRejection?: string) {
    if (trace || example.checks) frames.push({ ...frame, expectedRejection });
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
    expectedFields: [
      ...Object.keys(example.expect.variables ?? {}),
      ...(example.expect.status === "completed"
        ? (example.expect.absent ?? []).map((k) => "absent: " + k)
        : []),
    ],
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
    const variablesBefore = frame.variables;
    const rejection = "reject" in next ? next.reject : undefined;
    frame = record(
      await simulation.advance(
        "teleportTo" in next
          ? { teleportTo: next.teleportTo }
          : { input: substitute(next.input, "${executionId}", id) },
      ),
      rejection?.because,
    );
    if (frame.status === "stopped") continue;
    if (rejection && (frame.status !== "rejected" || frame.nodeId !== before)) {
      return mismatch(
        `${before}: expected rejection and retry, got ${frame.status}. ${rejection.because}`,
      );
    }
    if (rejection && !isDeepStrictEqual(frame.variables, variablesBefore))
      return mismatch(`${before}: rejected answer changed variables`);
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
  if (frame.status !== expect.status || (expect.at !== undefined && frame.nodeId !== expect.at)) {
    return mismatch(
      `Expected ${expect.status} ${expect.at ?? ""}, got ${frame.status} ${frame.nodeId ?? ""}`,
    );
  }
  if (expect.status === "completed") {
    const seen = new Set(visits.map((v) => v.nodeId));
    for (const key of expect.absent ?? []) {
      const target = resolveField(frame.variables, key);
      if (target && Object.hasOwn(target.parent, target.key))
        return finish(`Unexpected output field: ${key}`);
    }
    for (const required of expect.reaches ?? [])
      if (!seen.has(required)) return finish(`Missing required visit: ${required}`);
    for (const forbidden of expect.avoids ?? [])
      if (seen.has(forbidden)) return finish(`Unexpected visit: ${forbidden}`);
  }
  for (const [key, value] of Object.entries(expect.variables ?? {})) {
    const error = difference("Outcome " + key, frame.variables[key], value, id, true);
    if (error) return finish(error);
  }
  return finish(checkTrace(example.checks ?? [], frames, id, Boolean(example.delivery)));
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
