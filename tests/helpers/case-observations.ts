import { z } from "zod";
import type { SimulationFrame } from "@mcp-moira/workflow-engine";

const name = z.string().regex(/\S/);
const selected = z.union([z.number().int().positive(), z.literal("last"), z.literal("all")]);
const visit = selected.optional();
const fragments = z.array(z.string().min(1)).min(1).optional();
const fields = z.record(name, z.json()).refine((values) => Object.keys(values).length > 0);
const notice = z
  .strictObject({
    notify: name,
    visit,
    includes: fragments,
    includesOnce: fragments,
    excludes: fragments,
    firstLine: name.optional(),
    progressList: z.string().startsWith("📝").nullable().optional(),
  })
  .refine(
    (o) =>
      o.includes || o.includesOnce || o.excludes || o.firstLine || o.progressList !== undefined,
    "Specify expected or forbidden text",
  );
const request = z
  .strictObject({
    at: name,
    visit,
    directive: fragments,
    directiveOnce: fragments,
    sameDirectiveAsVisit: z.number().int().positive().optional(),
    notDirective: fragments,
    directiveVars: z.array(name).min(1).optional(),
    notDirectiveVars: z.array(name).min(1).optional(),
    variables: fields.optional(),
    absent: z.array(name).min(1).optional(),
  })
  .refine(
    (o) => Object.keys(o).some((k) => k !== "at" && k !== "visit"),
    "Specify what the request must show",
  );
export const observation = z.union([
  request,
  notice,
  z.strictObject({ final: fields }),
  z.strictObject({ from: name, before: name, changedTo: fields }),
  z.strictObject({
    changes: z.record(name, z.array(z.json())).refine((r) => Object.keys(r).length > 0),
  }),
  z.strictObject({ exits: z.record(name, z.array(name)).refine((r) => Object.keys(r).length > 0) }),
]);

type Observation = z.infer<typeof observation>;

function select<T>(items: T[], which: z.infer<typeof visit> = 1): T[] {
  if (which === "all") return items;
  const item = items.at(which === "last" ? -1 : which - 1);
  return item === undefined ? [] : [item];
}

function interpolate(value: string, id: string) {
  return value.replaceAll("${executionId}", id);
}

// Checkpoints select named fields. The final variables contract also rules out
// unexpected nested fields. Lists always protect order and cardinality.
export function difference(
  path: string,
  actual: unknown,
  expected: unknown,
  id: string,
  exact = false,
): string | undefined {
  if (typeof expected === "string") expected = interpolate(expected, id);
  if (actual === expected) return;
  if (
    expected &&
    typeof expected === "object" &&
    actual &&
    typeof actual === "object" &&
    Array.isArray(expected) === Array.isArray(actual)
  ) {
    if (Array.isArray(expected) && Array.isArray(actual) && expected.length !== actual.length)
      return `${path}: expected ${expected.length} items, got ${actual.length}`;
    for (const [key, value] of Object.entries(expected)) {
      const child = path + (Array.isArray(expected) ? `[${key}]` : "." + key);
      if (!Object.hasOwn(actual, key)) return `${child} is missing`;
      const error = difference(child, Reflect.get(actual, key), value, id, exact);
      if (error) return error;
    }
    if (exact) {
      const extra = Object.keys(actual).find((key) => !Object.hasOwn(expected, key));
      if (extra !== undefined) return `Unexpected field: ${path}.${extra}`;
    }
    return;
  }
  return `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
}

function textError(
  value: string | undefined,
  id: string,
  includes?: string[],
  excludes?: string[],
  once?: string[],
) {
  if (!includes && !excludes && !once) return;
  for (const part of once ?? [])
    if (value?.split(interpolate(part, id)).length !== 2) return `expected exactly one "${part}"`;
  if (value === undefined) return "missing text";
  for (const part of includes ?? [])
    if (!value.includes(interpolate(part, id))) return "missing " + JSON.stringify(part);
  for (const part of excludes ?? [])
    if (value.includes(interpolate(part, id))) return "unexpected " + JSON.stringify(part);
}

export function checkNotices(
  checks: Observation[],
  messages: SimulationFrame["notifications"],
  id: string,
  delivered = false,
) {
  for (const check of checks) {
    if (!("notify" in check)) continue;
    const matches = select(
      messages.filter((m) => m.nodeId === check.notify),
      check.visit,
    );
    if (!matches.length) return `No notice ${check.notify} at visit ${check.visit ?? 1}`;
    for (const message of matches) {
      if (check.progressList !== undefined) {
        const start = message.text.indexOf("📝");
        const list = start === -1 ? null : message.text.slice(start);
        const error = difference(
          `Notice ${check.notify} progress list`,
          list,
          check.progressList,
          id,
        );
        if (error) return error;
      }
      if (check.firstLine) {
        const body = delivered
          ? message.text.slice(message.text.indexOf("\n\n") + 2)
          : message.text;
        const line = body.split("\n", 1)[0];
        if (line !== interpolate(check.firstLine, id))
          return `Notice ${check.notify}: unexpected first line ${JSON.stringify(line)}`;
      }
      const error = textError(message.text, id, check.includes, check.excludes, check.includesOnce);
      if (error) return `Notice ${check.notify}: ${error}`;
    }
  }
}

export function checkTrace(
  checks: Observation[],
  frames: SimulationFrame[],
  id: string,
  delivery: boolean,
) {
  if (!checks.length) return;
  const visits = frames.flatMap((f) => f.visits);
  for (const check of checks) {
    if ("at" in check) {
      const requests = frames.filter((f) => f.status === "waiting" && f.nodeId === check.at);
      const matches = select(requests, check.visit);
      if (!matches.length) return `No request ${check.at} at visit ${check.visit ?? 1}`;
      for (const f of matches) {
        if (check.sameDirectiveAsVisit !== undefined) {
          const prior = check.sameDirectiveAsVisit;
          const current = requests.indexOf(f) + 1;
          const label = `Request ${check.at} at visit ${current}`;
          if (prior >= current)
            return `${label}: expected an earlier visit than ${current}, got ${prior}`;
          const expected = requests[prior - 1].directive;
          if (!expected?.trim() || !f.directive?.trim())
            return `${label}: missing directive at visit ${prior} or ${current}`;
          if (expected !== f.directive) return `${label}: directive differs from visit ${prior}`;
        }
        for (const key of [...(check.directiveVars ?? []), ...(check.notDirectiveVars ?? [])]) {
          const value = f.variables[key];
          if (typeof value !== "string" || !value.trim())
            return `Request ${check.at}: missing text variable ${key}`;
          if (f.directive?.includes(value) !== Boolean(check.directiveVars?.includes(key)))
            return `Request ${check.at}: wrong inclusion of ${key}`;
        }
        const error =
          textError(f.directive, id, check.directive, check.notDirective, check.directiveOnce) ??
          (check.variables && difference("variables", f.variables, check.variables, id));
        if (error) return `Request ${check.at} at visit ${check.visit ?? 1}: ${error}`;
        for (const key of check.absent ?? [])
          if (Object.hasOwn(f.variables, key))
            return `Request ${check.at}: unexpected field ${key}`;
      }
    } else if ("final" in check) {
      const error = difference("final", frames.at(-1)?.variables, check.final, id);
      if (error) return error;
    } else if ("changedTo" in check) {
      // Visit zero is the initial snapshot. Later visits only record value changes.
      const start = visits.findIndex((v) => v.nodeId === check.from);
      const stop = visits.findIndex((v) => v.nodeId === check.before);
      if (start < 0 || stop <= start) return `Expected ${check.from} before ${check.before}`;
      const changes = new Map<string, unknown>();
      for (const visit of visits.slice(Math.max(1, start), stop)) {
        for (const [key, value] of Object.entries(visit.changes)) changes.set(key, value);
      }
      const error = difference(
        `Changes from ${check.from} before ${check.before}`,
        Object.fromEntries(changes),
        check.changedTo,
        id,
      );
      if (error) return error;
    } else if ("changes" in check) {
      for (const [key, values] of Object.entries(check.changes)) {
        const writes = visits
          .slice(1)
          .filter((v) => Object.hasOwn(v.changes, key))
          .map((v) => v.changes[key]);
        const error = difference("changes." + key, writes, values, id);
        if (error) return error;
      }
    } else if ("exits" in check) {
      for (const [node, expected] of Object.entries(check.exits)) {
        const exits = visits
          .filter((v) => v.nodeId === node && v.exitKey !== null)
          .map((v) => v.exitKey);
        const error = difference("exits." + node, exits, expected, id);
        if (error) return error;
      }
    }
  }
  // Persisted delivery includes the real heading and progress plan. Its adapter
  // checks the rendered messages separately, using the same ordered answers.
  if (!delivery)
    return checkNotices(
      checks,
      frames.flatMap((f) => f.notifications),
      id,
    );
}
