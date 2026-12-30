import {
  AgentMessageQueue,
  GraphExecutionEngine,
  InMemoryRepository,
  MaterializeHandler,
  projectExecutionRun,
  type WorkflowExecution,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";

function progressExecution(
  currentNodeId: string | null,
  status: "running" | "completed",
  waitingForInputNodeId: string,
  variables: Record<string, unknown>,
): WorkflowExecution {
  return {
    executionId: "todo-progress",
    workflowId: "todo-list",
    userId: "user",
    currentNodeId,
    waitingForInputNodeId,
    globalContext: {
      variables,
      nodeStates: {},
      executionId: "todo-progress",
      workflowId: "todo-list",
      userId: "user",
    },
    status,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    note: "Complete the release checklist",
  };
}

describe("todo-list minimal sequential checklist", () => {
  const workflow = catalogGraph("todo-list");

  test("has only the bounded sequential checklist contract", () => {
    expect(workflow.variableRegistry?.tasks).toMatchObject({
      type: "array",
      minItems: 1,
      maxItems: 100,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["action", "expected_result"],
      },
    });
    expect(workflow.variableRegistry?.tasks).not.toHaveProperty("default");

    const obtain = workflow.nodes.find((node) => node.id === "obtain-tasks");
    expect(obtain?.type).toBe("agent-directive");
    if (obtain?.type !== "agent-directive") throw new Error("obtain-tasks missing");
    const guide = workflow.variableRegistry?.workflow_guide?.default;
    expect(typeof guide).toBe("string");
    expect(guide).toContain("A rule that does not apply");
    expect(guide).toContain("keeps every item, its wording, and its scope");
    expect(guide).toContain("Content and order are separate responsibilities");
    expect(guide).toContain("must expose that reordering before work starts");
    expect(guide).toContain("report a real dependency cycle");
    const executionGuide = workflow.variableRegistry?.execution_guide?.default;
    expect(executionGuide).toContain("An inventory, metric, test count, log analysis");
    expect(executionGuide).toContain("requested domain result");

    const materialize = workflow.nodes.find((node) => node.id === "materialize-workflow-guide");
    expect(materialize).toMatchObject({
      type: "materialize",
      basePath: "./moira-ws/todo-list-{{executionId}}",
      files: [
        { path: "workflow-guide.md", from: "workflow_guide" },
        { path: "execution.md", from: "execution_guide" },
        { path: "revision.md", from: "revision_guide" },
        { path: "coordination.md", from: "coordination_guide" },
        { path: "acceptance.md", from: "acceptance_guide" },
        { path: "authority.md", from: "authority_guide" },
      ],
      progressNodeId: "checklist",
    });

    expect(obtain.directive).toContain("workflow-guide.md");
    expect(obtain.directive).toContain("caller-supplied schema-valid task array");
    expect(obtain.directive).toContain("otherwise plan the checklist once");
    expect(obtain.directive).not.toContain("Content and order are separate responsibilities");
    expect(obtain.completionCondition).toContain("guide-compliant");

    const execute = workflow.nodes.find((node) => node.id === "execute-task");
    expect(execute?.type).toBe("agent-directive");
    if (execute?.type !== "agent-directive") throw new Error("execute-task missing");
    expect(execute.directive).toContain("execution.md");
    expect(guide).toContain("## Project and caller requirements");
    expect(execute.directive).toContain("workflow-guide.md → Project and caller requirements");
    expect(execute.directive).not.toContain("Build or revise the list");
    expect(execute.directive).toContain("acceptance.md → Handling findings");
    expect(execute.inputSchema).toEqual({
      type: "object",
      additionalProperties: false,
      properties: {
        evidence: {
          type: "string",
          description: "Concise evidence that the current task expected result was verified",
          minLength: 1,
          maxLength: 500,
        },
      },
      required: ["evidence", "progress_execution_outcome"],
      globalInputs: ["progress_execution_outcome"],
    });
    expect(execute.directive).toContain(
      'If the task is incomplete or blocked, do not call `execution({ action: "step", processId, attemptId, input })`',
    );
    expect(execute.connectionLabels?.success).toEqual({
      label: "task done, prepare the next one",
      cycle: {
        cause: "The current task is done, so the cursor advances and the next task is prepared.",
        exit: "No tasks remain on the checklist.",
      },
    });

    // The checklist may be replaced mid-run, but only through a jump target: no node routes into
    // it, so a revision is always a deliberate agent decision, never a step the flow walks into.
    const revise = workflow.nodes.find((node) => node.id === "teleport-revise-tasks");
    expect(revise?.type).toBe("teleport");
    if (revise?.type !== "teleport") throw new Error("teleport-revise-tasks missing");
    expect(
      workflow.nodes.some((node) =>
        Object.values(
          (node as { connections?: Record<string, string> }).connections ?? {},
        ).includes("teleport-revise-tasks"),
      ),
    ).toBe(false);
    for (const reader of [obtain, execute, revise]) {
      expect(reader.directive).toContain("./moira-ws/todo-list-{{executionId}}");
      expect(reader.directive).toContain("coordination.md");
      expect(reader.directive).toContain("authority.md");
    }
    expect(revise.directive).toContain("revision.md");
    expect(revise.directive).toContain("workflow-guide.md");
    // The last item and a revision that removes the entire tail can both finish the run.
    for (const terminal of [execute, revise]) {
      expect(terminal.directive).toContain("acceptance.md");
      expect(terminal.directive).toContain("personally verify the entire assignment as lead");
      expect(terminal.completionCondition).toContain("the lead’s personal check");
    }
    expect(JSON.stringify(workflow)).not.toMatch(
      /fresh critic|independent (?:judgment|acceptance|decision)|separate informed reviewer/i,
    );
    expect(revise.hint).toContain("Not for a task that is merely hard, blocked, or failing");
    // Older callers can still send a position. The checklist cases check who owns it.
    expect(revise.inputSchema).toMatchObject({
      properties: { resume_from_task: { type: "integer", minimum: 1, maximum: 101 } },
    });

    const end = workflow.nodes.find((node) => node.id === "end");
    expect(end?.type).toBe("end");
    if (end?.type !== "end") throw new Error("end missing");
    expect(end.finalOutput).toEqual([]);
    // The flow carries no reminder of its own: a per-workflow reminder replaces the global chain
    // (model, agent, global) instead of adding to it, so the two rules that used to live only there
    // now belong to the node that owns per-task behaviour.
    expect(workflow.systemReminder).toBeUndefined();
    expect(execute.directive).toContain("do not ask for approval between tasks");
    expect(execute.directive).toContain("or add an aggregate result report");

    const serialized = JSON.stringify(workflow);
    for (const removedContract of [
      "task_outcomes",
      "result_code",
      "terminal_status",
      "report_counts_valid",
      "jsonFingerprint",
      "canAppend",
      "audit_mode",
      "task_source_path",
    ]) {
      expect(serialized).not.toContain(removedContract);
    }
  });

  test("materialization stays paused until the canonical guide is delivered", async () => {
    const materialize = workflow.nodes.find(
      (candidate) => candidate.id === "materialize-workflow-guide",
    );
    if (!materialize || materialize.type !== "materialize") {
      throw new Error("materialize-workflow-guide missing");
    }

    const repository = new InMemoryRepository();
    const engine = new GraphExecutionEngine(repository);
    const context = {
      variables: {},
      nodeStates: {},
      executionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workflowId: workflow.id ?? "workflow",
      userId: "workflow-test-user",
    };
    const handler = new MaterializeHandler(
      { createMaterializeToken: () => "materialize-token" },
      () => "https://moira.example",
    );

    const firstQueue = new AgentMessageQueue();
    const firstPresentation = await handler.execute(
      materialize,
      context,
      firstQueue,
      repository,
      engine,
      undefined,
      workflow.variableRegistry,
    );
    expect(firstPresentation.action).toBe("pause");
    expect(firstPresentation.outputPath).toBeUndefined();
    expect(firstQueue.peekNext()).toMatchObject({
      nodeId: "materialize-workflow-guide",
      completionCondition:
        "Deliver the files by either route above, then complete this step with null or {}.",
    });
    expect((firstQueue.peekNext() as { directive: string }).directive).toContain(
      "workflow-guide.md",
    );

    // A client download/extraction failure submits no completion. Re-presenting the same current
    // node must remain paused and issue a fresh command rather than advance into checklist intake.
    const retryQueue = new AgentMessageQueue();
    const secondPresentation = await handler.execute(
      materialize,
      context,
      retryQueue,
      repository,
      engine,
      undefined,
      workflow.variableRegistry,
    );
    expect(secondPresentation.action).toBe("pause");
    expect(secondPresentation.outputPath).toBeUndefined();
    expect((retryQueue.peekNext() as { directive: string }).directive).toContain(
      "workflow-guide.md",
    );

    const failingHandler = new MaterializeHandler({
      createMaterializeToken: () => {
        throw new Error("materialize grant unavailable");
      },
    });
    await expect(
      failingHandler.execute(
        materialize,
        context,
        new AgentMessageQueue(),
        repository,
        engine,
        undefined,
        workflow.variableRegistry,
      ),
    ).rejects.toThrow("materialize grant unavailable");
  });

  test("projects truthful progress for ordinary and empty-tail revision completion", () => {
    const executionVariables = {
      current_task: 2,
      total_tasks: 2,
      current_task_action: "Run the relevant test command",
      current_task_expected_result: "The command exits successfully and all relevant tests pass",
      progress_checklist_outcome: "2 ordered tasks ready",
      progress_execution_outcome: "First task verified",
    };
    const activeTask = projectExecutionRun(
      workflow,
      progressExecution("execute-task", "running", "execute-task", executionVariables),
    );
    expect(activeTask?.activeNodeId).toBe("work");
    expect(activeTask?.nodes[2]).toMatchObject({
      label: "Task 2/2",
      state: "current",
      content: {
        summary: executionVariables.current_task_action,
        outcome: "First task verified",
        next: "Verify the expected result stated in the current directive",
      },
    });

    const activeRevision = projectExecutionRun(
      workflow,
      progressExecution("teleport-revise-tasks", "running", "teleport-revise-tasks", {
        progress_checklist_outcome: "2 ordered tasks ready",
        progress_execution_outcome: "First task verified",
      }),
    );
    expect(activeRevision?.activeNodeId).toBe("work");
    expect(activeRevision?.nodes[2]).toMatchObject({
      state: "current",
      content: {
        outcome: "First task verified",
      },
    });

    // These executions carry no route log, so completion infers nothing: no block is done.
    for (const waitingNode of ["execute-task", "teleport-revise-tasks"]) {
      const completed = projectExecutionRun(
        workflow,
        progressExecution(null, "completed", waitingNode, executionVariables),
      );
      expect(completed?.routeRecorded).toBe(false);
      expect(completed?.nodes.map(({ status }) => status)).toEqual([
        "pending",
        "pending",
        "pending",
      ]);
    }

    const primaryState = JSON.stringify(
      workflow.nodes.map((candidate) => ({
        cases: candidate.type === "condition" ? candidate.cases : undefined,
        expressions: candidate.type === "expression" ? candidate.expressions : undefined,
        connections: candidate.connections,
      })),
    );
    expect(primaryState).not.toContain("progress_");
  });
});
