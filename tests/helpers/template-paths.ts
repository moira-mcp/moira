import {
  defaultOutputOf,
  getNextNodeId,
  getNodeOutputScope,
  GraphTemplateProcessor,
  inlineGlobalInputs,
  isRoutingNode,
  isStartNode,
  isTeleportNode,
  Parser,
  Tokenizer,
  VariableResolver,
  type ASTNode,
  type GraphNode,
  type StructuredCondition,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { SYSTEM_TEMPLATE_VARIABLES } from "../../packages/workflow-engine/src/templates/system-variables.js";

export interface TemplateRisk {
  nodeId: string;
  field: string;
  reference: string;
  reason: string;
  path: string[];
}

type Schema = Record<string, unknown>;
type Write = { required: boolean; schema: Schema };
type Test = { path: string; match: boolean; value?: unknown };
type Edge = { target: string; output: string; writes: Map<string, Write>; tests: Test[] };

function object(value: unknown): Schema {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Schema) : {};
}

// Only predicates implied by taking this exit. For example, reaching the default
// after "A or B" rules both out, but matching it proves neither individually.
function implications(when: StructuredCondition, match: boolean): Test[] {
  if (when.operator === "not" && when.condition) return implications(when.condition, !match);
  if (when.operator === (match ? "and" : "or")) {
    return (when.conditions ?? []).flatMap((part) => implications(part, match));
  }
  if (when.operator === "exists" && when.value && typeof when.value === "object") {
    return [{ path: when.value.contextPath, match }];
  }
  if (when.operator === "eq" || when.operator === "neq") {
    const [key, value] =
      when.left && typeof when.left === "object"
        ? [when.left, when.right]
        : [when.right, when.left];
    if (key && typeof key === "object" && value != null && typeof value !== "object") {
      return [{ path: key.contextPath, value, match: when.operator === "eq" ? match : !match }];
    }
  }
  return [];
}

// Interpret the catalog's single discriminator tests only. Other schema
// constraints stay with the validator and cannot promote an optional output.
function branch(test: Schema, required: Set<string>, properties: Schema, facts: Test[]) {
  if (Object.keys(test).some((k) => k !== "required" && k !== "properties")) return;
  const keys = Array.isArray(test.required) ? test.required : [];
  const members = Object.keys(object(test.properties));
  const key = keys[0] ?? members[0];
  if (!key || keys.length > 1 || members.some((name) => name !== key)) return;
  const tests = facts.filter((fact) => fact.path === key);
  // The routing view merges old and new answers. A missing non-nullable
  // field proves omission, but a present one could belong to a prior visit.
  if (
    tests.some((fact) => !fact.match && fact.value === undefined) &&
    nonNull(object(properties[key]))
  ) {
    return !keys.length;
  }
  if (!required.has(key)) return;
  if (!members.length) return true;
  const filter = object(object(test.properties)[key]);
  if (Object.keys(filter).length !== 1) return;
  const choices = "const" in filter ? [filter.const] : filter.enum;
  if (!Array.isArray(choices)) return;
  const positive = tests.find((fact) => fact.match && fact.value !== undefined);
  if (positive) return choices.includes(positive.value);
  if (choices.every((v) => tests.some((fact) => !fact.match && fact.value === v))) return false;
  const domain = object(properties[key]).enum;
  if (Array.isArray(domain)) {
    const remaining = domain.filter((v) => !tests.some((fact) => !fact.match && fact.value === v));
    if (remaining.every((v) => choices.includes(v))) return true;
    if (remaining.every((v) => !choices.includes(v))) return false;
  }
  return undefined;
}

function requiredKeys(
  schema: Schema,
  facts: Test[],
  properties = object(schema.properties),
  inherited = new Set<string>(),
): Set<string> {
  const keys = new Set(inherited);
  if (Array.isArray(schema.required)) for (const key of schema.required) keys.add(key);
  function include(part: unknown) {
    for (const key of requiredKeys(object(part), facts, properties, keys)) keys.add(key);
  }
  if (Array.isArray(schema.allOf)) schema.allOf.forEach(include);
  for (const variants of [schema.oneOf, schema.anyOf]) {
    if (!Array.isArray(variants) || !variants.length) continue;
    const options = variants.map((part) => requiredKeys(object(part), facts, properties, keys));
    for (const key of options[0]) if (options.every((option) => option.has(key))) keys.add(key);
  }
  if (schema.if) {
    const holds = branch(object(schema.if), keys, properties, facts);
    if (holds !== undefined) include(holds ? schema.then : schema.else);
  }
  return keys;
}

function nonNull(schema: Schema): boolean {
  return typeof schema.type === "string" && schema.type !== "null" && schema.nullable !== true;
}

function assignments(ast: ASTNode): string[] {
  if (ast.type === "AssignmentExpression") return [ast.target, ...assignments(ast.value)];
  if (ast.type === "BinaryExpression") return [...assignments(ast.left), ...assignments(ast.right)];
  return [];
}

function exits(graph: WorkflowGraph, node: GraphNode): Edge[] {
  const result: Edge[] = [];
  const scope = getNodeOutputScope(node);
  const effective = inlineGlobalInputs(node, graph.variableRegistry);
  const schema = "inputSchema" in effective ? effective.inputSchema : undefined;
  const properties = object(schema?.properties);
  const assigned = new Set(
    ("expressions" in node ? (node.expressions ?? []) : []).flatMap((expr) =>
      assignments(new Parser(new Tokenizer(expr).tokenize()).parse()),
    ),
  );

  function add(output: string, predicates: Test[] = []) {
    const target = getNextNodeId(node, output);
    if (!target) return;
    const writes = new Map<string, Write>();
    // For routing only, the handler exposes a local answer by bare name too.
    // That temporary view must not establish a persistent global write.
    const tests = predicates.flatMap((test) => {
      if (!scope.localOutputs.has(test.path) || assigned.has(test.path)) return [test];
      // An omitted local might have fallen back to a pre-existing global.
      if (!Array.isArray(schema?.required) || !schema.required.includes(test.path)) return [];
      return [{ ...test, path: node.id + "." + test.path }];
    });
    const facts = tests.flatMap((test) => {
      if (test.path.startsWith(node.id + "."))
        return [{ ...test, path: test.path.slice(node.id.length + 1) }];
      return scope.globalInputs.has(test.path) && !assigned.has(test.path) ? [test] : [];
    });
    if (schema) {
      const required = requiredKeys(schema, facts);
      for (const [key, descriptor] of Object.entries(properties)) {
        const write = {
          required: schema.type === "object" && required.has(key),
          schema: object(descriptor),
        };
        writes.set(node.id + "." + key, write);
        if (scope.globalInputs.has(key)) writes.set(key, write);
      }
    }
    if (output !== "error" && output !== "timeout") {
      for (const key of assigned) {
        const write = { required: true, schema: object(graph.variableRegistry?.[key]) };
        writes.set(key, write);
        if (node.type === "expression") writes.set(node.id + "." + key, write);
      }
    }
    if (node.type === "telegram-notification" && node.connections.error) {
      const failed = output === "error";
      writes.set(node.id + (failed ? ".errorMessage" : ".telegramNotificationSent"), {
        required: true,
        schema: { type: failed ? "string" : "boolean" },
      });
    }
    // A successful read always supplies its local output, including an empty list.
    // singleMode may return an object or a list, so it cannot guarantee a list length.
    if (node.type === "read-note" && output === "default" && !node.singleMode) {
      writes.set(node.id + "." + node.outputVariable, {
        required: true,
        schema: { type: "array" },
      });
    }
    result.push({ target, output, writes, tests });
  }

  if (isRoutingNode(node)) {
    const skipped: Test[] = [];
    for (const route of node.cases ?? []) {
      add(route.output, [...skipped, ...implications(route.when, true)]);
      skipped.push(...implications(route.when, false));
    }
    add(defaultOutputOf(node), skipped);
    if (node.expressions?.length) add("error");
  } else {
    for (const output of Object.keys(node.connections ?? {})) add(output);
  }
  // A jump leaves a wait *before* publication of the source answer.
  if (node.type === "agent-directive" || node.type === "teleport" || node.type === "materialize") {
    for (const target of graph.nodes.filter(isTeleportNode)) {
      result.push({ target: target.id, output: "teleport", writes: new Map(), tests: [] });
    }
  }
  return result;
}

function guarantees(schema: Schema, suffix: string) {
  let current = schema;
  for (const [, key, index] of suffix.matchAll(/\.(\w+)|\[(\w*)\]/g)) {
    if (key) {
      if (key === "length" && current.type === "array") {
        current = { type: "integer" };
        continue;
      }
      if (current.type !== "object" || !requiredKeys(current, []).has(key)) return false;
      current = object(object(current.properties)[key]);
    } else {
      // [] denotes an item actually visited in an each block.
      if (current.type !== "array" || (index && !(Number(index) < Number(current.minItems))))
        return false;
      current = object(current.items);
    }
  }
  return nonNull(current);
}

// The empty reason denotes a known value. An undefined result discards a
// route whose predicate contradicts that fact.
function transfer(edge: Edge, ref: string, source: string, reason: string): string | undefined {
  const [root, member] = ref.split(/[.[]/);
  const local = root + "." + member;
  const key = member && edge.writes.has(local) ? local : root;
  const write = edge.writes.get(key);
  for (const [, index] of ref.matchAll(/\[([a-zA-Z_]\w*)\]/g)) {
    if (edge.writes.has(index)) reason = `Index '${index}' can change at '${source}'`;
  }
  if (write) {
    const location = `'${source}' exit '${edge.output}'`;
    if (!guarantees(write.schema, ref.slice(key.length))) {
      reason = `The value written at ${location} may lack this non-null field or array item`;
    } else if (write.required) reason = "";
    else if (reason) reason = `The answer at ${location} need not supply '${key}'`;
  }
  for (const test of edge.tests) {
    if (test.path !== ref) continue;
    if (test.match) reason = "";
    else if (test.value === undefined && !reason) return undefined;
  }
  return reason;
}

type Guard = { key: string; value: string };

function reads(graph: WorkflowGraph, node: GraphNode) {
  const found: { field: string; reference: string; guards: Guard[] }[] = [];
  const fragments = GraphTemplateProcessor.computeFragmentVars(graph.variableRegistry);
  const scanned = new Set<string>();
  function scan(field: string, text: string) {
    if (scanned.has(field)) return;
    scanned.add(field);
    const blocks: { key: string; helper: string; value?: string; alternate: boolean }[] = [];
    for (const [, token] of text.matchAll(/(?<!\\)\{\{([^{}]+)\}\}/g)) {
      if (token.startsWith("/")) {
        blocks.pop();
      } else if (token === "else") {
        const block = blocks.at(-1);
        if (block) block.alternate = !block.alternate;
      } else if (token.startsWith("#")) {
        const [, helper, key, value] =
          /^#(if|unless|eq|neq|each)\s+([\w.-]+)(?:\s+['"]([^'"]*)['"])?$/.exec(token) ?? [];
        blocks.push({ key, helper, value, alternate: false });
      } else if (/^[\w-]+(?:\.\w+|\[\w+\])*$/.test(token)) {
        if (fragments.has(token)) fragment(token);
        // Missing values compare equal to the empty string in eq/neq.
        const guards: Guard[] = [];
        const protectedRead = blocks.some(({ key, helper, value, alternate }) => {
          if (helper === "eq" || helper === "neq") {
            const equal = (helper === "eq") !== alternate;
            if (equal && value) guards.push({ key, value });
            return key === token && value !== undefined && equal === (value !== "");
          }
          return key === token && (helper === "unless" ? alternate : !alternate);
        });
        if (protectedRead) continue;
        const loop = [...blocks].reverse().find((block) => block.helper === "each");
        const reference =
          loop && (token.startsWith("this.") || /^\w+$/.test(token))
            ? loop.key + "[]" + (token === "this" ? "" : "." + token.replace(/^this\./, ""))
            : token;
        found.push({ field, reference, guards });
      }
    }
  }
  function fragment(name: string) {
    const value = graph.variableRegistry?.[name]?.default;
    if (typeof value === "string") scan("variableRegistry." + name + ".default", value);
  }
  if (node.type === "agent-directive" || node.type === "teleport") {
    scan("directive", node.directive);
    scan("completionCondition", node.completionCondition);
  } else if (node.type === "user-notification" || node.type === "telegram-notification") {
    scan("message", node.message);
    if (node.type === "telegram-notification" && node.chatId) scan("chatId", node.chatId);
  } else if (node.type === "materialize") {
    scan("basePath", node.basePath);
    node.files.forEach((file, i) => {
      scan("files[" + i + "].path", file.path);
      if (file.from) fragment(file.from);
    });
  }
  return found;
}

/** Possible gaps on authored routes. Only a real simulation establishes a failure. */
export function templateRisks(graph: WorkflowGraph): TemplateRisk[] {
  const start = graph.nodes.find(isStartNode);
  if (!start) return [];
  const initial = Object.fromEntries(
    Object.entries(start.initialData?.variables ?? {}).map(([k, v]) => [k, v.value]),
  );
  const variables = {
    ...Object.fromEntries(
      Object.entries(graph.variableRegistry ?? {}).map(([k, v]) => [k, v.default]),
    ),
    ...initial,
    [start.id]: initial,
  };
  const context = {
    variables,
    globalNames: new Set(Object.keys(variables)),
    nodeIds: new Set(graph.nodes.map((n) => n.id)),
  };
  const resolver = new VariableResolver();
  function seeded(ref: string) {
    const [array, member] = ref.split("[]");
    const value = resolver.resolve(array, context);
    if (member === undefined) return value != null;
    return (
      !Array.isArray(value) ||
      value.every(
        (item: unknown) =>
          resolver.resolve("item" + member, {
            ...context,
            variables: { item },
            globalNames: new Set(["item"]),
          }) != null,
      )
    );
  }
  const edges = new Map(graph.nodes.map((node) => [node.id, exits(graph, node)]));
  const mutable = new Set(
    [...edges.values()].flatMap((list) => list.flatMap((edge) => [...edge.writes.keys()])),
  );
  // A branch testing an immutable start value may be impossible even though
  // the graph contains the edge. Unknown and mutable tests stay possible.
  for (const [id, list] of edges) {
    edges.set(
      id,
      list.filter((edge) =>
        edge.tests.every((test) => {
          const root = test.path.split(".")[0];
          if (mutable.has(root) || variables[root] == null) return true;
          const value = resolver.resolve(test.path, context);
          return test.match === (test.value === undefined ? value != null : test.value === value);
        }),
      ),
    );
  }
  // Per read, a join retains a guarantee only if no incoming path can
  // lose it. Two states per node suffice even for cycles that replace an
  // initially complete object with one missing a nested field.
  const startId = start.id;
  type Gap = Pick<TemplateRisk, "path" | "reason">;
  function missingPaths(reference: string) {
    const paths = new Map<string, Gap>();
    const seen = new Set<string>();
    const queue = [
      {
        id: startId,
        reason: seeded(reference) ? "" : "No initial value or guaranteed write before this read",
        path: [startId],
      },
    ];
    for (const { id, reason, path } of queue) {
      const key = String(!reason) + ":" + id;
      if (seen.has(key)) continue;
      seen.add(key);
      if (reason) paths.set(id, { reason, path });
      for (const edge of edges.get(id) ?? []) {
        const next = transfer(edge, reference, id, reason);
        if (next !== undefined)
          queue.push({ id: edge.target, reason: next, path: [...path, edge.target] });
      }
    }
    return paths;
  }
  const risks: TemplateRisk[] = [];
  const cache = new Map<string, Map<string, Gap>>();
  const teleports = new Set(graph.nodes.filter(isTeleportNode).map((n) => n.id));

  // A global choice can protect a different field across joins and retries.
  // Prove the implication initially and for every writer of either global.
  // A rewrite by an expression or an unrelated producer stays uncertain.
  function guardedWrite({ key, value }: Guard, reference: string) {
    if (graph.variableRegistry?.[key]?.type !== "string" || !graph.variableRegistry?.[reference])
      return false;
    if (variables[key] === value && !seeded(reference)) return false;
    let producer = false;
    for (const node of graph.nodes) {
      const writes = edges.get(node.id) ?? [];
      if (!writes.some((edge) => edge.writes.has(key) || edge.writes.has(reference))) continue;
      if (node.type !== "agent-directive" && node.type !== "teleport") return false;
      if ("expressions" in node && node.expressions?.length) return false;
      const { globalInputs } = getNodeOutputScope(node);
      if (!globalInputs.has(key) || !globalInputs.has(reference)) return false;
      const effective = inlineGlobalInputs(node, graph.variableRegistry);
      if (!("inputSchema" in effective)) return false;
      const schema = object(effective.inputSchema);
      const properties = object(schema.properties);
      if (schema.type !== "object" || !nonNull(object(properties[reference]))) return false;
      // Omitted globals retain their prior value. When the choice is
      // supplied and matches, the same answer must also supply the field.
      const required = requiredKeys(
        schema,
        [{ path: key, value, match: true }],
        properties,
        new Set([key]),
      );
      if (!required.has(reference)) return false;
      producer = true;
    }
    return producer;
  }

  for (const node of graph.nodes) {
    for (const { field, reference, guards } of reads(graph, node)) {
      if (SYSTEM_TEMPLATE_VARIABLES.has(reference) || reference === "context.variables") continue;
      if (guards.some((guard) => guardedWrite(guard, reference))) continue;
      const paths = cache.get(reference) ?? missingPaths(reference);
      cache.set(reference, paths);
      const gap = paths.get(node.id);
      if (
        !gap ||
        risks.some((r) => r.nodeId === node.id && r.field === field && r.reference === reference)
      )
        continue;
      const { path } = gap;
      const jump = path.findIndex((id) => teleports.has(id));
      const reason =
        jump > 0
          ? `${gap.reason}. Teleport leaves '${path[jump - 1]}' before its answer`
          : gap.reason;
      risks.push({ nodeId: node.id, field, reference, reason, path });
    }
  }
  return risks;
}
