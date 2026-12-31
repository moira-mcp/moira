import { executionContainer, executionFixture } from "../../fixtures/execution.js";
import { afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { MCP_TEXT_KEYS } from "@mcp-moira/shared";
import { runWithContextAsync } from "@mcp-moira/shared/logging/context";
import { ServiceContainer } from "@mcp-moira/shared/services";
import {
  AGENT_LANGUAGE_REMINDER,
  installedWorkflowRegistrations,
  UniversalGraphExecutor,
  InMemoryRepository,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { requestContext } from "../../../packages/mcp-server/src/core/request-context.js";

beforeEach(() => {
  jest.replaceProperty(process, "env", { ...process.env });
  delete process.env.MOIRA_ENABLE_WORKFLOW_REMINDERS;
});
afterEach(() => {
  jest.restoreAllMocks();
});
function graph(systemReminder?: string): WorkflowGraph {
  return {
    id: randomUUID(),
    metadata: {
      name: "Language presentation",
      version: "1.0.0",
      description: "Current instructions",
    },
    ...(systemReminder === undefined ? {} : { systemReminder }),
    nodes: [
      { id: "start", type: "start", connections: { default: "task" } },
      {
        id: "task",
        type: "agent-directive",
        directive: "Produce the requested result",
        completionCondition: "Verified",
        inputSchema: {
          type: "object",
          properties: { answer: { type: "string" } },
          required: ["answer"],
          additionalProperties: false,
        },
        connections: { success: "end" },
      },
      { id: "end", type: "end" },
    ],
  };
}
function settings(values: Record<string, string>, enabled?: boolean) {
  const container = executionContainer();
  if (enabled !== undefined) container.register("workflowRemindersEnabled", () => enabled);
  jest
    .spyOn(container.resolve("globals"), "getValue")
    .mockImplementation(async (key) => values[key] ?? null);
  const lookup = jest.spyOn(container.resolve("mcpText"), "getSystemReminderWithOverride");
  return { lookup, ...container.resolve("runtime") };
}
const defaults = {
  [MCP_TEXT_KEYS.systemReminder]: "GLOBAL SENTINEL",
  [MCP_TEXT_KEYS.agentSystemReminder("cursor")]: "AGENT SENTINEL",
  [MCP_TEXT_KEYS.modelSystemReminder("cursor", "model")]: "MODEL SENTINEL",
};

describe("Actual execution reminder presentation", () => {
  test("only the installation reads the operator switch", async () => {
    const installed = new ServiceContainer(installedWorkflowRegistrations);
    try {
      const enabled = installed.resolve("workflowRemindersEnabled");
      expect(enabled()).toBe(false);
      process.env.MOIRA_ENABLE_WORKFLOW_REMINDERS = "true";
      expect(enabled()).toBe(true);
    } finally {
      await installed.close();
    }
  });

  test("isolates reminder choices on the same graph without installation access", async () => {
    const owned = settings(defaults, true);
    const independent = settings(defaults);
    const repository = new InMemoryRepository();
    const bare = { repository, executor: new UniversalGraphExecutor(repository) };
    const workflow = graph("WORKFLOW SENTINEL");
    const read = jest.fn(() => {
      throw new Error("No installation");
    });
    Object.defineProperty(process.env, "MOIRA_ENABLE_WORKFLOW_REMINDERS", {
      get: read,
      configurable: true,
    });
    const [authored, fallback, unconfigured] = await Promise.all(
      [owned, independent, bare].map(async ({ repository, executor }) => {
        await repository.saveWorkflow(workflow, "user");
        const id = await executor.startWorkflow(workflow, undefined, "user");
        return executor.executeStep(id);
      }),
    );
    expect(read).not.toHaveBeenCalled();
    expect(authored).toContain("WORKFLOW SENTINEL");
    expect(authored).not.toContain("GLOBAL SENTINEL");
    expect(fallback).toContain("GLOBAL SENTINEL");
    expect(fallback).not.toContain("WORKFLOW SENTINEL");
    expect(unconfigured).toContain(AGENT_LANGUAGE_REMINDER);
    expect(unconfigured).not.toContain("WORKFLOW SENTINEL");
  });

  test.each<{
    name: string;
    values: Record<string, string>;
    context?: { agent?: string; model?: string };
    authored?: string;
    enableWorkflowReminder?: boolean;
    selected?: string;
  }>([
    {
      name: "global",
      values: { [MCP_TEXT_KEYS.systemReminder]: defaults[MCP_TEXT_KEYS.systemReminder] },
      selected: "GLOBAL SENTINEL",
    },
    { name: "agent", values: defaults, context: { agent: "cursor" }, selected: "AGENT SENTINEL" },
    {
      name: "model",
      values: defaults,
      context: { agent: "cursor", model: "model" },
      selected: "MODEL SENTINEL",
    },
    {
      name: "authored reminder ignored by default",
      values: defaults,
      authored: "WORKFLOW SENTINEL",
      selected: "GLOBAL SENTINEL",
    },
    {
      name: "disabled workflow override preserves model selection",
      values: defaults,
      context: { agent: "cursor", model: "model" },
      authored: "WORKFLOW SENTINEL",
      selected: "MODEL SENTINEL",
    },
    {
      name: "authored reminder enabled",
      enableWorkflowReminder: true,
      values: defaults,
      context: { agent: "cursor", model: "model" },
      authored: "WORKFLOW SENTINEL",
      selected: "WORKFLOW SENTINEL",
    },
    {
      name: "empty model override",
      values: { ...defaults, [MCP_TEXT_KEYS.modelSystemReminder("cursor", "model")]: "" },
      context: { agent: "cursor", model: "model" },
      selected: undefined,
    },
    { name: "missing settings", values: {}, selected: undefined },
    {
      name: "empty authored reminder",
      enableWorkflowReminder: true,
      values: { [MCP_TEXT_KEYS.systemReminder]: "GLOBAL SENTINEL" },
      authored: "",
      selected: "GLOBAL SENTINEL",
    },
  ])(
    "$name keeps reminder selection while adding universal language guidance",
    async ({ values, context, authored, selected, enableWorkflowReminder }) => {
      const { lookup, repository, executor } = settings(values, enableWorkflowReminder);
      const workflow = graph(authored);
      await repository.saveWorkflow(workflow, "user");
      const executionId = await executor.startWorkflow(workflow, undefined, "user");
      const response = await runWithContextAsync(context ?? {}, () =>
        executor.executeStep(executionId),
      );
      expect(response).toContain("Your next task: Produce the requested result");
      expect(response).toContain("Success criteria: Verified");
      expect(response).toContain(AGENT_LANGUAGE_REMINDER);
      for (const reminder of [
        "GLOBAL SENTINEL",
        "AGENT SENTINEL",
        "MODEL SENTINEL",
        "WORKFLOW SENTINEL",
      ]) {
        if (reminder === selected) expect(response).toContain(reminder);
        else expect(response).not.toContain(reminder);
      }
      if (enableWorkflowReminder && authored) expect(lookup).not.toHaveBeenCalled();
    },
  );

  test.each([
    [{ metadata: { displayName: "Review draft" }, progressActiveLabel: "Other" }, "Review draft"],
    [{ progressActiveLabel: "Review {{subject}}" }, "Review draft"],
    [
      { metadata: { description: "Review\ndraft" }, progressActiveLabel: "{{missing}}" },
      "Review draft",
    ],
    [{ progressActiveContent: { summary: "Review {{subject}}" } }, "Review draft"],
    [
      { progressActiveLabel: "{{missing}}", progressActiveContent: { summary: "Review draft" } },
      "Review draft",
    ],
    [
      { metadata: { description: "Description" }, progressActiveContent: { summary: "Summary" } },
      "Description",
    ],
    [{}, "task"],
  ] as const)(
    "heads the directive with its own label and puts jumps before reminders",
    async (fields, heading) => {
      const { repository, executor } = settings({}, true);
      const workflow = graph("AUTHORED REMINDER");
      workflow.progress = { nodes: [{ id: "work", label: "Work", content: { summary: "Work" } }] };
      Object.assign(workflow.nodes[1], { progressNodeId: "work" }, fields);
      workflow.nodes.push({
        id: "revise",
        type: "teleport",
        hint: "Revise the draft",
        directive: "Revise",
        completionCondition: "Done",
        connections: { success: "task" },
      });
      await repository.saveWorkflow(workflow, "user");
      const executionId = await executor.startWorkflow(workflow, { subject: "draft" }, "user");
      const response = await executor.executeStep(executionId);
      expect(response).toContain(
        `Step: ${heading}\n\nYour next task: Produce the requested result`,
      );
      expect(response).toMatch(
        /Success criteria:[\s\S]+Available Teleport Jumps[\s\S]+Revise the draft[\s\S]+AUTHORED REMINDER/u,
      );
    },
  );

  test("a return shows the latest selected outcome across routing steps without replaying answers", async () => {
    const { repository, executor, recover } = executionFixture();
    const workflow = graph("Keep working");
    const task = workflow.nodes[1];
    if (task.type !== "agent-directive") throw new Error("Missing task");
    task.directive = "Review{{#if task.report}} using {{task.report}}{{/if}}";
    task.inputSchema = {
      type: "object",
      properties: { answer: { type: "string" }, report: { type: "string" } },
      required: ["answer", "report"],
    };
    task.connections.success = "decision";
    workflow.nodes.push(
      {
        id: "decision",
        type: "condition",
        cases: [
          {
            when: { operator: "eq", left: { contextPath: "task.answer" }, right: "again" },
            output: "repair",
          },
        ],
        connections: { repair: "advance", default: "advance" },
        connectionLabels: {
          repair: { label: "Revise the draft", cycle: { cause: "Needs work", exit: "Approved" } },
          default: "Check the next draft",
        },
      },
      {
        id: "advance",
        type: "expression",
        expressions: ["position = 1"],
        connections: { default: "task" },
      },
    );
    await repository.saveWorkflow(workflow, "user");
    const id = await executor.startWorkflow(workflow, undefined, "user");
    const first = await executor.executeStep(id, undefined, undefined, {
      userId: "user",
      createPresentation: true,
    });
    expect(first).not.toContain("Incoming route:");
    const answer = async (value: string, report = "review.md") => {
      const { attemptId } = (await repository.getCurrentExecutionAttempt(id, "user"))!;
      return executor.executeStep(id, { answer: value, report }, undefined, {
        userId: "user",
        attemptId,
      });
    };
    const repair = await answer("again");
    expect(repair).toContain("Incoming route: task.success → decision.repair (Revise the draft)");
    const resumed = await answer("again");
    expect(resumed).toContain("decision.repair (Revise the draft)");
    expect(resumed).toContain("Your next task: Review using review.md");
    expect(await executor.presentCurrentStep(id)).toBe(resumed);

    const next = await answer("private draft text", "next.md");
    expect(next).toContain("Your next task: Review using next.md");
    expect(next).not.toContain("review.md");
    expect(next).toContain("decision.default (Check the next draft)");
    expect(next).not.toContain("Revise the draft");
    expect(next).not.toContain("private draft text");

    const paused = (await repository.getExecution(id))!;
    task.completionCondition = "Review completed";
    const condition = workflow.nodes.find((node) => node.id === "decision")!;
    condition.connectionLabels = { default: "Revise the draft" };
    await repository.saveWorkflow(workflow, "user");
    const recovered = await recover(paused, "task", {});
    expect(recovered).toMatchObject({
      outcome: "recovered",
      result: { presentation: expect.stringContaining("decision.default") },
    });
    if (recovered.outcome !== "recovered") throw new Error("Expected recovery");
    expect(recovered.result.presentation).not.toContain("Revise the draft");
  });

  test("long explanations do not hide a decision between matching route endpoints", async () => {
    const workflow = graph("Review");
    const source = workflow.nodes[1];
    if (source.type !== "agent-directive") throw new Error("Missing task");
    source.connections.success = "decision";
    const label =
      "Check the reported outcome against the approved scope, including any outstanding changes to the original instructions.";
    source.connectionLabels = { success: label };
    for (const [id, next] of [
      ["decision", "policy"],
      ["policy", "scope"],
      ["scope", "task"],
    ]) {
      workflow.nodes.push({
        type: "condition",
        id,
        cases: [
          {
            when: { operator: "eq", left: { contextPath: "task.answer" }, right: id },
            output: "repair",
          },
        ],
        connections: { repair: next, default: next },
        connectionLabels: { repair: label, default: label },
      });
    }
    const { repository, executor } = executionFixture();
    await repository.saveWorkflow(workflow, "user");
    const id = await executor.startWorkflow(workflow, undefined, "user");
    await executor.executeStep(id);
    const repair = await executor.executeStep(id, { answer: "decision" });
    const other = await executor.executeStep(id, { answer: "private text" });
    expect(repair).toContain("task.success → decision.repair → policy.default → scope.default");
    expect(other).toContain("task.success → decision.default → policy.default → scope.default");
    expect(other).not.toContain("private text");
  });

  test("lookup failure cannot remove universal language guidance", async () => {
    const { lookup, repository, executor } = settings({});
    lookup.mockRejectedValue(new Error("Controlled settings outage"));
    const workflow = graph();
    await repository.saveWorkflow(workflow, "user");
    const executionId = await executor.startWorkflow(workflow, undefined, "user");
    expect(await executor.executeStep(executionId)).toContain(AGENT_LANGUAGE_REMINDER);
  });

  test("normal, resumed and replayed responses preserve durable bytes and original attempt identity", async () => {
    let enabled = true;
    const {
      engine,
      workflow: { repository, executor },
    } = executionContainer()
      .register("workflowRemindersEnabled", () => enabled)
      .resolve("tools");
    const workflow = graph("AUTHORED REMINDER");
    await repository.saveWorkflow(workflow, "user");
    const executionId = await executor.startWorkflow(workflow, undefined, "user");
    const normal = await executor.executeStep(executionId, undefined, undefined, {
      userId: "user",
      createPresentation: true,
    });
    const current = (await repository.getCurrentExecutionAttempt(executionId, "user"))!;
    const original = structuredClone(current);
    const state = structuredClone(await repository.getExecution(executionId));
    expect(original.response).toContain("AUTHORED REMINDER");
    enabled = false;
    expect(original.response).not.toContain(AGENT_LANGUAGE_REMINDER);
    expect(await executor.presentCurrentStep(executionId)).toBe(normal);
    expect(await executor.presentCurrentStep(executionId)).toBe(normal);
    expect(
      await requestContext.run({ userId: "user" }, () => engine.getCurrentStep(executionId)),
    ).toBe(normal);
    expect(normal.split(AGENT_LANGUAGE_REMINDER)).toHaveLength(2);
    expect(await repository.getExecutionAttempt(current.attemptId)).toEqual(original);
    expect(await repository.getExecution(executionId)).toEqual(state);
    const next = await executor.startWorkflow(workflow, undefined, "user");
    expect(await executor.executeStep(next)).not.toContain("AUTHORED REMINDER");
    const completion = await executor.executeStep(executionId, { answer: "готово" }, undefined, {
      userId: "user",
      attemptId: current.attemptId,
    });
    const receipt = structuredClone(await repository.getExecutionAttempt(current.attemptId));
    const completedState = structuredClone(await repository.getExecution(executionId));
    expect(completion).toContain("Workflow completed successfully");
    expect(completion).toContain(AGENT_LANGUAGE_REMINDER);
    expect(receipt!.response).not.toContain(AGENT_LANGUAGE_REMINDER);
    expect(
      await executor.executeStep(executionId, { answer: "готово" }, undefined, {
        userId: "user",
        attemptId: current.attemptId,
      }),
    ).toBe(completion);
    expect(await repository.getExecutionAttempt(current.attemptId)).toEqual(receipt);
    expect(await repository.getExecution(executionId)).toEqual(completedState);
  });

  test("prepared-start receipt presentation adds guidance without rewriting its stored result", async () => {
    const {
      engine,
      workflow: { repository },
    } = executionContainer().resolve("tools");
    const workflow = graph();
    await repository.saveWorkflow(workflow, "user");
    await requestContext.run({ userId: "user" }, async () => {
      const prepared = await engine.prepareWorkflowStart(workflow.id!, {
        note: null,
        parentExecutionId: null,
        skipNotificationCheck: true,
      });
      const attemptId = prepared.match(/Start attempt ID:\s*([a-f0-9-]+)/i)![1];
      expect(prepared).toContain(AGENT_LANGUAGE_REMINDER);
      const first = await engine.rejectPreparedWorkflowStart(
        attemptId,
        "Original precondition result",
      );
      const original = structuredClone((await repository.getExecutionAttempt(attemptId))!);
      expect(original.response).toBe("Original precondition result");
      expect(first).toContain(AGENT_LANGUAGE_REMINDER);
      expect(await engine.replayPreparedWorkflowStart(original)).toBe(first);
      expect(await engine.executePreparedWorkflowStart(attemptId, workflow)).toBe(first);
      expect(await repository.getExecutionAttempt(attemptId)).toEqual(original);
      expect(await repository.getExecution(original.reservedExecutionId!)).toBeNull();
    });
  });
});
