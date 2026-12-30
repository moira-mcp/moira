import { beforeAll, afterEach, describe, expect, jest, test } from "@jest/globals";
import { stepMutationFingerprint, type WorkflowGraph } from "@mcp-moira/workflow-engine";
import { AuditAction, getDatabase, getSqliteInstance, user } from "@mcp-moira/shared";
import {
  integrationTools,
  memoryTools,
  memoryContainer,
  createTestMoira,
} from "../fixtures/runtime.js";
import { requestContext } from "../../packages/mcp-server/src/core/request-context.js";
import { getSessionInfo } from "../../packages/mcp-server/src/tools/get-session-info.js";
import { manageSettings } from "../../packages/mcp-server/src/tools/manage-settings.js";
import { executeStep } from "../../packages/mcp-server/src/tools/execute-step.js";

const USER_ID = "replay-boundary-user";

async function historicalUnknown(
  branch: "direct" | "conditional" | "authored" | "external" | "nested-playbook" = "direct",
) {
  const tools = memoryTools({ db: getDatabase() });
  const { repository } = tools.workflow;
  const graph: WorkflowGraph = {
    id: `historical-unknown-${branch}`,
    metadata: { name: "Historical unknown", version: "1.0.0", description: "Retry fixture" },
    variableRegistry: { progress: { type: "string", description: "Implementation progress" } },
    nodes: [
      { type: "start", id: "start", connections: { default: "ready" } },
      {
        type: "agent-directive",
        id: "ready",
        directive: "Report readiness",
        completionCondition: "Ready",
        inputSchema: {
          type: "object",
          properties: { ready: { type: "boolean" } },
          required: ["ready", "progress"],
          globalInputs: ["progress"],
          additionalProperties: false,
        },
        ...(branch === "authored"
          ? {
              cases: [
                {
                  when: { operator: "eq", left: { contextPath: "ready.ready" }, right: true },
                  output: "accepted",
                },
              ],
            }
          : {}),
        connections: {
          success:
            branch === "direct" || branch === "nested-playbook"
              ? "next"
              : branch === "external"
                ? "notify"
                : "check",
          accepted: "next",
        },
      },
      {
        type: "condition",
        id: "check",
        cases: [
          { when: { operator: "eq", left: { contextPath: "ready" }, right: true }, output: "yes" },
        ],
        connections: { yes: branch === "external" ? "notify" : "next", default: "ready" },
      },
      {
        type: "user-notification",
        id: "notify",
        message: "External delivery",
        connections: { default: "next" },
      },
      {
        type: "agent-directive",
        id: "next",
        directive:
          branch === "nested-playbook"
            ? "{{#if ready.ready}}{{playbook:retry-policy}}{{/if}}"
            : "Continue accepted work",
        completionCondition: "Done",
        connections: { success: "end" },
      },
      { type: "end", id: "end" },
    ],
  };
  const saveClock = jest.spyOn(Date, "now").mockReturnValue(1_000);
  try {
    await repository.saveWorkflow(graph, USER_ID);
  } finally {
    saveClock.mockRestore();
  }
  const engine = tools.engine;
  const executionId = await engine.executor.startWorkflow(graph, undefined, USER_ID);
  const presentation = await engine.executor.executeStep(executionId, undefined, undefined, {
    userId: USER_ID,
    createPresentation: true,
  });
  const attemptId = presentation.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1];
  const execution = (await repository.getExecution(executionId))!;
  const attempt = (await repository.getExecutionAttempt(attemptId))!;
  const input = { ready: true, progress: "Implemented" };
  const claim = await repository.claimExecutionAttempt({
    attemptId,
    userId: USER_ID,
    executionId,
    executionRevision: execution.revision,
    nodeId: "ready",
    workflowId: graph.id!,
    continuationDigest: attempt.continuationDigest!,
    inputFingerprint: stepMutationFingerprint(input),
    ownerId: "original-owner",
    now: attempt.createdAt + 1,
    leaseMs: 30_000,
  });
  expect(claim.kind).toBe("claimed");
  await repository.reconcileExpiredExecutionAttempts(attempt.createdAt + 30_002);
  expect(await repository.getExecutionAttempt(attemptId)).toMatchObject({
    state: "outcome_unknown",
    inputFingerprint: stepMutationFingerprint(input),
  });
  const submit = (answer = input) =>
    requestContext.run({ userId: USER_ID }, () =>
      executeStep({ processId: executionId, attemptId, input: answer }, tools),
    );
  return { repository, graph, execution, executionId, attemptId, claim, submit };
}

describe("replay-safe step MCP boundary", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  beforeAll(async () => {
    const now = new Date().toISOString();
    await getDatabase()
      .insert(user)
      .values({
        id: USER_ID,
        email: `${USER_ID}@example.test`,
        handle: USER_ID,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();
  });

  test("memory tools audit a completed run and a replay on their own connection", async () => {
    const logOwner = createTestMoira();
    const container = memoryContainer(getDatabase());
    try {
      const audit = logOwner.resolve("audit");
      const now = new Date().toISOString();
      await logOwner
        .resolve("db")
        .insert(user)
        .values({
          id: USER_ID,
          email: USER_ID + "@example.test",
          handle: USER_ID,
          createdAt: now,
          updatedAt: now,
        });
      const tools = container.register("audit", audit).resolve("tools");
      const { repository } = tools.workflow;
      const workflow: WorkflowGraph = {
        id: "audit-memory-run",
        metadata: {
          name: "Memory audit",
          version: "1.0.0",
          description: "Audit without a durable run",
        },
        nodes: [
          { type: "start", id: "start", connections: { default: "ask" } },
          {
            type: "agent-directive",
            id: "ask",
            directive: "Review",
            completionCondition: "Ready",
            connections: { success: "confirm" },
          },
          {
            type: "agent-directive",
            id: "confirm",
            directive: "Confirm",
            completionCondition: "Done",
            connections: { success: "end" },
          },
          { type: "end", id: "end" },
        ],
      };
      await repository.saveWorkflow(workflow, USER_ID);
      await repository.createSettingDefinition({
        key: "example.appearance",
        label: "Appearance",
        category: "example",
        type: "string",
        adminOnly: false,
        protected: false,
        required: false,
      });
      await requestContext.run({ userId: USER_ID }, async () => {
        const key = "example.appearance";
        expect(await manageSettings({ action: "set", key, value: "light" }, tools)).toMatchObject({
          success: true,
        });
        expect(await manageSettings({ action: "get", key }, tools)).toMatchObject({
          success: true,
          data: { [key]: "light" },
        });
        const first = await tools.engine.startWorkflow(workflow.id!);
        const id = first.match(/Process ID:\s*([a-f0-9-]+)/i)?.[1];
        if (!id) throw new Error("Expected a started run");
        const current = await getSessionInfo({ action: "current_step", executionId: id }, tools);
        const attemptId = String(current.data).match(/Step attempt ID:\s*([a-f0-9-]+)/i)?.[1];
        if (!attemptId) throw new Error("Expected a current step");
        const step = () => executeStep({ processId: id, attemptId, input: {} }, tools);
        const original = await step();
        expect(original.success).toBe(true);
        expect(await step()).toEqual(original);
        const next = (await repository.getCurrentExecutionAttempt(id, USER_ID))!;
        expect(
          (await executeStep({ processId: id, attemptId: next.attemptId, input: {} }, tools))
            .success,
        ).toBe(true);
        expect(await audit.countByActionAndResourceId(AuditAction.EXECUTION_START, id)).toBe(1);
        expect(await audit.countByActionAndResourceId(AuditAction.EXECUTION_STEP, id)).toBe(1);
        const entries = await audit.list({ resourceId: id });
        expect(
          entries.some(
            (e) =>
              e.action === AuditAction.EXECUTION_STEP_ATTEMPT &&
              JSON.parse(e.metadata!).outcome === "safe_replay",
          ),
        ).toBe(true);
        const completed = entries.filter((e) => e.action === AuditAction.EXECUTION_COMPLETE);
        expect(completed).toHaveLength(1);
        expect(JSON.parse(completed[0].metadata!)).toMatchObject({ totalSteps: 1 });
        expect(
          getSqliteInstance().prepare("SELECT action FROM auditLog WHERE resourceId=?").all(id),
        ).toEqual([]);
      });
    } finally {
      await container.close();
      await logOwner.close();
    }
  });

  test("SQLite resumes an original-format unknown attempt and durably fences its former owner", async () => {
    const tools = integrationTools();
    const { repository } = tools.workflow;
    const definition: WorkflowGraph = {
      metadata: {
        name: "SQLite historical retry",
        version: "1.0.0",
        description: "Persisted original attempt",
      },
      nodes: [
        { type: "start", id: "start", connections: { default: "ready" } },
        {
          type: "agent-directive",
          id: "ready",
          directive: "Report readiness",
          completionCondition: "Ready",
          inputSchema: {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
          },
          connections: { success: "next" },
        },
        {
          type: "agent-directive",
          id: "next",
          directive: "Continue persisted work",
          completionCondition: "Done",
          connections: { success: "end" },
        },
        { type: "end", id: "end" },
      ],
    };
    const workflowId = (
      await tools.workflow.bindings.services.workflow.save({
        graph: definition,
        userId: USER_ID,
        visibility: "private",
      })
    ).id;
    // The persisted historical definition predates its attempt, independently of machine speed.
    getSqliteInstance()
      .prepare("UPDATE workflow SET createdAt = ?, updatedAt = ? WHERE id = ?")
      .run(1_000, 1_000, workflowId);
    const graph = (await repository.getWorkflowGraph(workflowId, USER_ID))!;
    const engine = tools.engine;
    const executionId = await engine.executor.startWorkflow(graph, undefined, USER_ID);
    const presentation = await engine.executor.executeStep(executionId, undefined, undefined, {
      userId: USER_ID,
      createPresentation: true,
    });
    const attemptId = presentation.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1];
    const execution = (await repository.getExecution(executionId))!;
    const original = (await repository.getExecutionAttempt(attemptId))!;
    const storedWorkflow = getSqliteInstance()
      .prepare("SELECT updatedAt FROM workflow WHERE id = ?")
      .get(workflowId) as { updatedAt: number };
    expect(storedWorkflow.updatedAt).toBe(1_000);
    expect(original.createdAt).toBeGreaterThan(storedWorkflow.updatedAt);
    const input = { answer: "ready" };
    const fingerprint = stepMutationFingerprint(input);
    const claim = await repository.claimExecutionAttempt({
      attemptId,
      userId: USER_ID,
      executionId,
      executionRevision: execution.revision,
      nodeId: "ready",
      workflowId: graph.id!,
      continuationDigest: original.continuationDigest!,
      inputFingerprint: fingerprint,
      ownerId: "original-sqlite-owner",
      now: original.createdAt + 1,
      leaseMs: 30_000,
    });
    expect(claim.kind).toBe("claimed");
    await repository.reconcileExpiredExecutionAttempts(original.createdAt + 30_002);
    expect(await repository.getExecutionAttempt(attemptId)).toMatchObject({
      state: "outcome_unknown",
      requestPayload: null,
      inputFingerprint: fingerprint,
    });
    const result = await requestContext.run({ userId: USER_ID }, () =>
      executeStep({ processId: executionId, attemptId, input }, tools),
    );
    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        data: expect.stringContaining("Continue persisted work"),
      }),
    );
    const reopenedRepository = integrationTools().workflow.repository;
    const receipt = (await reopenedRepository.getExecutionAttempt(attemptId))!;
    expect(receipt).toMatchObject({
      state: "completed",
      response: expect.stringContaining("Continue persisted work"),
      nextAttemptId: expect.any(String),
    });
    expect(result.data).toContain(receipt.response);
    expect(await reopenedRepository.getExecutionAttempt(receipt.nextAttemptId!)).toMatchObject({
      state: "presented",
      executionId,
      nodeId: "next",
    });
    expect(
      await repository.completeExecutionAttempt({
        attemptId,
        ownerId: "original-sqlite-owner",
        fence: claim.kind === "claimed" ? claim.fence : 0,
        inputFingerprint: fingerprint,
        execution,
        expectedExecution: execution,
        response: "late original SQLite owner",
      }),
    ).toBe(false);
    const after = await repository.getExecution(executionId);
    expect(after).toMatchObject({ currentNodeId: "next", revision: execution.revision + 1 });
    expect(
      await requestContext.run({ userId: USER_ID }, () =>
        executeStep({ processId: executionId, attemptId, input }, tools),
      ),
    ).toEqual(result);
    expect(await repository.getExecution(executionId)).toEqual(after);
  });

  test.each(["direct", "authored"] as const)(
    "historical unknown %s transition resumes once on the same execution and replays its receipt",
    async (branch) => {
      const fixture = await historicalUnknown(branch);
      const { repository, executionId, execution, attemptId, submit, claim } = fixture;
      const [left, right] = await Promise.all([submit(), submit()]);
      expect(left).toEqual(
        expect.objectContaining({
          success: true,
          data: expect.stringContaining("Continue accepted work"),
        }),
      );
      expect(right).toEqual(left);
      const resumed = await repository.getExecution(executionId);
      expect(resumed).toMatchObject({
        executionId,
        currentNodeId: "next",
        revision: execution.revision + 1,
      });
      expect(await submit()).toEqual(left);
      expect(await repository.getExecution(executionId)).toEqual(resumed);
      expect(
        await repository.completeExecutionAttempt({
          attemptId,
          ownerId: "original-owner",
          fence: claim.kind === "claimed" ? claim.fence : 0,
          inputFingerprint: stepMutationFingerprint({ ready: true, progress: "Implemented" }),
          execution,
          expectedExecution: execution,
          response: "late old owner",
        }),
      ).toBe(false);
      expect((await submit({ ready: false, progress: "Implemented" })).error).toContain(
        "ATTEMPT_CONFLICT",
      );
    },
  );

  test("historical unknown rejects a changed original answer without changing state", async () => {
    const { repository, executionId, attemptId, submit } = await historicalUnknown();
    const before = await repository.getExecution(executionId);
    const attempt = await repository.getExecutionAttempt(attemptId);
    const result = await submit({ ready: false, progress: "Implemented" });
    expect(result.success).toBe(false);
    expect(result.error).toContain("ATTEMPT_CONFLICT");
    expect(await repository.getExecution(executionId)).toEqual(before);
    expect(await repository.getExecutionAttempt(attemptId)).toEqual(attempt);
  });

  test.each(["external", "conditional", "nested-playbook"] as const)(
    "historical unknown preserves refusal for %s traversal outside a direct transition",
    async (branch) => {
      const { repository, executionId, attemptId, submit } = await historicalUnknown(branch);
      const before = await repository.getExecution(executionId);
      const result = await submit();
      expect(result.success).toBe(false);
      expect(result.error).toContain("ATTEMPT_OUTCOME_UNKNOWN");
      expect(await repository.getExecution(executionId)).toEqual(before);
      expect((await repository.getExecutionAttempt(attemptId))?.state).toBe("outcome_unknown");
    },
  );

  test("historical unknown preserves refusal after a downstream directive changes", async () => {
    const { repository, graph, executionId, submit } = await historicalUnknown();
    const next = graph.nodes.find((node) => node.id === "next")!;
    if (next.type !== "agent-directive") throw new Error("Fixture next is not a directive");
    next.directive = "Changed downstream obligation";
    await repository.saveWorkflow(graph, USER_ID);
    const before = await repository.getExecution(executionId);
    const result = await submit();
    expect(result.success).toBe(false);
    expect(await repository.getExecution(executionId)).toEqual(before);
  });

  test("historical unknown refuses a graph edited and reverted after the attempt was presented", async () => {
    const { repository, graph, executionId, attemptId, submit } = await historicalUnknown();
    const changed = structuredClone(graph);
    const next = changed.nodes.find((node) => node.id === "next")!;
    if (next.type !== "agent-directive") throw new Error("Fixture next is not a directive");
    next.directive = "Temporary different obligation";
    await repository.saveWorkflow(changed, USER_ID);
    await repository.saveWorkflow(graph, USER_ID);
    const before = await repository.getExecution(executionId);
    const result = await submit();
    expect(result.success).toBe(false);
    expect(result.error).toContain("ATTEMPT_OUTCOME_UNKNOWN");
    expect(await repository.getExecution(executionId)).toEqual(before);
    expect((await repository.getExecutionAttempt(attemptId))?.state).toBe("outcome_unknown");
  });

  test("parses input, carries the attempt, replays exactly, and formats conflicts as MCP errors", async () => {
    const tools = memoryTools({ db: getDatabase() });
    const { repository } = tools.workflow;
    const graph: WorkflowGraph = {
      id: "replay-boundary-workflow",
      metadata: { name: "Boundary", version: "1.0.0", description: "Boundary test" },
      nodes: [
        { type: "start", id: "start", connections: { default: "task" } },
        {
          type: "agent-directive",
          id: "task",
          directive: "Provide answer",
          completionCondition: "Answer provided",
          inputSchema: {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
            additionalProperties: false,
          },
          connections: { success: "end" },
        },
        { type: "end", id: "end" },
      ],
    };
    await repository.saveWorkflow(graph, USER_ID);
    const engine = tools.engine;
    const executionId = await engine.executor.startWorkflow(graph, undefined, USER_ID);
    const claims = jest.spyOn(repository, "claimExecutionAttempt");
    const presentation = await engine.executor.executeStep(executionId, undefined, undefined, {
      userId: USER_ID,
      createPresentation: true,
    });
    const attemptId = presentation.match(/Step attempt ID:\s*([a-f0-9-]+)/i)?.[1];
    expect(attemptId).toBeDefined();
    const initialAttemptId = claims.mock.calls[0][0].attemptId;
    expect(await repository.getExecutionAttempt(initialAttemptId)).toMatchObject({
      state: "completed",
      nodeId: "start",
      nextAttemptId: attemptId,
    });

    const preHotfixMetadataState = (await repository.getExecution(executionId))!;
    preHotfixMetadataState.note = "metadata changed by an older server";
    await repository.saveExecution(preHotfixMetadataState);
    const stale = await requestContext.run({ userId: USER_ID }, () =>
      executeStep(
        { processId: executionId, attemptId: attemptId!, input: { answer: "ok" } },
        tools,
      ),
    );
    expect(stale.success).toBe(false);
    expect(stale.error).toContain("ATTEMPT_STALE");
    expect(stale.error).toContain("execution({ action: 'current_step'");
    expect(stale.error?.toLowerCase()).not.toContain("stop");
    const recovered = await requestContext.run({ userId: USER_ID }, () =>
      engine.getCurrentStep(executionId),
    );
    const recoveredAttemptId = recovered.match(/Step attempt ID:\s*([a-f0-9-]+)/i)?.[1];
    expect(recoveredAttemptId).toBe(attemptId);

    const original = await requestContext.run({ userId: USER_ID }, () =>
      executeStep(
        {
          processId: executionId,
          attemptId: recoveredAttemptId!,
          input: "{answer: 'ok'}",
        },
        tools,
      ),
    );
    expect(original).toEqual(
      expect.objectContaining({ success: true, data: expect.stringContaining("completed") }),
    );
    const replay = await requestContext.run({ userId: USER_ID }, () =>
      executeStep(
        { processId: executionId, attemptId: attemptId!, input: { answer: "ok" } },
        tools,
      ),
    );
    expect(replay).toEqual(original);

    const conflict = await requestContext.run({ userId: USER_ID }, () =>
      executeStep(
        { processId: executionId, attemptId: attemptId!, input: { answer: "changed" } },
        tools,
      ),
    );
    expect(conflict.success).toBe(false);
    expect(conflict.error).toContain("ATTEMPT_CONFLICT");
    expect(conflict.error).toContain("execution({ action: 'current_step'");
    expect(conflict.error).toContain("Do NOT reuse the conflicting attempt ID");
    expect(conflict.error).toContain("returned directive and input schema");
    expect(conflict.error?.toLowerCase()).not.toContain("stop");
    expect(conflict.error?.toLowerCase()).not.toContain("wait for user guidance");

    const stateBeforeEvictedRetry = await repository.getExecution(executionId);
    // Initial presentation and the accepted answer each own a completed durable attempt.
    expect(await repository.cleanupExecutionAttempts(Date.now() + 8 * 24 * 60 * 60 * 1_000)).toBe(
      2,
    );
    expect(await repository.getExecutionAttempt(initialAttemptId)).toBeNull();
    expect(await repository.getExecutionAttempt(attemptId!)).toBeNull();
    const expired = await requestContext.run({ userId: USER_ID }, () =>
      executeStep(
        { processId: executionId, attemptId: attemptId!, input: { answer: "ok" } },
        tools,
      ),
    );
    expect(expired.success).toBe(false);
    expect(expired.error).toContain("ATTEMPT_INVALID_OR_EXPIRED");
    expect(expired.error).toContain("execution({ action: 'current_step'");
    expect(expired.error).toContain("Do NOT reuse the unavailable attempt ID");
    expect(expired.error).toContain("returned directive and input schema");
    expect(expired.error?.toLowerCase()).not.toContain("stop");
    expect(await repository.getExecution(executionId)).toEqual(stateBeforeEvictedRetry);
  });
});
