import { beforeAll, describe, expect, test } from "@jest/globals";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { getDatabase, TokenManager, user } from "@mcp-moira/shared";
import {
  resolveMaterializeDelivery,
  type ContinuationDiagnosis,
  type ContinuationRecoveryResult,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { requestContext } from "../../packages/mcp-server/src/core/request-context.js";
import { getSessionInfo } from "../../packages/mcp-server/src/tools/get-session-info.js";
import { invokeToolDefinition } from "../../packages/mcp-server/src/tools/tool-bindings.js";
import { getToolDefinition } from "../../packages/mcp-server/src/tools/tool-definitions.js";
import { testInstallation } from "../fixtures/runtime.js";

const OWNER = "workflow-history-continuation";

function graph(name: string, task: string, review: string): WorkflowGraph {
  return {
    metadata: { name, version: "1.0.0", description: "Owned history continuation fixture" },
    nodes: [
      { type: "start", id: "start", connections: { default: "task" } },
      {
        type: "agent-directive",
        id: "task",
        directive: task,
        completionCondition: "Task completed",
        inputSchema: { type: "object", properties: {} },
        connections: { success: "review" },
      },
      {
        type: "agent-directive",
        id: "review",
        directive: review,
        completionCondition: "Review completed",
        inputSchema: { type: "object", properties: {} },
        connections: { success: "end" },
      },
      { type: "end", id: "end" },
    ],
  };
}

function attempt(presentation: string): string {
  const found = presentation.match(/Step attempt ID:\s*([a-f0-9-]+)/i);
  if (!found) throw new Error("The actual step did not return its attempt identity");
  return found[1];
}

function asOwner<T>(work: () => T): T {
  return requestContext.run({ userId: OWNER }, work);
}

async function pausedOnCurrentDefinition(changedTask: boolean) {
  const name = `History continuation ${randomUUID().slice(0, 8)}`;
  const tools = testInstallation()();
  const service = tools.workflow.bindings.services.workflow;
  const old = await service.save({
    graph: graph(name, "Historical task", "Historical review"),
    userId: OWNER,
    visibility: "private",
  });
  const current = await service.save({
    graph: {
      ...graph(name, changedTask ? "Current task" : "Historical task", "Current review"),
      id: old.id,
    },
    userId: OWNER,
    expectedRevision: old.revision,
  });
  const repository = tools.workflow.repository;
  const stored = await repository.getWorkflowGraph(current.id, OWNER);
  if (!stored) throw new Error("The owned saved workflow is missing");
  const { engine } = tools;
  const executionId = await engine.executor.startWorkflow(stored, undefined, OWNER);
  await engine.executor.executeStep(executionId, undefined, undefined, {
    userId: OWNER,
    createPresentation: true,
  });
  const presentation = await asOwner(() => engine.getCurrentStep(executionId));
  return { tools, service, repository, engine, old, current, executionId, presentation, stored };
}

// A normal step reminder can mention the code without presenting a blocking notice.
const updateNotice = /^GUIDANCE_UPDATE_REQUIRED:/m;

describe("continuing existing runs after restoring workflow content history", () => {
  beforeAll(async () => {
    const now = new Date().toISOString();
    await getDatabase()
      .insert(user)
      .values({
        id: OWNER,
        email: `${OWNER}@example.test`,
        handle: OWNER,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();
  });

  test("an active legacy definition with a null deletion flag supports steps and guidance updates", async () => {
    const f = await pausedOnCurrentDefinition(false);
    getDatabase().run(sql`UPDATE workflow SET deleted = NULL WHERE id = ${f.current.id}`);
    const review = await asOwner(() =>
      f.engine.executeStep(f.executionId, {}, undefined, attempt(f.presentation)),
    );
    expect(review).toContain("Current review");

    await f.service.save({
      graph: { ...f.stored, metadata: { ...f.stored.metadata, version: "2.0.0" } },
      userId: OWNER,
      expectedRevision: f.current.revision,
    });
    const finish = () =>
      asOwner(() => f.engine.executeStep(f.executionId, {}, undefined, attempt(review)));
    await expect(finish()).rejects.toThrow("GUIDANCE_UPDATE_REQUIRED");
    const confirmed = await asOwner(() =>
      getSessionInfo(
        {
          action: "acknowledge-guidance",
          executionId: f.executionId,
          guidanceVersion: "2.0.0",
        },
        f.tools,
      ),
    );
    expect(confirmed.success).toBe(true);
    await expect(finish()).resolves.toContain("completed");
  });

  test("only separate confirmation unlocks the same attempt and a later upgrade blocks it again", async () => {
    const f = await pausedOnCurrentDefinition(false);
    const updated: WorkflowGraph = {
      ...f.stored,
      metadata: { ...f.stored.metadata, version: "2.0.0" },
      variableRegistry: {
        guide: { type: "string", description: "Review guidance", default: "Current review" },
      },
      nodes: f.stored.nodes.map((node) =>
        node.id === "review"
          ? {
              type: "materialize",
              id: "review",
              basePath: "workspace",
              files: [{ path: "review.md", from: "guide" }],
              connections: { success: "end" },
            }
          : node,
      ),
    };
    const saved = await f.service.save({
      graph: updated,
      userId: OWNER,
      expectedRevision: f.current.revision,
    });
    const read = () => asOwner(() => f.engine.getCurrentStep(f.executionId));
    const submit = () =>
      asOwner(() =>
        invokeToolDefinition(
          getToolDefinition("execution"),
          {
            action: "step",
            processId: f.executionId,
            attemptId: attempt(f.presentation),
            input: {},
          },
          f.tools,
        ),
      );
    const confirm = (guidanceVersion: string, userId = OWNER) =>
      requestContext.run({ userId }, () =>
        invokeToolDefinition(
          getToolDefinition("execution"),
          {
            action: "acknowledge-guidance",
            executionId: f.executionId,
            guidanceVersion,
          },
          f.tools,
        ),
      );
    const before = await f.repository.getExecution(f.executionId);
    const blocked = await submit();
    expect(blocked.isError).toBe(true);
    expect(blocked.content).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining("acknowledge-guidance") }),
    );
    expect(await read()).toContain("1.0.0 to 2.0.0");
    expect((await confirm("2.0.0", "other")).isError).toBe(true);
    expect((await confirm("1.0.0")).isError).toBe(true);
    expect(await read()).toMatch(updateNotice);
    expect(await f.repository.getExecution(f.executionId)).toEqual(before);
    expect((await confirm("2.0.0")).isError).not.toBe(true);
    const confirmed = await f.repository.getExecution(f.executionId);
    expect(confirmed?.revision).toBe(before?.revision);
    expect((await confirm("2.0.0")).isError).not.toBe(true);
    expect(await f.repository.getExecution(f.executionId)).toEqual(confirmed);
    const current = await read();
    expect(current).not.toMatch(updateNotice);
    expect(attempt(current)).toBe(attempt(f.presentation));
    const receipt = await submit();
    const next = receipt.content.find((part) => part.type === "text");
    if (!next || next.type !== "text") throw new Error("Missing step response");
    expect(next.text).not.toContain("guidanceVersion");
    const token = next.text.match(/\/materialize\/([^']+)'/)?.[1];
    if (!token) throw new Error(next.text);
    const delivery = await resolveMaterializeDelivery(
      token,
      TokenManager.getInstance(),
      f.repository,
    );
    expect(delivery).toMatchObject({
      authorized: true,
      files: [{ path: "review.md", content: "Current review" }],
    });
    expect(await read()).not.toContain("guidanceVersion");
    expect((await f.repository.getExecution(f.executionId))?.workflowVersion).toBe("1.0.0");
    await f.service.save({
      graph: {
        ...updated,
        metadata: { ...updated.metadata, version: "3.0.0" },
        variableRegistry: {
          guide: { type: "string", description: "Review guidance", default: "Revised review" },
        },
      },
      userId: OWNER,
      expectedRevision: saved.revision,
    });
    expect(await submit()).toEqual(receipt);
    expect((await confirm("2.0.0")).isError).toBe(true);
    const pending = await read();
    expect(pending).toContain("2.0.0 to 3.0.0");
    const fresh = pending.match(/\/materialize\/([^']+)'/)?.[1];
    if (!fresh) throw new Error("Missing refreshed materialize grant");
    expect(
      await resolveMaterializeDelivery(fresh, TokenManager.getInstance(), f.repository),
    ).toMatchObject({
      authorized: true,
      files: [{ path: "review.md", content: "Revised review" }],
    });
    expect(await read()).toMatch(updateNotice);
    expect((await confirm("3.0.0")).isError).not.toBe(true);
    expect(await read()).not.toMatch(updateNotice);
  });

  test("acknowledgement cannot authorize an incompatible step or skip recovery", async () => {
    const f = await pausedOnCurrentDefinition(false);
    await f.service.save({
      graph: {
        ...f.stored,
        metadata: { ...f.stored.metadata, version: "2.0.0" },
        nodes: f.stored.nodes.map((n) => (n.id === "task" ? { ...n, directive: "New task" } : n)),
      },
      userId: OWNER,
      expectedRevision: f.current.revision,
    });
    const recover = () =>
      asOwner(() =>
        getSessionInfo(
          { action: "recover", executionId: f.executionId, nodeId: "review" },
          f.tools,
        ),
      );
    const before = await f.repository.getExecution(f.executionId);
    const refused = await recover();
    expect(refused.success).toBe(false);
    expect(refused.error).toContain("GUIDANCE_UPDATE_REQUIRED");
    expect(await f.repository.getExecution(f.executionId)).toEqual(before);
    await f.repository.acknowledgeGuidance(f.executionId, OWNER, "2.0.0");
    await expect(asOwner(() => f.engine.getCurrentStep(f.executionId))).rejects.toThrow(
      "CURRENT_PRESENTATION_STALE",
    );
    const answerFromPage = () =>
      f.engine.executor.executeStep(f.executionId, {}, undefined, {
        userId: OWNER,
        answeredBy: { role: "user", userId: OWNER },
        createPresentation: true,
      });
    await expect(answerFromPage()).rejects.toThrow("CURRENT_PRESENTATION_STALE");
    expect((await f.repository.getCurrentExecutionAttempt(f.executionId, OWNER))?.attemptId).toBe(
      attempt(f.presentation),
    );
    expect((await recover()).success).toBe(true);
    expect(await answerFromPage()).toContain("completed");
  });

  test.each(["agent", "page"])(
    "a redeploy before a %s answer acquires write ownership preserves the presentation",
    async (source) => {
      const f = await pausedOnCurrentDefinition(false);
      const before = await f.repository.getExecution(f.executionId);
      const claim = f.repository.claimExecutionAttempt.bind(f.repository);
      f.repository.claimExecutionAttempt = async (input) => {
        await f.service.save({
          graph: { ...f.stored, metadata: { ...f.stored.metadata, version: "2.0.0" } },
          userId: OWNER,
          expectedRevision: f.current.revision,
        });
        return claim(input);
      };
      await expect(
        source === "page"
          ? f.engine.executor.executeStep(f.executionId, {}, undefined, {
              userId: OWNER,
              answeredBy: { role: "user", userId: OWNER },
              createPresentation: true,
            })
          : asOwner(() =>
              f.engine.executeStep(f.executionId, {}, undefined, attempt(f.presentation)),
            ),
      ).rejects.toThrow(/ATTEMPT_STALE|CURRENT_PRESENTATION_STALE/);
      expect(await f.repository.getExecution(f.executionId)).toEqual(before);
      expect(await asOwner(() => f.engine.getCurrentStep(f.executionId))).toMatch(updateNotice);
      await f.repository.acknowledgeGuidance(f.executionId, OWNER, "2.0.0");
      expect(await asOwner(() => f.engine.getCurrentStep(f.executionId))).toBe(f.presentation);
    },
  );

  test("a version change after recovery commits leaves a readable directive", async () => {
    const f = await pausedOnCurrentDefinition(true);
    await f.service.rollback(f.current.id, OWNER, f.old.historyRevision, f.current.revision);
    const move = f.repository.recoverExecutionToNode.bind(f.repository);
    f.repository.recoverExecutionToNode = async (input) => {
      const result = await move(input);
      const current = (await f.repository.getWorkflowGraph(f.current.id, OWNER))!;
      await f.repository.saveWorkflow(
        { ...current, metadata: { ...current.metadata, version: "2.0.0" } },
        OWNER,
      );
      return result;
    };
    const result = await asOwner(() =>
      getSessionInfo({ action: "recover", executionId: f.executionId, nodeId: "review" }, f.tools),
    );
    expect(result.error).toContain("GUIDANCE_UPDATE_REQUIRED");
    await f.repository.acknowledgeGuidance(f.executionId, OWNER, "2.0.0");
    const review = await asOwner(() => f.engine.getCurrentStep(f.executionId));
    expect(review).toContain("Historical review");
    expect(review).toContain("Review completed");
    expect(
      await asOwner(() => f.engine.executeStep(f.executionId, {}, undefined, attempt(review))),
    ).toContain("completed");
  });

  test("a compatible restore keeps the presented step usable and executes the restored future step", async () => {
    const f = await pausedOnCurrentDefinition(false);
    await f.service.rollback(f.current.id, OWNER, f.old.historyRevision, f.current.revision);

    const diagnosis = await asOwner(() =>
      getSessionInfo({ action: "diagnose", executionId: f.executionId }, f.tools),
    );
    expect(diagnosis.success).toBe(true);
    expect((diagnosis.data as ContinuationDiagnosis).continuable).toBe(true);

    const review = await asOwner(() =>
      f.engine.executeStep(f.executionId, {}, undefined, attempt(f.presentation)),
    );
    expect(review).toContain("Historical review");
    expect(review).not.toContain("Current review");
    const finished = await asOwner(() =>
      f.engine.executeStep(f.executionId, {}, undefined, attempt(review)),
    );
    expect(finished).toContain("completed");
    expect((await f.repository.getExecution(f.executionId))?.status).toBe("completed");
  });

  test("an incompatible restore requires diagnosis and explicit recovery before that same run continues", async () => {
    const f = await pausedOnCurrentDefinition(true);
    await f.service.rollback(f.current.id, OWNER, f.old.historyRevision, f.current.revision);

    const result = await asOwner(() =>
      getSessionInfo({ action: "diagnose", executionId: f.executionId }, f.tools),
    );
    expect(result.success).toBe(true);
    const diagnosis = result.data as ContinuationDiagnosis;
    expect(diagnosis.continuable).toBe(false);
    expect(diagnosis.attempt?.boundToCurrentDefinition).toBe(false);
    expect(diagnosis.causes).toContainEqual(
      expect.objectContaining({
        kind: "continuation_changed",
        blocks: true,
        changed: ["node.directive"],
      }),
    );

    const recovery = await asOwner(() =>
      getSessionInfo({ action: "recover", executionId: f.executionId, nodeId: "review" }, f.tools),
    );
    expect({ success: recovery.success, error: recovery.error }).toEqual({
      success: true,
      error: undefined,
    });
    const recovered = recovery.data as ContinuationRecoveryResult;
    expect(recovered.presentation).toContain("Historical review");
    const finished = await asOwner(() =>
      f.engine.executeStep(f.executionId, {}, undefined, attempt(recovered.presentation)),
    );
    expect(finished).toContain("completed");
    expect((await f.repository.getExecution(f.executionId))?.status).toBe("completed");
  });
});
