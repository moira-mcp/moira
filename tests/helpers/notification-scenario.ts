/**
 * Runs a bundled flow the way the server runs it — `UniversalGraphExecutor` over a repository that
 * saves every execution — and captures every notification a person would receive, on the same
 * delivery path (the active communication registry). Ordered answers come from the same external cases as the local simulator.
 *
 * Unlike `scenario-runner.ts`, which drives the stateless engine with an unsaved context, this
 * harness has a real run: independent task identity and note, a persisted route and the live run a notification reads,
 * so a scenario can assert the delivered text itself.
 */

import {
  InMemoryRepository,
  MaterializeHandler,
  registerActiveCommunicationChannel,
  runPageUrl,
  unregisterActiveCommunicationChannel,
  type PortableCommunicationMessage,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { migrateWorkflowGraph } from "@mcp-moira/workflow-engine/migration";
import { metadataRevision } from "@mcp-moira/shared";
import { substitute, type SimulationCase } from "./simulation-cases.js";
import { UniversalGraphExecutor } from "../../packages/workflow-engine/src/core/universal-graph-executor.js";

export const NOTIFICATION_TEST_USER = "notification-scenario-user";

/** Replay accepted answers through the persisted executor. The isolated run owns
 * rejected attempts and their exact validation diagnostics. */
export async function runNotificationScenario(workflow: WorkflowGraph, scenario: SimulationCase) {
  const delivery = scenario.delivery;
  if (!delivery) throw new Error("Missing delivery expectations");
  const actions = scenario.steps
    .filter((s) => "at" in s)
    .filter((s) => !("reject" in s && s.reject));
  const gates: string[] = [];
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
  const repository = new InMemoryRepository();
  await repository.saveWorkflow(graph, NOTIFICATION_TEST_USER);
  const executor = new UniversalGraphExecutor(repository);
  // Materialize grants live in the token store; a scenario only needs the node to pass.
  const engine = (
    executor as unknown as { graphEngine: { nodeHandlers: Map<string, MaterializeHandler> } }
  ).graphEngine;
  engine.nodeHandlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "notification-scenario-token" },
      () => "https://moira.example",
    ),
  );
  const types = new Map(graph.nodes.map((node) => [node.id, node.type]));

  const delivered: PortableCommunicationMessage[] = [];
  const channelId = `test.notification-scenario.${Math.random().toString(36).slice(2)}`;
  registerActiveCommunicationChannel({
    id: channelId,
    provider: channelId,
    capabilities: { text: true, image: true, document: true, trusted: false },
    metadata: { title: "Capturing", origin: "builtin", settingKeys: [] },
    isConfigured: async () => true,
    deliver: async (message) => {
      delivered.push(message);
    },
  });

  try {
    const executionId = await executor.startWorkflow(
      graph,
      scenario.given,
      NOTIFICATION_TEST_USER,
      delivery.note,
    );
    let named = false;
    // Starting the persisted executor leaves it at start until its first cycle.
    await executor.executeStep(executionId);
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
      const response =
        "teleportTo" in action
          ? await executor.executeStep(executionId, undefined, action.teleportTo)
          : await executor.executeStep(
              executionId,
              substitute(action.input, "${executionId}", executionId),
            );
      if (
        /VALIDATION ERROR/u.test(response) &&
        types.get(nodeId) !== "materialize" &&
        (await repository.getExecution(executionId))?.currentNodeId === nodeId
      )
        throw new Error(`The answer for ${nodeId} was rejected:\n${response}`);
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
    unregisterActiveCommunicationChannel(channelId);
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
  const link = runPageUrl({ executionId: run.executionId });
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
