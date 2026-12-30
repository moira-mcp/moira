/** Run the same catalog cases through a persisted local instance. Unlike graph-only
 * simulation, this observes the actual communication channel and rendered heading. */
import type { StepMutation, WorkflowGraph } from "@mcp-moira/workflow-engine";
import { openScenario, type Scenario } from "../fixtures/workflow-scenario.js";
import { migrateWorkflowGraph } from "@mcp-moira/workflow-engine/migration";
import { metadataRevision } from "@mcp-moira/shared";
import { substitute, type SimulationCase } from "./simulation-cases.js";

export const NOTIFICATION_TEST_USER = "notification-scenario-user";

/** Validate one catalog definition once. Only the unstarted state is shared. */
export async function prepareNotifications(workflow: WorkflowGraph) {
  const safe = new Set([
    "start",
    "condition",
    "agent-directive",
    "teleport",
    "end",
    "expression",
    "materialize",
    "user-notification",
  ]);
  if (workflow.nodes.some((node) => !safe.has(node.type)))
    throw new Error("Unsupported delivery handler");
  const graph = migrateWorkflowGraph(workflow).graph;
  const types = new Map(graph.nodes.map((node) => [node.id, node.type]));
  const base = await openScenario({ users: { [NOTIFICATION_TEST_USER]: "member" } });
  try {
    const { id, validation } = await base.services.workflow.save({
      graph,
      userId: NOTIFICATION_TEST_USER,
    });
    if (validation?.status !== "valid")
      throw new Error("Invalid catalog workflow: " + JSON.stringify(validation?.errors));
    const point = await base.snapshot();
    return (scenario: SimulationCase) => runNotificationScenario(point.copy(), id, types, scenario);
  } finally {
    await base.close();
  }
}

async function runNotificationScenario(
  env: Scenario,
  id: string,
  types: ReadonlyMap<string, string>,
  scenario: SimulationCase,
) {
  try {
    const delivery = scenario.delivery;
    if (!delivery) throw new Error("Missing delivery expectations");
    const gates: string[] = [];
    const actions = scenario.steps
      .filter((s) => "at" in s)
      .filter((s) => !("reject" in s && s.reject));

    const { repository, executor } = env.runtime;
    const stored = await repository.getWorkflowGraph(id, NOTIFICATION_TEST_USER);
    if (!stored) throw new Error("Missing scenario workflow");
    const executionId = await executor.startWorkflow(
      stored,
      scenario.given,
      NOTIFICATION_TEST_USER,
      delivery.note,
    );
    await executor.executeStep(executionId, undefined, undefined, {
      userId: NOTIFICATION_TEST_USER,
      createPresentation: true,
    });
    let named = false;
    for (const action of actions) {
      const execution = await repository.getExecution(executionId);
      if (!execution) throw new Error("Execution vanished");
      const nodeId = execution.currentNodeId!;
      if (execution.status === "completed" || action.at !== nodeId)
        throw new Error(`Expected ${action.at}, reached ${nodeId} on the persisted run`);
      if (execution.gateWaiting) gates.push(nodeId);
      if (delivery.title && !named && nodeId === delivery.title.at) {
        await repository.updateExecutionTaskTitle(
          executionId,
          NOTIFICATION_TEST_USER,
          execution.revision,
          metadataRevision(execution.taskIdentity ?? null),
          delivery.title.text,
        );
        named = true;
      }
      const attempt = await repository.getCurrentExecutionAttempt(
        executionId,
        NOTIFICATION_TEST_USER,
      );
      if (attempt?.state !== "presented") throw new Error("Missing presented attempt at " + nodeId);
      let refusal: string | undefined;
      const mutation: StepMutation = {
        userId: NOTIFICATION_TEST_USER,
        attemptId: attempt.attemptId,
        onAttemptOutcome: (_, commit) => {
          refusal = commit?.refusal?.message;
        },
      };
      const input =
        "teleportTo" in action
          ? undefined
          : substitute(action.input, "${executionId}", executionId);
      await executor.executeStep(
        executionId,
        input,
        "teleportTo" in action ? action.teleportTo : undefined,
        mutation,
      );
      if (refusal !== undefined)
        throw new Error(`The answer for ${nodeId} was rejected:\n${refusal}`);
    }
    const execution = (await repository.getExecution(executionId))!;
    if (execution.status !== "completed") {
      throw new Error(`The run did not finish. It is at ${execution.currentNodeId}`);
    }
    const route = (execution.visits ?? []).filter((visit) => !visit.adjusted).map((v) => v.nodeId);
    if (delivery.title && !named) {
      throw new Error(`Task title intake ${delivery.title.at} was never reached`);
    }
    const senders = route.filter((nodeId) => types.get(nodeId) === "user-notification");
    const delivered = env.messages.filter((m) => m.outcome === "delivered");
    if (senders.length !== delivered.length) {
      throw new Error(
        `${senders.length} notification nodes ran but ${delivered.length} messages were delivered`,
      );
    }
    return {
      executionId,
      route,
      gates,
      notifications: delivered.map((message, index) => ({
        nodeId: senders[index],
        text: message.text,
        format: message.format,
      })),
      taskIdentity: execution.taskIdentity ?? null,
      note: execution.note,
    };
  } finally {
    await env.close();
  }
}

/** The case specifies the heading style independently of the delivered format. */
export function deliveryProblems(
  workflow: WorkflowGraph,
  scenario: SimulationCase,
  run: Awaited<ReturnType<typeof runNotificationScenario>>,
) {
  const { title, noRequests, private: hidden = [] } = scenario.delivery!;
  const problems: string[] = [];
  const naming = title ? run.route.indexOf(title.at) : -1;
  const link = `https://scenario.test/app/executions/${run.executionId}`;
  let cursor = 0;
  for (const { nodeId, text } of run.notifications) {
    if (
      noRequests &&
      /\b(?:approve|reject|accept|rework)\b|your review|waiting for you|\?/iu.test(text)
    )
      problems.push(`${nodeId}: unexpected request for a decision`);
    if (hidden.some((value) => text.includes(value)))
      problems.push(`${nodeId}: private value in message`);
    if (!title) continue;
    cursor = run.route.indexOf(nodeId, cursor);
    const name = workflow.metadata.name + (cursor < naming ? "" : " · " + title.text);
    const expected = title.format === "plain" ? `${name}\n${link}` : `[${name}](${link})`;
    if (!text.startsWith(expected + "\n\n"))
      problems.push(`${nodeId}: expected heading ${expected}`);
    problems.push(...internalValues(text, workflow));
    cursor++;
  }
  return problems;
}

/** Every string enum value declared in the registry or a node's input schema. */
function enumValues(workflow: WorkflowGraph): string[] {
  const values = new Set<string>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.enum)) {
      for (const entry of record.enum) if (typeof entry === "string") values.add(entry);
    }
    Object.values(record).forEach(walk);
  };
  walk(workflow.variableRegistry ?? {});
  for (const node of workflow.nodes) walk((node as { inputSchema?: unknown }).inputSchema);
  return [...values];
}

/**
 * Internal values a person should never read in a notification: path syntax (relative with a file
 * extension, absolute, `./`/`~/`, or any path of three or more segments with a letter in it),
 * template syntax, the undefined placeholder, identifier-like node ids, registry keys and enum
 * values (those joined with `-` or `_`, matched as whole tokens), and an 8-hex run-id prefix.
 * Plain-word ids, keys and enum values (`end`, `tasks`, `complete`) cannot be told from prose and
 * are not scanned — and the validator's notification content warning does not flag them either
 * (it flags paths, raw node outputs and bare counters). A flow whose message interpolates an
 * enum-valued variable must assert in its own scenario that the delivered text words it. Returns
 * what it found.
 */
export function internalValues(text: string, workflow: WorkflowGraph): string[] {
  const found: string[] = [];
  const withoutUrls = text.replace(/https?:\/\/\S+/gu, " ");
  const pathForms = [
    /(?:^|[\s(`'"])((?:\.{1,2}\/|~\/|\/?[\w-]+\/[\w./-]*\.[A-Za-z][A-Za-z0-9]{0,5}\b)[\w./-]*)/u,
    /(?:^|[\s(`'"])(\/[\w.-]+\/[\w./-]*[A-Za-z][\w./-]*)/u,
    /(?:^|[\s(`'"])((?=[\w.-]*[A-Za-z])[\w.-]+\/[\w.-]+\/[\w./-]*)/u,
  ];
  for (const form of pathForms) {
    const path = form.exec(withoutUrls);
    if (path) {
      found.push(`path ${path[1]}`);
      break;
    }
  }
  if (text.includes("{{")) found.push("template syntax");
  if (text.includes("[[UNDEFINED_VARIABLE]]")) found.push("undefined placeholder");
  const identifiers = [
    ...workflow.nodes.map((node) => node.id),
    ...Object.keys(workflow.variableRegistry ?? {}),
    ...enumValues(workflow),
  ].filter((name) => /^[\w-]+$/u.test(name) && /[-_]/u.test(name));
  for (const name of new Set(identifiers)) {
    const pattern = new RegExp(`(?<![\\w-])${name}(?![\\w-])`, "u");
    if (pattern.test(withoutUrls)) found.push(`identifier ${name}`);
  }
  if (/(?<![\w/-])[0-9a-f]{8}(?![\w-])/u.test(withoutUrls)) found.push("run id prefix");
  return found;
}
