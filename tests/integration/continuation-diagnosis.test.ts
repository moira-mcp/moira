import { beforeAll, afterEach, describe, expect, test } from "@jest/globals";
import { and, eq } from "drizzle-orm";
import { AuditAction, auditLog, getDatabase, user } from "@mcp-moira/shared";
import {
  EXTENSION_API_VERSION,
  ExtensionInvocationError,
  ExtensionRegistry,
  type ContinuationCause,
  type ContinuationDiagnosis,
  type ContinuationRecoveryResult,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { requestContext } from "../../packages/mcp-server/src/core/request-context.js";
import { executeStep } from "../../packages/mcp-server/src/tools/execute-step.js";
import { getSessionInfo } from "../../packages/mcp-server/src/tools/get-session-info.js";
import { createTestMoira, testInstallation } from "../fixtures/runtime.js";
const tools = testInstallation();

const USER_ID = "continuation-diagnosis-user";
const OTHER_USER_ID = "continuation-diagnosis-other-user";

function workflow(name: string): WorkflowGraph {
  return {
    metadata: { name, version: "1.0.0", description: "Diagnosis test" },
    variableRegistry: {
      target: { type: "string", description: "Where the work lands" },
    },
    nodes: [
      { type: "start", id: "start", connections: { default: "task" } },
      {
        type: "agent-directive",
        id: "task",
        directive: "Do the work",
        completionCondition: "Done",
        inputSchema: {
          type: "object",
          properties: { summary: { type: "string" } },
          globalInputs: ["target"],
        },
        connections: { success: "end" },
      },
      { type: "end", id: "end" },
    ],
  };
}

async function createUser(id: string): Promise<void> {
  const now = new Date().toISOString();
  await getDatabase()
    .insert(user)
    .values({
      id,
      email: `${id}@example.test`,
      handle: id,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing();
}

/** Start a run and leave it paused on `task` with a presented attempt, as an agent would find it. */
async function pausedRun(source: string | WorkflowGraph, client = tools()) {
  const repository = client.workflow.repository;
  const saved = await client.workflow.bindings.services.workflow.save({
    graph: typeof source === "string" ? workflow(source) : source,
    userId: USER_ID,
    visibility: "private",
  });
  const stored = (await repository.getWorkflowGraph(saved.id, USER_ID))!;
  const engine = client.engine;
  const executionId = await engine.executor.startWorkflow(stored, undefined, USER_ID);
  await engine.executor.executeStep(executionId, undefined, undefined, {
    userId: USER_ID,
    createPresentation: true,
  });
  return { repository, workflowId: saved.id, stored, executionId };
}

async function diagnose(executionId: string, asUser = USER_ID) {
  return requestContext.run({ userId: asUser }, () =>
    getSessionInfo({ action: "diagnose", executionId }, tools()),
  );
}

function causeKinds(diagnosis: ContinuationDiagnosis): string[] {
  return diagnosis.causes.map((cause: ContinuationCause) => cause.kind);
}

describe("diagnosing why a paused run cannot continue", () => {
  beforeAll(async () => {
    await createUser(USER_ID);
    await createUser(OTHER_USER_ID);
  });

  test("a healthy paused run reports itself continuable and names no cause", async () => {
    const { executionId } = await pausedRun("diagnosis-healthy");

    const result = await diagnose(executionId);
    const diagnosis = result.data as ContinuationDiagnosis;

    expect(result.success).toBe(true);
    expect(diagnosis.continuable).toBe(true);
    expect(diagnosis.causes).toEqual([]);
    expect(diagnosis.currentNodeId).toBe("task");
    expect(diagnosis.currentNodeExists).toBe(true);
    expect(diagnosis.attempt?.boundToCurrentDefinition).toBe(true);
  });

  test("a metadata-only redeploy still reports the run continuable", async () => {
    const { repository, stored, executionId } = await pausedRun("diagnosis-metadata-only");
    await repository.saveWorkflow(
      { ...stored, metadata: { ...stored.metadata, version: "2.0.0", tags: ["reorganised"] } },
      USER_ID,
    );

    const diagnosis = (await diagnose(executionId)).data as ContinuationDiagnosis;

    expect(diagnosis.continuable).toBe(true);
    expect(diagnosis.causes).toEqual([]);
  });

  test.each([
    ["node.directive", (node: Record<string, unknown>) => (node.directive = "Do other work")],
    [
      "node.completionCondition",
      (node: Record<string, unknown>) => (node.completionCondition = "Something else"),
    ],
    [
      "node.inputSchema",
      (node: Record<string, unknown>) => {
        (node.inputSchema as { properties: Record<string, unknown> }).properties.extra = {
          type: "string",
        };
      },
    ],
    [
      "node.connections",
      (node: Record<string, unknown>) => (node.connections = { success: "start" }),
    ],
  ])("names %s as the fact that changed, not a generic mismatch", async (fact, mutate) => {
    const { repository, stored, executionId } = await pausedRun(`diagnosis-${fact}`);
    const changed = structuredClone(stored);
    mutate(changed.nodes.find((node) => node.id === "task")! as unknown as Record<string, unknown>);
    await repository.saveWorkflow(changed, USER_ID);

    const diagnosis = (await diagnose(executionId)).data as ContinuationDiagnosis;

    expect(diagnosis.continuable).toBe(false);
    const cause = diagnosis.causes.find((entry) => entry.kind === "continuation_changed");
    expect(cause).toBeDefined();
    expect(cause && "changed" in cause ? cause.changed : []).toEqual([fact]);
    expect(diagnosis.attempt?.boundToCurrentDefinition).toBe(false);
  });

  test("names the registry entry the paused node declares when only that entry changed", async () => {
    const { repository, stored, executionId } = await pausedRun("diagnosis-registry");
    await repository.saveWorkflow(
      {
        ...stored,
        variableRegistry: {
          target: { type: "string", description: "Where the work lands", enum: ["a", "b"] },
        },
      },
      USER_ID,
    );

    const diagnosis = (await diagnose(executionId)).data as ContinuationDiagnosis;

    const cause = diagnosis.causes.find((entry) => entry.kind === "continuation_changed");
    expect(cause && "changed" in cause ? cause.changed : []).toEqual(["registry.target"]);
  });

  test("reports the paused node as absent when it was deleted", async () => {
    const { repository, stored, executionId } = await pausedRun("diagnosis-deleted-node");
    await repository.saveWorkflow(
      {
        ...stored,
        nodes: [
          { type: "start", id: "start", connections: { default: "end" } },
          { type: "end", id: "end" },
        ],
      },
      USER_ID,
    );

    const diagnosis = (await diagnose(executionId)).data as ContinuationDiagnosis;

    expect(diagnosis.currentNodeExists).toBe(false);
    expect(causeKinds(diagnosis)).toContain("node_missing");
    expect(diagnosis.continuable).toBe(false);
  });

  test("names a reference the presented step cannot resolve from the context", async () => {
    const { repository, stored, executionId } = await pausedRun("diagnosis-unresolved-reference");
    const changed = structuredClone(stored);
    const node = changed.nodes.find((candidate) => candidate.id === "task")! as unknown as {
      directive: string;
    };
    node.directive = "Do the work in {{deploymentTarget}}";
    await repository.saveWorkflow(changed, USER_ID);

    const diagnosis = (await diagnose(executionId)).data as ContinuationDiagnosis;

    const cause = diagnosis.causes.find((entry) => entry.kind === "unresolved_references");
    expect(cause && "references" in cause ? cause.references : []).toEqual(["deploymentTarget"]);
  });

  test("recovery checks active references in owned notes and playbooks without presenting them", async () => {
    const { repository, stored, executionId } = await pausedRun("diagnosis-authored-text");
    const playbooks = tools().workflow.bindings.services.playbook;
    const key = "diagnosis-source";
    await tools().workflow.bindings.services.note.save(USER_ID, {
      key,
      value: "{{#if retry}}{{oldNote}}{{else}}Note {{project}}{{/if}}",
    });
    await playbooks.save(USER_ID, {
      slug: key,
      content: "{{#unless retry}}Guide {{team}}{{else}}{{oldGuide}}{{/unless}}",
    });
    await playbooks.save(OTHER_USER_ID, { slug: key, content: "Example {{literal}}" });
    await playbooks.setVisibility(OTHER_USER_ID, OTHER_USER_ID, key, "public");
    const task = stored.nodes.find((node) => node.id === "task");
    if (task?.type !== "agent-directive") throw new Error("Missing task");
    task.directive = `{{note:${key}}} {{playbook:${key}}} {{playbook:@${OTHER_USER_ID}/${key}}}`;
    await repository.saveWorkflow(stored, USER_ID);
    const noteReads = () =>
      getDatabase()
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(and(eq(auditLog.resourceId, key), eq(auditLog.action, AuditAction.NOTE_GET)));
    const reads = await noteReads();
    const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
    const diagnosis = (await diagnose(executionId)).data as ContinuationDiagnosis;
    expect(diagnosis.causes).toContainEqual({
      kind: "unresolved_references",
      references: ["project", "team"],
      blocks: false,
    });

    const recover = (variableValues: Record<string, string>) =>
      requestContext.run({ userId: USER_ID }, () =>
        getSessionInfo({ action: "recover", executionId, nodeId: "task", variableValues }, tools()),
      );
    const refused = await recover({});
    expect(refused.success).toBe(false);
    expect(refused.error).toContain("project");
    expect(refused.error).toContain("team");
    expect(await repository.getCurrentExecutionAttempt(executionId, USER_ID)).toEqual(attempt);
    expect(await noteReads()).toEqual(reads);

    const resumed = await recover({ project: "Beta", team: "Blue" });
    expect(resumed.data).toMatchObject({
      presentation: expect.stringContaining("Note Beta Guide Blue Example {{literal}}"),
    });
    expect(await noteReads()).toHaveLength(reads.length + 1);
  });

  describe("recovery after a parent connection changes", () => {
    const owners: ReturnType<typeof createTestMoira>[] = [];
    afterEach(async () => {
      await Promise.all(owners.splice(0).map((c) => c.close()));
    });

    async function pauseInChild(outcome: "lost" | "received") {
      const registry = new ExtensionRegistry();
      registry.register({
        apiVersion: EXTENSION_API_VERSION,
        name: "dispatch",
        version: "1.0.0",
        entrypoint: "dist/index.js",
        nodes: [
          {
            type: "dispatch.submit",
            title: "Submit order",
            configSchema: { type: "object" },
            outputSchema: { type: "object", properties: { receipt: { type: "string" } } },
          },
        ],
      });
      const local = createTestMoira().register("registry", registry);
      owners.push(local);

      const submissions: string[] = [];
      local.register("runner", {
        async invoke({ executionId }) {
          submissions.push(executionId);
          if (outcome === "lost") throw new ExtensionInvocationError("timeout", "Order reply lost");
          return { output: { receipt: "order-42" } };
        },
      });

      const child = workflow(`order-child-${outcome}`);
      child.nodes = [
        { type: "start", id: "start", connections: { default: "submit" } },
        { type: "dispatch.submit", id: "submit", config: {}, connections: { success: "review" } },
        {
          type: "agent-directive",
          id: "review",
          directive: "Confirm {{submit.receipt}} for {{executionId}}",
          completionCondition: "Order confirmed",
          inputSchema: {
            type: "object",
            properties: { confirmed: { type: "boolean" } },
            required: ["confirmed"],
          },
          connections: { success: "end" },
        },
        { type: "end", id: "end" },
      ];
      local
        .resolve("services")
        .sqlite.prepare(
          "INSERT INTO user (id,email,handle,createdAt,updatedAt) VALUES (?,?,?,'now','now')",
        )
        .run(USER_ID, USER_ID + "@example.test", USER_ID);
      const context = local.resolve("tools");
      return { ...(await pauseWithChild(child, context)), submissions, context };
    }

    async function pauseWithChild(child: WorkflowGraph, client = tools()) {
      const saved = await client.workflow.bindings.services.workflow.save({
        graph: child,
        userId: USER_ID,
        visibility: "private",
      });
      const parent = workflow(`parent-${child.metadata.name}`);
      parent.nodes[1] = {
        type: "subgraph",
        id: "task",
        graphId: saved.id,
        inputMapping: {},
        outputMapping: {},
        connections: { success: "end" },
      };
      const { repository, stored, executionId } = await pausedRun(parent, client);
      const nested = stored.nodes.find((node) => node.type === "subgraph")!;
      nested.connections.success = "report";
      stored.nodes.push({
        type: "agent-directive",
        id: "report",
        directive: "Report the confirmed order",
        completionCondition: "Reported",
        connections: { success: "end" },
      });
      await repository.saveWorkflow(stored, USER_ID);
      const recover = () =>
        requestContext.run({ userId: USER_ID }, () =>
          getSessionInfo({ action: "recover", executionId, nodeId: "task" }, client),
        );
      return { repository, executionId, recover };
    }

    test.each(["materialize", "lock"])(
      "an inline %s cannot issue a request for a standalone run",
      async (type) => {
        const child = workflow(`inline-${type}`);
        child.variableRegistry = {
          content: { type: "string", description: "Guide", default: "Review" },
        };
        child.nodes[1] =
          type === "materialize"
            ? {
                type,
                id: "task",
                basePath: "{{#if target}}out{{/if}}",
                files: [{ path: "guide.md", from: "content" }],
                connections: { success: "end" },
              }
            : { type: "lock", id: "task", reason: "Approve", connections: { unlocked: "end" } };
        const { repository, executionId, recover } = await pauseWithChild(child);
        const before = await repository.getExecution(executionId);
        const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
        expect(before?.globalContext.variables._activeSubprocess).toMatchObject({
          waitingNodeId: "task",
        });
        const result = await recover();
        expect(await repository.getCurrentExecutionAttempt(executionId, USER_ID)).toEqual(attempt);
        expect(await repository.getExecution(executionId)).toEqual(before);
        expect(result).toMatchObject({ success: false, code: "RECOVERY_REFUSED" });
      },
    );

    test("a lost reply cannot be resubmitted via the neighboring instance", async () => {
      const [lost, received] = await Promise.all([pauseInChild("lost"), pauseInChild("received")]);
      const [blocked, continued] = await Promise.all([lost.recover(), received.recover()]);
      expect(blocked).toMatchObject({ success: false, code: "RECOVERY_REFUSED" });
      expect(continued.success).toBe(true);
      expect(await received.repository.getExecution(lost.executionId)).toBeNull();
      expect(lost.submissions).toHaveLength(1);
      expect(received.submissions).toHaveLength(1);
    });

    test("a lost child reply stays unresolved without submitting the order again", async () => {
      const { repository, executionId, submissions, recover } = await pauseInChild("lost");
      const before = await repository.getExecution(executionId);
      const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
      expect(submissions).toHaveLength(1);
      expect(before?.currentNodeId).toBe("task");
      expect(before?.globalContext.variables._activeSubprocess).toMatchObject({
        childExecutionId: submissions[0],
        waitingNodeId: "submit",
      });
      expect(attempt?.response).toContain("Order reply lost");
      const result = await recover();
      expect(submissions).toHaveLength(1);
      expect(result).toMatchObject({ success: false, code: "RECOVERY_REFUSED" });
      expect(result.error).toMatch(/child.*submit/i);
      expect(result.error).not.toMatch(
        /variableValues|correct your input|retry with the corrected input/i,
      );
      expect(await repository.getExecution(executionId)).toEqual(before);
      expect(await repository.getCurrentExecutionAttempt(executionId, USER_ID)).toEqual(attempt);
    });

    test("the same child can confirm its stored receipt and take the updated parent route", async () => {
      const { executionId, submissions, recover, context } = await pauseInChild("received");
      const result = await recover();
      expect(result.success).toBe(true);
      const { presentation } = result.data as ContinuationRecoveryResult;
      expect(presentation).toContain(`Confirm order-42 for ${submissions[0]}`);
      const attemptId = presentation.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1];
      const next = await requestContext.run({ userId: USER_ID }, () =>
        executeStep({ processId: executionId, attemptId, input: { confirmed: true } }, context),
      );
      expect(next.data).toContain("Report the confirmed order");
      expect(submissions).toHaveLength(1);
    });
  });

  test("reports a recorded execution error", async () => {
    const { repository, executionId } = await pausedRun("diagnosis-recorded-error");
    await repository.appendError(executionId, {
      timestamp: Date.now(),
      nodeId: "task",
      errorType: "validation",
      message: "the agent answered with the wrong shape",
    });

    const diagnosis = (await diagnose(executionId)).data as ContinuationDiagnosis;

    const cause = diagnosis.causes.find((entry) => entry.kind === "recorded_error");
    expect(cause && "message" in cause ? cause.message : "").toBe(
      "the agent answered with the wrong shape",
    );
    expect(cause?.blocks).toBe(false);
    expect(diagnosis.continuable).toBe(true);
  });

  test("refuses another owner's execution and reveals nothing about it", async () => {
    const { executionId } = await pausedRun("diagnosis-foreign-owner");

    const result = await diagnose(executionId, OTHER_USER_ID);

    expect(result.success).toBe(false);
    expect(result.data).toBeUndefined();
    expect(result.error).not.toContain("task");
    expect(result.error).not.toContain("Do the work");
  });
});
