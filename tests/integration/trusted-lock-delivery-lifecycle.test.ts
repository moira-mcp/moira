import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from "@jest/globals";
import { eq } from "drizzle-orm";
import {
  auditLog,
  executionLock,
  getDatabase,
  hashPin,
  isHashedPin,
  metadataRevision,
  user,
} from "@mcp-moira/shared";
import {
  AGENT_LANGUAGE_REMINDER,
  createTrustedExecutionLock,
  prepareExecutionVariablePathWrite,
  getTelegramClient,
  runPageUrl,
  installedWorkflowRegistrations,
  type TelegramFactory,
  type ContinuationDiagnosis,
  type ContinuationRecoveryResult,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { runWithMCPContext } from "../../packages/mcp-server/src/core/request-context.js";
import { executeStep } from "../../packages/mcp-server/src/tools/execute-step.js";
import { getSessionInfo } from "../../packages/mcp-server/src/tools/get-session-info.js";
import { manageLocks } from "../../packages/mcp-server/src/tools/manage-locks.js";
import { createMoiraContainer } from "../../packages/mcp-server/src/application.js";
import { installedAdapters } from "../../packages/mcp-server/src/core/tool-context.js";
const telegram = jest.fn<TelegramFactory>(() => null);
const instance = createMoiraContainer(installedWorkflowRegistrations)
  .registerFactory("adapters", installedAdapters)
  .register("telegram", telegram);
const tools = () => instance.resolve("tools");

const suffix = `${Date.now()}`;
const TEST_USER_ID = `trusted-lock-${suffix}`;
const VALID_TOKEN = "123456:trusted-lock-test";
const CHAT_ID = "424242";
const SAME_REQUEST =
  "{{#if release}}Approve {{destination}}{{else}}{{approver}} approval is required{{/if}}";

const graph: WorkflowGraph = {
  metadata: {
    name: `Trusted Lock Lifecycle ${suffix}`,
    version: "1.0.0",
    description: "Exercises production LockHandler delivery failure and persisted re-entry",
  },
  nodes: [
    { id: "start", type: "start", connections: { default: "lock-gate" } },
    {
      id: "lock-gate",
      type: "lock",
      reason: "Human approval is required",
      connections: { unlocked: "end" },
    },
    { id: "end", type: "end" },
  ],
};

type FailureKind = "missing" | "malformed" | "send";

describe("production LockHandler trusted-delivery lifecycle", () => {
  const repository = tools().workflow.repository;
  const executor = tools().workflow.executor;
  const lockService = tools().workflow.bindings.services.lock;
  const executionIds: string[] = [];
  const extraWorkflowIds: string[] = [];
  let workflowId = "";
  let savedGraph: WorkflowGraph;

  beforeAll(async () => {
    const now = new Date().toISOString();
    await getDatabase()
      .insert(user)
      .values({
        id: TEST_USER_ID,
        email: `${TEST_USER_ID}@test.invalid`,
        name: "Trusted Lock Test User",
        handle: TEST_USER_ID,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();

    const saved = await tools().workflow.bindings.services.workflow.save({
      graph,
      userId: TEST_USER_ID,
      visibility: "private",
    });
    workflowId = saved.id;
    savedGraph = (await repository.getWorkflowGraph(workflowId, TEST_USER_ID))!;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    telegram.mockReset().mockReturnValue(null);
    await repository.deleteUserSettingValue(TEST_USER_ID, "telegram.bot_token");
    await repository.deleteUserSettingValue(TEST_USER_ID, "telegram.chat_id");
  });

  afterAll(async () => {
    for (const executionId of executionIds) {
      await repository.deleteExecution(executionId);
    }
    await repository.deleteWorkflow(workflowId, TEST_USER_ID);
    for (const id of extraWorkflowIds) await repository.deleteWorkflow(id, TEST_USER_ID);
    await instance.close();
  });

  async function newExecution(): Promise<string> {
    const executionId = await executor.startWorkflow(savedGraph, undefined, TEST_USER_ID);
    executionIds.push(executionId);
    return executionId;
  }

  async function configureValidTelegram(): Promise<void> {
    await repository.setSetting(TEST_USER_ID, "telegram.bot_token", VALID_TOKEN);
    await repository.setSetting(TEST_USER_ID, "telegram.chat_id", CHAT_ID);
  }

  async function exerciseFailureAndRetry(kind: FailureKind): Promise<void> {
    const executionId = await newExecution();
    let failedPin: string | undefined;

    if (kind === "malformed") {
      await repository.setSetting(TEST_USER_ID, "telegram.bot_token", "malformed-token");
      await repository.setSetting(TEST_USER_ID, "telegram.chat_id", CHAT_ID);
      telegram.mockImplementation(getTelegramClient);
    } else if (kind === "send") {
      await configureValidTelegram();
      telegram.mockImplementation(
        () =>
          ({
            sendMessage: async ({ text }: { text: string }) => {
              failedPin = text.match(/PIN: (\d{6})/)?.[1];
              throw new Error(`sender echoed ${failedPin}`);
            },
          }) as never,
      );
    }

    const failedResponse = await executor.executeStep(executionId);
    const failedExecution = await repository.getExecution(executionId);
    const visibleHistory = await lockService.listLocks(executionId);
    const rawLocks = await getDatabase()
      .select()
      .from(executionLock)
      .where(eq(executionLock.executionId, executionId));
    const audits = await getDatabase()
      .select()
      .from(auditLog)
      .where(eq(auditLog.resourceId, executionId));

    expect(failedExecution?.status).toBe("running");
    expect(failedExecution?.currentNodeId).toBe("lock-gate");
    expect(failedExecution?.globalContext.variables).not.toHaveProperty("_lockId");
    expect(await lockService.getActiveLock(executionId)).toBeNull();
    expect(visibleHistory).toEqual([]);
    expect(failedResponse).toContain("Trusted Telegram PIN delivery");
    expect(failedResponse).not.toContain("lock_created");

    if (kind === "send") {
      expect(failedPin).toMatch(/^\d{6}$/);
      expect(rawLocks).toHaveLength(1);
      expect(rawLocks[0].status).toBe("delivery_failed");
      expect(rawLocks[0].pin).not.toBe(failedPin);
      expect(isHashedPin(rawLocks[0].pin)).toBe(true);
      const publicFailureProjections = JSON.stringify({
        failedResponse,
        executionErrors: failedExecution?.errors,
        visibleHistory,
        audits,
      });
      expect(publicFailureProjections).not.toContain(failedPin!);
    } else {
      expect(failedPin).toBeUndefined();
      expect(rawLocks).toEqual([]);
    }

    await configureValidTelegram();
    let deliveredPin = "";
    telegram.mockImplementation(
      () =>
        ({
          sendMessage: async ({ chatId, text }: { chatId: string; text: string }) => {
            expect(chatId).toBe(CHAT_ID);
            deliveredPin = text.match(/PIN: (\d{6})/)?.[1] ?? "";
            return { ok: true };
          },
        }) as never,
    );

    const retryResponse = await executor.executeStep(executionId);
    const activeExecution = await repository.getExecution(executionId);
    const activeLock = await lockService.getActiveLock(executionId);
    const successAudits = await getDatabase()
      .select()
      .from(auditLog)
      .where(eq(auditLog.resourceId, executionId));
    expect(retryResponse).toContain("lock_created");
    expect(retryResponse).not.toContain(deliveredPin);
    expect(activeExecution?.currentNodeId).toBe("lock-gate");
    expect(activeExecution?.globalContext.variables._lockId).toBe(activeLock?.id);
    expect(activeLock?.pin).not.toBe(deliveredPin);
    expect(isHashedPin(activeLock!.pin)).toBe(true);
    expect(
      JSON.stringify({ retryResponse, activeExecution, activeLock, successAudits }),
    ).not.toContain(deliveredPin);

    await expect(lockService.validatePin(activeLock!.id, deliveredPin)).resolves.toEqual({
      valid: true,
      lockStatus: "unlocked",
    });
    await expect(executor.executeStep(executionId)).resolves.toContain(
      "Workflow completed successfully",
    );
  }

  // Every kind runs the full failure → retry → unlock cycle with its assertions inside the helper
  test.each<[string, FailureKind]>([
    [
      "missing settings fail before PIN generation and the same execution retries safely",
      "missing",
    ],
    [
      "malformed configuration fails before PIN generation and the same execution retries safely",
      "malformed",
    ],
    [
      "send failure hides and invalidates the generated PIN before a fresh successful retry",
      "send",
    ],
  ])("%s", async (_title, kind) => {
    await exerciseFailureAndRetry(kind);
  });

  test("recovery cannot add a destination under the waiting node and reuse its approval", async () => {
    const { stored, executionId, deliveries } = await startGate(
      graph.nodes.map((node) =>
        node.type === "lock" ? { ...node, reason: "Approve {{context.variables}}" } : node,
      ),
    );
    await unlockGate(executionId, deliveries[0]);
    await repository.saveWorkflow(
      {
        ...stored,
        nodes: stored.nodes.map((node) =>
          node.type === "lock"
            ? { ...node, reason: "{{#unless release}}Approve {{context.variables}}{{/unless}}" }
            : node,
        ),
      },
      TEST_USER_ID,
    );
    const before = await repository.getExecution(executionId);
    const attempt = await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID);
    const recover = (variableValues: Record<string, unknown>) =>
      runWithMCPContext({ userId: TEST_USER_ID }, () =>
        getSessionInfo(
          { action: "recover", executionId, nodeId: "lock-gate", variableValues },
          tools(),
        ),
      );
    const rejected = await recover({ "lock-gate": { target: "production" } });
    expect(rejected.error).toMatch(/approval request has changed/i);
    expect(await repository.getExecution(executionId)).toEqual(before);
    expect(await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID)).toEqual(attempt);
    expect((await recover({})).success).toBe(true);
    expect(deliveries).toHaveLength(1);
  });

  test("a gate sharing a variable name cannot hide a changed destination", async () => {
    const { executionId, deliveries, presentation } = await startGate([
      { id: "start", type: "start", connections: { default: "shipment" } },
      {
        id: "shipment",
        type: "lock",
        reason: "Approve {{context.variables}}",
        connections: { unlocked: "end" },
      },
      { id: "end", type: "end" },
    ]);
    const attemptId = presentation.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1];
    await unlockGate(executionId, deliveries[0]);
    const before = (await repository.getExecution(executionId))!;
    const current = () =>
      runWithMCPContext({ userId: TEST_USER_ID }, () =>
        getSessionInfo({ action: "current_step", executionId }, tools()),
      );
    const approved = await current();
    const edit = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      getSessionInfo(
        {
          action: "set-variable",
          executionId,
          variableName: "shipment",
          variableValue: { target: "production" },
          expectedRevision: before.revision,
          expectedContextRevision: metadataRevision(before.globalContext),
        },
        tools(),
      ),
    );
    expect(edit.success).toBe(true);
    const rejected = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      executeStep({ processId: executionId, attemptId, input: {} }, tools()),
    );
    expect(rejected.error).toMatch(/approval request has changed/i);
    expect(deliveries[0]).toContain("staging");
    expect(before.globalContext.variables.shipment).toEqual({
      target: "staging",
      message: "Ship today",
    });
    expect(approved.data).toContain("Execution unlocked");
  });

  test("a failed delivery holds a jump until a retry reaches the owner and is approved", async () => {
    const { executionId, deliveries } = await changedLock("Approve staging", "new");
    await repository.deleteUserSettingValue(TEST_USER_ID, "telegram.bot_token");
    const attemptId = await recoverGate(executionId);
    const before = await repository.getExecution(executionId);
    const saved = await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID);
    // Earlier clients received jump hints on every pause, including delivery failures.
    expect(
      await repository.updatePresentedExecutionAttemptResponse(
        attemptId,
        TEST_USER_ID,
        saved!.response +
          "\n\n**Available Teleport Jumps** (use teleportTo):\n  - **replan**: Change plans",
        Date.now(),
      ),
    ).toBe(true);
    const attempt = await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID);
    const read = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      getSessionInfo({ action: "current_step", executionId }, tools()),
    );
    expect(read.data).toContain(`Step attempt ID: ${attemptId}`);
    expect(read.data).not.toContain("Available Teleport Jumps");
    expect(await lockService.getActiveLock(executionId)).toBeNull();
    expect(deliveries).toHaveLength(0);
    const jump = (id: string) =>
      runWithMCPContext({ userId: TEST_USER_ID }, () =>
        executeStep({ processId: executionId, attemptId: id, teleportTo: "replan" }, tools()),
      );
    const denied = await jump(attemptId);
    expect(denied.error).toMatch(/approval is required/i);
    expect(await repository.getExecution(executionId)).toEqual(before);
    expect(await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID)).toEqual(attempt);

    await configureValidTelegram();
    const retry = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      executeStep({ processId: executionId, attemptId, input: {} }, tools()),
    );
    expect(retry.data).toContain("lock_created");
    const fresh = String(retry.data).match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1];
    await unlockGate(executionId, deliveries[0]);
    expect((await jump(fresh)).data).toContain("Revise the plan");
    const receipt = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      executeStep({ processId: executionId, attemptId, input: {} }, tools()),
    );
    expect(receipt).toEqual(retry);
    expect(deliveries).toHaveLength(1);
  });

  test("a hold during delivery suppresses jumps on recovery and reread", async () => {
    const { executionId } = await changedLock("Approve staging", "new");
    telegram.mockImplementation(
      () =>
        ({
          sendMessage: async () => {
            await lockService.createLock({
              executionId,
              nodeId: "lock-gate",
              reason: "Stop for review",
              lockedBy: TEST_USER_ID,
            });
            return { ok: true };
          },
        }) as never,
    );
    const recovery = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      getSessionInfo({ action: "recover", executionId, nodeId: "lock-gate" }, tools()),
    );
    expect(recovery.success).toBe(true);
    const { presentation } = recovery.data as ContinuationRecoveryResult;
    const current = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      getSessionInfo({ action: "current_step", executionId }, tools()),
    );
    expect((await lockService.getActiveLock(executionId))?.reason).toBe("Stop for review");
    expect(presentation).not.toContain("Available Teleport Jumps");
    expect(current.data).toContain("locked by a separate request");
    expect(current.data).not.toContain("Available Teleport Jumps");
  });

  test.each([false, true])(
    "a question with all variables tracks input changes, not its own delivery (edited: %s)",
    async (edited) => {
      const { executionId, deliveries, presentation } = await startGate(
        graph.nodes.map((node) =>
          node.type === "lock" ? { ...node, reason: "Approve {{context.variables}}" } : node,
        ),
      );
      const attemptId = presentation.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1];
      const current = () =>
        runWithMCPContext({ userId: TEST_USER_ID }, () =>
          getSessionInfo({ action: "current_step", executionId }, tools()),
        );
      expect(deliveries[0]).toContain("Human");
      expect((await current()).data).toContain("Pending request: Approve");
      const pending = await lockService.getActiveLock(executionId);
      expect(
        (await repository.getExecution(executionId))?.globalContext.variables,
      ).not.toHaveProperty("lock-gate");
      await unlockGate(executionId, deliveries[0]);
      if (edited) await changeApprover(executionId);
      const shown = await current();
      const result = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
        executeStep({ processId: executionId, attemptId, input: {} }, tools()),
      );
      if (edited) {
        expect(shown.error ?? shown.data).toMatch(/approval request has changed/i);
        expect(result.error).toMatch(/approval request has changed/i);
      } else {
        expect(shown.data).toContain("Execution unlocked");
        expect(result.data).toContain("completed");
        expect(
          (await repository.getExecution(executionId))?.globalContext.variables["lock-gate"],
        ).toMatchObject({
          lockId: pending!.id,
          lockResolution: "unlocked",
          lockStatus: "unlocked",
          reason: pending!.reason,
        });
      }
      expect(deliveries).toHaveLength(1);
    },
  );

  test.each(["active", "unlocked"])(
    "a new template for the same %s request waits for a step",
    async (status) => {
      const { executionId, deliveries, engine } = await changedLock(SAME_REQUEST, status);
      expect(await lockService.listLocks(executionId)).toMatchObject([{ status }]);
      const diagnosis = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
        getSessionInfo({ action: "diagnose", executionId }, tools()),
      );
      const recovery = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
        getSessionInfo({ action: "recover", executionId, nodeId: "lock-gate" }, tools()),
      );
      expect(recovery.success).toBe(true);
      expect((diagnosis.data as ContinuationDiagnosis).causes).not.toContainEqual(
        expect.objectContaining({ kind: "unresolved_references" }),
      );
      expect(await repository.getExecution(executionId)).toMatchObject({
        status: "running",
        currentNodeId: "lock-gate",
        waitingForInputNodeId: "lock-gate",
      });
      const { presentation } = recovery.data as ContinuationRecoveryResult;
      expect(presentation).toContain(status === "active" ? "YOUR_PIN" : "unlocked");
      expect(presentation).toContain("Human approval is required");
      const reread = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
        getSessionInfo({ action: "current_step", executionId }, tools()),
      );
      for (const response of [presentation, reread.data]) {
        if (status === "active") expect(response).not.toContain("Available Teleport Jumps");
        else expect(response).toContain("**replan**: Change plans");
      }
      const input = status === "active" ? { pin: deliveries[0].match(/PIN: (\d{6})/)![1] } : {};
      const attemptId = presentation.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1];
      const next = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
        engine.executeStep(executionId, input, undefined, attemptId),
      );
      expect(next).toContain("completed");
      expect(deliveries).toHaveLength(1);
    },
  );

  test.each([
    { status: "active", reason: "Review the release", variableValues: {} },
    { status: "unlocked", reason: "Review the release", variableValues: {} },
    {
      status: "unlocked",
      reason: SAME_REQUEST,
      variableValues: { release: true, destination: "production" },
    },
  ])(
    "recovery cannot reuse an $status request for '$reason'",
    async ({ status, reason, variableValues }) => {
      const { executionId, deliveries } = await changedLock(reason, status);
      expect(deliveries[0]).toContain("Human approval is required");
      const before = await repository.getExecution(executionId);
      const attempt = await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID);
      const result = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
        getSessionInfo(
          { action: "recover", executionId, nodeId: "lock-gate", variableValues },
          tools(),
        ),
      );
      expect(result).toMatchObject({ success: false, code: "RECOVERY_REFUSED" });
      expect(result.error).toMatch(/approval request has changed/i);
      expect(result.error).not.toMatch(
        /variableValues|correct your input|retry with the corrected input/i,
      );
      expect(await repository.getExecution(executionId)).toEqual(before);
      expect(await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID)).toEqual(
        attempt,
      );
      expect(await lockService.listLocks(executionId)).toMatchObject([{ status }]);
      expect(deliveries).toHaveLength(1);
    },
  );

  test.each(["active", "unlocked"])(
    "a change to the rendered %s request blocks the original answer",
    async (status) => {
      const { executionId, deliveries } = await changedLock(SAME_REQUEST, status);
      const attemptId = await recoverGate(executionId);
      await changeApprover(executionId);
      const before = await repository.getExecution(executionId);
      const attempt = await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID);
      const current = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
        getSessionInfo({ action: "current_step", executionId }, tools()),
      );
      const input = status === "active" ? { pin: deliveries[0].match(/PIN: (\d{6})/)![1] } : {};
      const rejected = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
        executeStep({ processId: executionId, attemptId, input }, tools()),
      );
      const diagnosis = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
        getSessionInfo({ action: "diagnose", executionId }, tools()),
      );
      expect(diagnosis.data).toMatchObject({
        continuable: false,
        causes: expect.arrayContaining([
          expect.objectContaining({
            kind: "approval_changed",
            blocks: true,
            nodeId: "lock-gate",
          }),
        ]),
      });
      for (const nodeId of ["lock-gate", "replan"]) {
        const recovered = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
          getSessionInfo({ action: "recover", executionId, nodeId }, tools()),
        );
        expect(recovered).toMatchObject({ success: false, code: "RECOVERY_REFUSED" });
        expect(recovered.error).toMatch(/approval request has changed/i);
        expect(recovered.error).not.toMatch(/can continue|retry with/i);
      }
      expect(rejected.error).toMatch(/approval request has changed/i);
      expect(current.error ?? current.data).toMatch(/approval request has changed/i);
      expect(current.error ?? current.data).not.toMatch(
        /Execution unlocked|YOUR_PIN|Available Teleport Jumps/,
      );
      expect(await repository.getExecution(executionId)).toEqual(before);
      expect(await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID)).toEqual(
        attempt,
      );
      expect(await lockService.listLocks(executionId)).toMatchObject([{ status }]);
      expect(deliveries).toHaveLength(1);
    },
  );

  async function changeApprover(executionId: string) {
    const initial = (await repository.getExecution(executionId))!;
    const edit = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      getSessionInfo(
        {
          action: "set-variable",
          executionId,
          variableName: "approver",
          variableValue: "Release manager",
          expectedRevision: initial.revision,
          expectedContextRevision: metadataRevision(initial.globalContext),
        },
        tools(),
      ),
    );
    expect(edit.success).toBe(true);
  }

  test.each(["step", "recover"])(
    "a new question at the same version prevents a stale %s write",
    async (operation) => {
      const { executionId, deliveries } = await changedLock(SAME_REQUEST, "active");
      if (operation === "step") await recoverGate(executionId);
      const run = (await repository.getExecution(executionId))!;
      const attempt = (await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID))!;
      const graph = (await repository.getWorkflowGraph(run.workflowId, TEST_USER_ID))!;
      const question = graph.nodes.find((node) => node.type === "lock")!;
      question.reason = "A different request";
      const edit = () => repository.saveWorkflow(graph, TEST_USER_ID);
      const result = await runWithMCPContext({ userId: TEST_USER_ID }, async () => {
        if (operation === "step") {
          const claim = repository.claimExecutionAttempt.bind(repository);
          jest
            .spyOn(repository, "claimExecutionAttempt")
            .mockImplementationOnce(async (request) => {
              await edit();
              return claim(request);
            });
          return executeStep(
            {
              processId: executionId,
              attemptId: attempt.attemptId,
              input: { pin: deliveries[0].match(/PIN: (\d{6})/)![1] },
            },
            tools(),
          );
        }
        const recover = repository.recoverExecutionToNode.bind(repository);
        jest.spyOn(repository, "recoverExecutionToNode").mockImplementationOnce(async (request) => {
          await edit();
          return recover(request);
        });
        return getSessionInfo({ action: "recover", executionId, nodeId: "lock-gate" }, tools());
      });
      expect(
        (await repository.getWorkflowGraph(run.workflowId, TEST_USER_ID))?.metadata.version,
      ).toBe(graph.metadata.version);
      expect(result.error).toMatch(/ATTEMPT_STALE|RECOVERY_REFUSED: the execution changed/);
      expect(await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID)).toEqual(
        attempt,
      );
      expect(await repository.getExecution(executionId)).toEqual(run);
      expect((await lockService.getActiveLock(executionId))?.id).toBe(
        run.globalContext.variables._lockId,
      );
      expect(deliveries).toHaveLength(1);
    },
  );

  test("an edit just before the step claim leaves the original PIN unconsumed", async () => {
    const { executionId, deliveries } = await changedLock(SAME_REQUEST, "active");
    const attemptId = await recoverGate(executionId);
    const attempt = await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID);
    const claim = repository.claimExecutionAttempt.bind(repository);
    let edited = await repository.getExecution(executionId);
    jest.spyOn(repository, "claimExecutionAttempt").mockImplementationOnce(async (input) => {
      await changeApprover(executionId);
      edited = await repository.getExecution(executionId);
      return claim(input);
    });

    const pin = deliveries[0].match(/PIN: (\d{6})/)![1];
    const result = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      executeStep({ processId: executionId, attemptId, input: { pin } }, tools()),
    );
    expect(edited?.globalContext.variables.approver).toBe("Release manager");
    expect(await lockService.getActiveLock(executionId)).toMatchObject({
      id: edited!.globalContext.variables._lockId,
    });
    expect(result.error).toContain("ATTEMPT_STALE");
    expect(await repository.getExecution(executionId)).toEqual(edited);
    expect(await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID)).toEqual(attempt);
    expect(deliveries).toHaveLength(1);
  });

  test("a hold recorded just before claim prevents dispatch after approval", async () => {
    const { executionId, deliveries } = await changedLock(SAME_REQUEST, "unlocked");
    const attemptId = await recoverGate(executionId);
    const before = await repository.getExecution(executionId);
    const claim = repository.claimExecutionAttempt.bind(repository);
    jest.spyOn(repository, "claimExecutionAttempt").mockImplementationOnce(async (input) => {
      await requestUserLock(executionId);
      return claim(input);
    });
    const answer = () =>
      runWithMCPContext({ userId: TEST_USER_ID }, () =>
        executeStep({ processId: executionId, attemptId, input: {} }, tools()),
      );
    expect((await answer()).error).toContain("ATTEMPT_STALE");
    expect(await repository.getExecution(executionId)).toEqual(before);
    expect(await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID)).toMatchObject({
      attemptId,
      state: "presented",
    });
    await unlockGate(executionId, deliveries[1]);
    expect((await answer()).data).toContain("completed");
  });

  test("a user lock just before the recovery write prevents moving the run", async () => {
    const { executionId, deliveries } = await changedLock(SAME_REQUEST, "unlocked");
    const before = await repository.getExecution(executionId);
    const attempt = await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID);
    const recover = repository.recoverExecutionToNode.bind(repository);
    jest.spyOn(repository, "recoverExecutionToNode").mockImplementationOnce(async (input) => {
      await requestUserLock(executionId);
      return recover(input);
    });

    const result = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      getSessionInfo({ action: "recover", executionId, nodeId: "replan" }, tools()),
    );
    expect(await lockService.getActiveLock(executionId)).toMatchObject({
      reason: "User approval required",
    });
    expect(result.error).toMatch(/RECOVERY_REFUSED: the (execution changed|previous lock)/i);
    expect(await repository.getExecution(executionId)).toEqual(before);
    expect(await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID)).toEqual(attempt);
    expect(deliveries).toHaveLength(2);
  });

  test("a paused delivery cannot adopt a previous approval via an external variable write", async () => {
    const { stored, executionId, presentation, deliveries } = await startGate(graph.nodes, false);
    const paused = (await repository.getExecution(executionId))!;
    const previous = await lockService.createLock({
      executionId,
      nodeId: "lock-gate",
      reason: "Human approval is required",
      lockedBy: TEST_USER_ID,
    });
    await lockService.validatePin(previous.lockId, previous.pin);
    const guards = {
      expectedRevision: paused.revision,
      expectedContextRevision: metadataRevision(paused.globalContext),
    };
    const result = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      getSessionInfo(
        {
          action: "set-variable",
          executionId,
          variableName: "_lockId",
          variableValue: previous.lockId,
          ...guards,
        },
        tools(),
      ),
    );
    expect(result.success).toBe(false);
    const fields = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      getSessionInfo({ action: "variables", executionId, names: ["_lockId"] }, tools()),
    );
    expect(fields.data).toMatchObject({ variables: [{ name: "_lockId", editable: false }] });
    expect(() =>
      prepareExecutionVariablePathWrite(
        paused,
        stored,
        ["_lockId"],
        previous.lockId,
        guards.expectedRevision,
        guards.expectedContextRevision,
      ),
    ).toThrow("not externally editable");
    const next = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      executeStep(
        {
          processId: executionId,
          attemptId: presentation.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1],
          input: {},
        },
        tools(),
      ),
    );
    expect(next.data).toContain("lock_created");
    expect(deliveries).toHaveLength(1);
  });

  test("a new lock needs its own reason before delivery", async () => {
    const run = await changedLock("Approve {{destination}}", "new");
    await expectNewLock(run, "lock-gate");
  });

  test("replacement waits for both workflow and user locks before requesting approval", async () => {
    const run = await changedLock("Approve {{destination}}", "replaced");
    await expectBlockedRecoveryThenUnlock(run, "replacement", 1);
    await requestUserLock(run.executionId);
    await expectBlockedRecoveryThenUnlock(run, "replacement", 2);
    await expectNewLock(run, "replacement");
  });

  test.each(["lock-gate", "replan"])("a new user lock blocks recovery to %s", async (nodeId) => {
    const run = await changedLock(SAME_REQUEST, "unlocked");
    await requestUserLock(run.executionId);
    await expectBlockedRecoveryThenUnlock(run, nodeId, 2);
    const attemptId = await recoverGate(run.executionId);
    const next = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      executeStep({ processId: run.executionId, attemptId, input: {} }, tools()),
    );
    expect(next.data).toContain("completed");
    expect(run.deliveries).toHaveLength(2);
  });

  test("a second active lock on a legacy run holds the gate even with its own valid PIN", async () => {
    const { executionId, deliveries } = await changedLock(SAME_REQUEST, "active");
    const attemptId = await recoverGate(executionId);
    const gate = (await lockService.getActiveLock(executionId))!;
    const ownerPin = deliveries[0].includes("PIN: 145786") ? "256897" : "145786";
    // Legacy activations could overlap an owner's request during delivery.
    await getDatabase()
      .insert(executionLock)
      .values({
        id: "owner-" + executionId,
        executionId,
        nodeId: gate.nodeId,
        reason: "Hold",
        lockedBy: TEST_USER_ID,
        status: "active",
        pin: hashPin(ownerPin),
        createdAt: new Date(),
      });
    const submit = () =>
      runWithMCPContext({ userId: TEST_USER_ID }, () =>
        executeStep(
          {
            processId: executionId,
            attemptId,
            input: { pin: deliveries[0].match(/PIN: (\d{6})/)![1] },
          },
          tools(),
        ),
      );
    const current = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      getSessionInfo({ action: "current_step", executionId }, tools()),
    );
    expect(current.data).toContain("separate request");
    expect((await submit()).error).toContain("Execution is locked");
    expect((await lockService.getLock(gate.id))?.status).toBe("active");
    expect(await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID)).toMatchObject({
      attemptId,
    });
    const ownerId = "owner-" + executionId;
    const state = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      manageLocks({ action: "status", executionId }, tools()),
    );
    const context = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      getSessionInfo({ action: "execution_context", executionId }, tools()),
    );
    const removed = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      manageLocks({ action: "unlock", executionId, pin: ownerPin }, tools()),
    );
    expect(removed.data).toMatchObject({ unlocked: true, lockId: ownerId });
    expect(state.data).toMatchObject({ lock: { lockId: ownerId } });
    expect(context.data).toMatchObject({ activeLock: { lockId: ownerId } });
    expect((await lockService.getActiveLock(executionId))?.id).toBe(gate.id);
    expect((await submit()).data).toContain("completed");
  });

  test("a later user lock preserves the exact receipt without authorizing another step", async () => {
    const { executionId, deliveries } = await changedLock(SAME_REQUEST, "active");
    const attemptId = await recoverGate(executionId);
    const submit = (input: Record<string, unknown>) =>
      runWithMCPContext({ userId: TEST_USER_ID }, () =>
        executeStep({ processId: executionId, attemptId, input }, tools()),
      );
    // A status check with no PIN completes the attempt and leaves the gate waiting.
    const receipt = await submit({});
    expect(receipt.data).toContain("YOUR_PIN");
    await unlockGate(executionId, deliveries[0]);
    const current = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      getSessionInfo({ action: "current_step", executionId }, tools()),
    );
    const waitingId = receipt.data!.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1];
    expect(current.data).toContain(`Process ID: ${executionId}\nStep attempt ID: ${waitingId}`);
    expect(current.data).toContain("Execution unlocked");
    expect(current.data).toContain("Human approval is required");
    expect(current.data).not.toMatch(/YOUR_PIN|wait for Telegram approval/i);
    await requestUserLock(executionId);
    const before = await repository.getExecution(executionId);
    const attempt = await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID);
    expect(attempt).toMatchObject({ nodeId: "lock-gate", state: "presented" });
    expect(await submit({})).toEqual(receipt);
    expect((await submit({ pin: "changed" })).error).toContain("ATTEMPT_CONFLICT");
    const blocked = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      executeStep({ processId: executionId, attemptId: attempt!.attemptId, input: {} }, tools()),
    );
    expect(blocked.error).toContain("Execution is locked");
    expect(await repository.getExecution(executionId)).toEqual(before);
    expect(await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID)).toEqual(attempt);
    expect(deliveries).toHaveLength(2);
  });

  test("a user lock after recovery supersedes the saved approval until unlocked", async () => {
    const { executionId, deliveries } = await changedLock(SAME_REQUEST, "unlocked");
    const attemptId = await recoverGate(executionId);
    await requestUserLock(executionId);
    const current = () =>
      runWithMCPContext({ userId: TEST_USER_ID }, () =>
        getSessionInfo({ action: "current_step", executionId }, tools()),
      );
    const step = () =>
      runWithMCPContext({ userId: TEST_USER_ID }, () =>
        executeStep({ processId: executionId, attemptId, input: {} }, tools()),
      );
    const before = await repository.getExecution(executionId);
    const attempt = await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID);
    const locked = await current();
    const rejected = await step();
    expect(rejected.error).toContain("Execution is locked");
    expect(rejected.error).toMatch(/unlock|approval/i);
    expect(rejected.error).not.toMatch(/correct your input|retry with the corrected input/i);
    expect(locked.data).toContain(`Process ID: ${executionId}\nStep attempt ID: ${attemptId}`);
    expect(String(locked.data).split(AGENT_LANGUAGE_REMINDER)).toHaveLength(2);
    expect(locked.data).toContain("Execution is locked");
    expect(locked.data).not.toContain("Execution unlocked");
    expect(await repository.getExecution(executionId)).toEqual(before);
    expect(await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID)).toEqual(attempt);

    await unlockGate(executionId, deliveries[1]);
    expect((await current()).data).toContain("Execution unlocked");
    const completed = await step();
    expect(completed.data).toContain("completed");
    expect(await step()).toEqual(completed);
    expect(deliveries).toHaveLength(2);
  });

  test("an active workflow lock accepts its PIN but prevents a teleport", async () => {
    const { executionId, deliveries } = await changedLock(SAME_REQUEST, "active");
    const attemptId = await recoverGate(executionId);
    const before = await repository.getExecution(executionId);
    const attempt = await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID);
    const jump = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      executeStep({ processId: executionId, attemptId, teleportTo: "replan" }, tools()),
    );
    expect(jump.error).toContain("Execution is locked");
    expect(await repository.getExecution(executionId)).toEqual(before);
    expect(await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID)).toEqual(attempt);
    const pin = deliveries[0].match(/PIN: (\d{6})/)![1];
    const next = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      executeStep({ processId: executionId, attemptId, input: { pin } }, tools()),
    );
    expect(next.data).toContain("completed");
    expect(deliveries).toHaveLength(1);
  });

  test.each(["recover", "teleport"])(
    "a new visit after %s needs its own approval",
    async (route) => {
      const { executionId, deliveries } = await changedLock(SAME_REQUEST, "unlocked");
      const presentation = await runWithMCPContext({ userId: TEST_USER_ID }, async () => {
        if (route === "teleport") {
          const attemptId = await recoverGate(executionId);
          const jump = await executeStep(
            {
              processId: executionId,
              attemptId,
              teleportTo: "replan",
            },
            tools(),
          );
          return jump.data;
        }
        const moved = await getSessionInfo(
          { action: "recover", executionId, nodeId: "replan" },
          tools(),
        );
        expect(moved.error).toBeUndefined();
        return (moved.data as ContinuationRecoveryResult).presentation;
      });
      expect(presentation).toContain("Revise the plan");
      const attemptId = presentation!.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1];
      const next = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
        executeStep({ processId: executionId, attemptId, input: {} }, tools()),
      );
      expect(next.data).toContain("lock_created");
      expect(deliveries).toHaveLength(2);
    },
  );

  test("returning to the same gate after an intervening decision requests fresh approval", async () => {
    const nodes: WorkflowGraph["nodes"] = [
      { type: "start", id: "start", connections: { default: "lock-gate" } },
      {
        type: "lock",
        id: "lock-gate",
        reason: "Approve the next batch",
        connections: { unlocked: "review" },
      },
      {
        type: "agent-directive",
        id: "review",
        directive: "Check for another batch",
        completionCondition: "Checked",
        inputSchema: {
          type: "object",
          properties: { more: { type: "boolean" } },
          globalInputs: ["_lockId"],
          required: ["more"],
        },
        cases: [
          {
            when: { operator: "eq", left: { contextPath: "review.more" }, right: true },
            output: "again",
          },
        ],
        connections: { success: "end", again: "lock-gate" },
      },
      { type: "end", id: "end" },
    ];
    const { executionId, deliveries, presentation } = await startGate(nodes);
    const answer = (step: string, input: Record<string, unknown>) =>
      runWithMCPContext({ userId: TEST_USER_ID }, () =>
        executeStep(
          {
            processId: executionId,
            attemptId: step.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1],
            input,
          },
          tools(),
        ),
      );
    const decision = await answer(presentation, { pin: deliveries[0].match(/PIN: (\d{6})/)![1] });
    expect(decision.data).toContain("Check for another batch");
    // An earlier engine version persisted the consumed reference at this intermediate wait.
    const saved = (await repository.getExecution(executionId))!;
    const [prior] = await lockService.listLocks(executionId);
    expect(prior.status).toBe("unlocked");
    saved.globalContext.variables._lockId = prior.id;
    await repository.saveExecution(saved);
    const review = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      tools().engine.getCurrentStep(executionId),
    );
    expect(review).toContain("Check for another batch");
    const again = await answer(review, { more: true, _lockId: prior.id });
    expect(again.error).toBeUndefined();
    expect(again.data).toContain("lock_created");
    expect(deliveries).toHaveLength(2);
    expect(await repository.getExecution(executionId)).toMatchObject({
      currentNodeId: "lock-gate",
    });
    const second = await answer(again.data!, { pin: deliveries[1].match(/PIN: (\d{6})/)![1] });
    expect(second.data).toContain("Check for another batch");
  });

  async function recoverGate(executionId: string) {
    const result = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      getSessionInfo({ action: "recover", executionId, nodeId: "lock-gate" }, tools()),
    );
    expect(result.success).toBe(true);
    const { presentation } = result.data as ContinuationRecoveryResult;
    return presentation.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1];
  }

  async function requestUserLock(executionId: string) {
    const manual = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      manageLocks({ action: "lock", executionId, reason: "User approval required" }, tools()),
    );
    expect(manual.data).toMatchObject({ locked: true });
  }

  async function expectBlockedRecoveryThenUnlock(
    { executionId, deliveries }: { executionId: string; deliveries: string[] },
    nodeId: string,
    expectedDeliveries: number,
  ) {
    const active = await lockService.getActiveLock(executionId);
    expect(active).toMatchObject({ nodeId: "lock-gate" });
    const before = await repository.getExecution(executionId);
    const attempt = await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID);
    expect(attempt).toMatchObject({ nodeId: "lock-gate", state: "presented" });
    const refused = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      getSessionInfo(
        {
          action: "recover",
          executionId,
          nodeId,
          variableValues: { destination: "staging" },
        },
        tools(),
      ),
    );
    const locks = await lockService.listLocks(executionId);
    expect({
      active: locks.filter((lock) => lock.status === "active").map((lock) => lock.nodeId),
      deliveries: deliveries.length,
      recovered: refused.success,
    }).toEqual({ active: ["lock-gate"], deliveries: expectedDeliveries, recovered: false });
    expect(refused.error).toContain("previous lock");
    expect(refused.error).not.toContain("variableValues");
    expect(await repository.getExecution(executionId)).toEqual(before);
    expect(await repository.getCurrentExecutionAttempt(executionId, TEST_USER_ID)).toEqual(attempt);

    const unlocked = await unlockGate(executionId, deliveries[expectedDeliveries - 1]);
    expect(unlocked.data).toMatchObject({ lockId: active!.id });
  }

  async function unlockGate(executionId: string, delivery: string) {
    const pin = delivery.match(/PIN: (\d{6})/)![1];
    const unlocked = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      manageLocks({ action: "unlock", executionId, pin }, tools()),
    );
    expect(unlocked.data).toMatchObject({ unlocked: true });
    return unlocked;
  }

  async function expectNewLock(
    { executionId, deliveries }: { executionId: string; deliveries: string[] },
    nodeId: string,
  ) {
    const before = await repository.getExecution(executionId);
    const delivered = deliveries.length;
    const recover = (variableValues?: Record<string, unknown>) =>
      runWithMCPContext({ userId: TEST_USER_ID }, () =>
        getSessionInfo({ action: "recover", executionId, nodeId, variableValues }, tools()),
      );
    const refused = await recover();
    expect(refused.error).toContain("destination");
    expect(await repository.getExecution(executionId)).toEqual(before);
    expect(deliveries).toHaveLength(delivered);
    const recovered = await recover({ destination: "staging" });
    expect(recovered.success).toBe(true);
    expect(deliveries.slice(delivered)).toEqual([expect.stringContaining("Approve staging")]);
    expect(await lockService.getActiveLock(executionId)).toMatchObject({ nodeId });
  }

  async function startGate(nodes: WorkflowGraph["nodes"], configured = true) {
    const saved = await tools().workflow.bindings.services.workflow.save({
      graph: {
        ...graph,
        nodes,
        variableRegistry: {
          approver: { type: "string", description: "Required approver", default: "Human" },
          _lockId: { type: "string", description: "Receipt copied by the review task" },
          release: { type: "boolean", description: "Release request", default: false },
          shipment: {
            type: "object",
            description: "Shipment",
            default: { target: "staging", message: "Ship today" },
          },
          destination: { type: "string", description: "Release destination" },
        },
        runtimePolicy: { externalVariableWrites: { approver: {}, _lockId: {}, shipment: {} } },
        metadata: { ...graph.metadata, name: `Recover lock ${extraWorkflowIds.length} ${suffix}` },
      },
      userId: TEST_USER_ID,
      visibility: "private",
    });
    extraWorkflowIds.push(saved.id);
    const stored = (await repository.getWorkflowGraph(saved.id, TEST_USER_ID))!;
    const engine = tools().engine;
    const executionId = await executor.startWorkflow(stored, undefined, TEST_USER_ID);
    executionIds.push(executionId);
    const deliveries: string[] = [];
    telegram.mockImplementation(
      () =>
        ({
          sendMessage: async ({ text }: { text: string }) => {
            deliveries.push(text);
            return { ok: true };
          },
        }) as never,
    );
    // Missing settings leave a genuine pause before the first PIN has been issued.
    if (configured) await configureValidTelegram();
    const presentation = await executor.executeStep(executionId, undefined, undefined, {
      userId: TEST_USER_ID,
      createPresentation: true,
    });
    if (!configured) await configureValidTelegram();
    return { stored, executionId, deliveries, engine, presentation };
  }

  async function changedLock(reason: string, status: string) {
    const { stored, executionId, deliveries, engine } = await startGate(
      graph.nodes,
      status !== "new",
    );
    if (status === "unlocked") {
      await unlockGate(executionId, deliveries[0]);
    }
    const id = status === "replaced" ? "replacement" : "lock-gate";
    await repository.saveWorkflow(
      {
        ...stored,
        nodes: [
          { id: "start", type: "start", connections: { default: id } },
          { id, type: "lock", reason, connections: { unlocked: "end" } },
          {
            type: "teleport",
            id: "replan",
            hint: "Change plans",
            directive: "Revise the plan",
            completionCondition: "Plan revised",
            connections: { success: id },
          },
          { id: "end", type: "end" },
        ],
      },
      TEST_USER_ID,
    );
    return { executionId, deliveries, engine };
  }

  test("failed-attempt invalidation preserves an earlier persisted context reference", async () => {
    const executionId = await newExecution();
    const earlier = await lockService.createLock({
      executionId,
      nodeId: "earlier-human-lock",
      reason: "Earlier human-mediated lock",
      lockedBy: TEST_USER_ID,
    });
    await lockService.validatePin(earlier.lockId, earlier.pin);

    const execution = (await repository.getExecution(executionId))!;
    execution.globalContext.variables._lockId = earlier.lockId;
    await repository.saveExecution(execution);

    await configureValidTelegram();
    let failedPin = "";
    telegram.mockImplementation(
      () =>
        ({
          sendMessage: async ({ text }: { text: string }) => {
            failedPin = text.match(/PIN: (\d{6})/)?.[1] ?? "";
            throw new Error(`sender echoed ${failedPin}`);
          },
        }) as never,
    );

    await expect(
      createTrustedExecutionLock(
        repository,
        {
          executionId,
          workflowId,
          nodeId: "later-agent-lock",
          reason: "Later failed agent attempt",
          userId: TEST_USER_ID,
        },
        tools().workflow.bindings.locks,
      ),
    ).rejects.toThrow("Trusted Telegram PIN delivery failed");

    const reloaded = await repository.getExecution(executionId);
    const locks = await getDatabase()
      .select()
      .from(executionLock)
      .where(eq(executionLock.executionId, executionId));
    expect(reloaded?.globalContext.variables._lockId).toBe(earlier.lockId);
    expect(locks).toContainEqual(
      expect.objectContaining({ id: earlier.lockId, status: "unlocked" }),
    );
    expect(locks).toContainEqual(expect.objectContaining({ status: "delivery_failed" }));
    expect(
      JSON.stringify({ reloaded, visible: await lockService.listLocks(executionId) }),
    ).not.toContain(failedPin);
  });

  test("MCP lock creation delivers the PIN and returns only non-secret metadata", async () => {
    const executionId = await newExecution();
    await configureValidTelegram();
    let deliveredPin = "";
    telegram.mockImplementation(
      () =>
        ({
          sendMessage: async ({ chatId, text }: { chatId: string; text: string }) => {
            expect(chatId).toBe(CHAT_ID);
            deliveredPin = text.match(/PIN: (\d{6})/)?.[1] ?? "";
            return { ok: true };
          },
        }) as never,
    );

    const result = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      manageLocks(
        {
          action: "lock",
          executionId,
          reason: "MCP-requested human approval",
        },
        tools(),
      ),
    );

    expect(result.success).toBe(true);
    expect(result.data).toEqual(expect.objectContaining({ locked: true }));
    expect(result.data).not.toHaveProperty("pin");
    expect(JSON.stringify(result)).not.toContain(deliveredPin);
    const active = await lockService.getActiveLock(executionId);
    // `lock` answers with one member of a union; this is the created-lock member.
    expect(active?.id).toBe((result.data as { lockId: string }).lockId);
    expect(active?.pin).not.toBe(deliveredPin);
    await expect(lockService.validatePin(active!.id, deliveredPin)).resolves.toEqual({
      valid: true,
      lockStatus: "unlocked",
    });
  });

  test("MCP lock send failure returns a safe error and no usable lock", async () => {
    const executionId = await newExecution();
    await configureValidTelegram();
    let failedPin = "";
    telegram.mockImplementation(
      () =>
        ({
          sendMessage: async ({ text }: { text: string }) => {
            failedPin = text.match(/PIN: (\d{6})/)?.[1] ?? "";
            throw new Error(`sender echoed ${failedPin}`);
          },
        }) as never,
    );

    const result = await runWithMCPContext({ userId: TEST_USER_ID }, () =>
      manageLocks({ action: "lock", executionId, reason: "MCP failed delivery" }, tools()),
    );
    const visibleHistory = await lockService.listLocks(executionId);
    const audits = await getDatabase()
      .select()
      .from(auditLog)
      .where(eq(auditLog.resourceId, executionId));

    expect(failedPin).toMatch(/^\d{6}$/);
    expect(result.success).toBe(false);
    expect(result.error).toContain("Trusted Telegram PIN delivery failed");
    expect(await lockService.getActiveLock(executionId)).toBeNull();
    expect(visibleHistory).toEqual([]);
    expect(JSON.stringify({ result, visibleHistory, audits })).not.toContain(failedPin);
  });

  test("the PIN message names independent task identity while retaining the same-cycle arbitrary note", async () => {
    // The note arrives with the answer that leads straight to the lock, so it is not saved yet
    // when the PIN is sent; the heading must still carry it.
    const noted = await tools().workflow.bindings.services.workflow.save({
      graph: {
        ...graph,
        metadata: { ...graph.metadata, name: `Noted Lock ${suffix}` },
        nodes: [
          { id: "start", type: "start", connections: { default: "describe" } },
          {
            id: "describe",
            type: "agent-directive",
            directive: "Name the task",
            completionCondition: "Named",
            inputSchema: {
              type: "object",
              properties: { execution_note: { type: "string" } },
              required: ["execution_note"],
            },
            connections: { success: "lock-gate" },
          },
          ...graph.nodes.slice(1),
        ],
      },
      userId: TEST_USER_ID,
      visibility: "private",
    });
    extraWorkflowIds.push(noted.id);
    const notedGraph = (await repository.getWorkflowGraph(noted.id, TEST_USER_ID))!;
    const executionId = await executor.startWorkflow(notedGraph, undefined, TEST_USER_ID);
    executionIds.push(executionId);
    await configureValidTelegram();
    let delivered = "";
    telegram.mockImplementation(
      () =>
        ({
          sendMessage: async ({ text }: { text: string }) => {
            delivered = text;
            return { ok: true };
          },
        }) as never,
    );
    await executor.executeStep(executionId);
    const running = (await repository.getExecution(executionId))!;
    await repository.updateExecutionTaskTitle(
      executionId,
      TEST_USER_ID,
      running.revision,
      metadataRevision(null),
      "Release the parser",
    );
    await executor.executeStep(executionId, { execution_note: "Arbitrary lock note" });
    expect(
      delivered.startsWith(
        `🔒 Noted Lock ${suffix} · Release the parser\n${runPageUrl({ executionId })}\n\n`,
      ),
    ).toBe(true);
    expect((await repository.getExecution(executionId))!.note).toBe("Arbitrary lock note");
  });
});
