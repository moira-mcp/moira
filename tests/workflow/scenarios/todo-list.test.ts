import {
  AgentMessageQueue,
  GraphExecutionEngine,
  GraphValidator,
  InMemoryRepository,
  MaterializeHandler,
  projectExecutionRun,
  type WorkflowExecution,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { calculateCoverage } from "../../helpers/coverage-calculator.js";
import {
  runScenario as executeScenario,
  type ScenarioResult,
  type TestScenario,
} from "../../helpers/scenario-runner.js";
import { catalogGraph } from "../../helpers/catalog-graphs.js";

const coverageResults: ScenarioResult[] = [];

async function runScenario(workflow: WorkflowGraph, scenario: TestScenario) {
  const result = await executeScenario(workflow, scenario, { engineSetup: configureMaterialize });
  coverageResults.push(result);
  if (!result.passed) throw new Error(JSON.stringify(result, null, 2));
  return result;
}

function configureMaterialize(engine: GraphExecutionEngine): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, MaterializeHandler> })
    .nodeHandlers;
  handlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "materialize-token" },
      () => "https://moira.example",
    ),
  );
}

function loadProductionWorkflow(): WorkflowGraph {
  return catalogGraph("todo-list");
}

const suppliedTasks = [
  {
    action: "Create the requested file and inspect its contents",
    expected_result: "The file exists with exactly the requested contents",
  },
  {
    action: "Run the relevant test command",
    expected_result: "The command exits successfully and all relevant tests pass",
  },
];

const threeTasks = [
  ...suppliedTasks,
  {
    action: "Check the generated documentation",
    expected_result: "The published example matches the requested file",
  },
];

const reviseAfterFirst = {
  afterNode: "execute-task",
  visitNumber: 2,
  teleportTo: "teleport-revise-tasks",
};

const intake = (tasks: typeof suppliedTasks) => ({
  tasks,
  progress_checklist_outcome: `${tasks.length} ordered tasks ready`,
  execution_note: "Work the checklist",
});

const completedTask = (evidence: string) => ({
  evidence,
  progress_execution_outcome: evidence,
});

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
  let workflow: WorkflowGraph;

  beforeAll(() => {
    workflow = loadProductionWorkflow();
  });

  test("has only the bounded sequential checklist contract", async () => {
    const validation = await new GraphValidator().validateWorkflow(workflow);
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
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
    expect(workflow.nodes.find((node) => node.id === "start")?.connections).toEqual({
      default: "materialize-workflow-guide",
    });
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
      connections: { success: "obtain-tasks" },
      progressNodeId: "checklist",
    });

    expect(obtain.directive).toContain("workflow-guide.md");
    expect(obtain.directive).toContain("caller-supplied schema-valid task array");
    expect(obtain.directive).toContain("otherwise plan the checklist once");
    expect(obtain.directive).not.toContain("Content and order are separate responsibilities");
    expect(obtain.completionCondition).toContain("guide-compliant");
    expect(obtain.expressions).toEqual(["total_tasks = tasks.length", "current_task = 1"]);
    // The checklist is announced before work starts; the finish is announced before the end.
    expect(obtain.connections).toEqual({ success: "notify-checklist-ready" });

    const execute = workflow.nodes.find((node) => node.id === "execute-task");
    expect(execute?.type).toBe("agent-directive");
    if (execute?.type !== "agent-directive") throw new Error("execute-task missing");
    expect(execute.directive).toContain("execution.md");
    expect(execute.directive).not.toContain("workflow-guide.md");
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
    expect(execute.expressions).toEqual(["current_task = current_task + 1"]);
    expect(execute.connections).toEqual({ success: "check-tasks-remaining" });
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
      expect(terminal.completionCondition).toContain("positive independent judgment");
    }
    expect(revise.hint).toContain("Not for a task that is merely hard, blocked, or failing");
    // Older callers can still send a position. The execution scenarios below check who owns it.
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
      "check-tasks-supplied",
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
    expect(materialize.connections).toEqual({ success: "obtain-tasks" });
  });

  test("projects truthful progress for ordinary and empty-tail revision completion", () => {
    const executionVariables = {
      current_task: 2,
      total_tasks: 2,
      current_task_action: suppliedTasks[1].action,
      current_task_expected_result: suppliedTasks[1].expected_result,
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
        summary: suppliedTasks[1].action,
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

  test("plans once, executes tasks in one-based order, and keeps evidence local", async () => {
    const seen: Array<{ current: unknown; action: unknown; expected: unknown }> = [];
    const result = await runScenario(workflow, {
      name: "direct planning and ordered execution",
      mockInputs: {
        "obtain-tasks": intake(suppliedTasks),
        "execute-task": ({ variables }) => {
          seen.push({
            current: variables.current_task,
            action: variables.current_task_action,
            expected: variables.current_task_expected_result,
          });
          return completedTask(`Verified task ${String(variables.current_task)}`);
        },
      },
      expect: {
        status: "completed",
        reaches: ["obtain-tasks", "project-current-task", "execute-task", "end"],
        contextContains: { total_tasks: 2, current_task: 3 },
      },
    });

    expect(seen).toEqual([
      { current: 1, action: suppliedTasks[0].action, expected: suppliedTasks[0].expected_result },
      { current: 2, action: suppliedTasks[1].action, expected: suppliedTasks[1].expected_result },
    ]);
    expect(result.inputSubmissionCounts["obtain-tasks"]).toBe(1);
    expect(result.inputSubmissionCounts["execute-task"]).toBe(2);
    expect(result.finalContext).not.toHaveProperty("evidence");
  });

  test("accepts a supplied typed task array unchanged through ordinary intake", async () => {
    const result = await runScenario(workflow, {
      name: "supplied tasks use ordinary intake",
      mockInputs: {
        "obtain-tasks": intake(suppliedTasks),
        "execute-task": [
          completedTask("First supplied task verified"),
          completedTask("Second supplied task verified"),
        ],
      },
      expect: {
        status: "completed",
        reaches: ["obtain-tasks", "check-tasks-remaining", "execute-task", "end"],
        contextContains: { total_tasks: 2, current_task: 3 },
      },
    });

    expect(result.inputSubmissionCounts["obtain-tasks"]).toBe(1);
    expect(result.finalContext.tasks).toEqual(suppliedTasks);
    expect(result.inputSubmissionCounts["execute-task"]).toBe(2);
  });

  test("does not advance the cursor until evidence satisfies its JSON Schema", async () => {
    const observedCursors: unknown[] = [];
    const result = await runScenario(workflow, {
      name: "evidence validation before advancement",
      mockInputs: {
        "obtain-tasks": intake([suppliedTasks[0]]),
        "execute-task": ({ variables, visitCount }) => {
          observedCursors.push(variables.current_task);
          if (visitCount === 0) return { evidence: "", progress_execution_outcome: "Task checked" };
          if (visitCount === 1)
            return { evidence: "x".repeat(501), progress_execution_outcome: "Task checked" };
          return completedTask("File contents matched the expected value");
        },
      },
      allowValidationErrorsAt: ["execute-task"],
      expect: {
        status: "completed",
        reaches: ["execute-task", "check-tasks-remaining", "end"],
        contextContains: { current_task: 2 },
      },
    });

    expect(observedCursors).toEqual([1, 1, 1]);
    expect(result.inputSubmissionCounts["execute-task"]).toBe(3);
    expect(result.finalContext.current_task).toBe(2);
  });

  test("accepts the exact 500-character evidence boundary", async () => {
    const result = await runScenario(workflow, {
      name: "maximum evidence length",
      mockInputs: {
        "obtain-tasks": intake([suppliedTasks[0]]),
        "execute-task": completedTask("x".repeat(500)),
      },
      expect: { status: "completed", reaches: ["execute-task", "check-tasks-remaining", "end"] },
    });

    expect(result.inputSubmissionCounts["execute-task"]).toBe(1);
  });

  test("rejects extra acknowledgement fields at the producing node", async () => {
    const result = await runScenario(workflow, {
      name: "additional evidence field rejected",
      mockInputs: {
        "obtain-tasks": intake([suppliedTasks[0]]),
        "execute-task": [
          {
            evidence: "verified",
            progress_execution_outcome: "Task verified",
            status: "completed",
          },
          completedTask("verified without a duplicate result model"),
        ],
      },
      allowValidationErrorsAt: ["execute-task"],
      expect: { status: "completed", reaches: ["execute-task", "check-tasks-remaining", "end"] },
    });

    expect(result.inputSubmissionCounts["execute-task"]).toBe(2);
    expect(result.finalContext).not.toHaveProperty("status");
  });

  test.each([4, 3, 1, 2])(
    "legacy resume_from_task %i cannot skip or replay work after task one",
    async (resume_from_task) => {
      const actions: unknown[] = [];
      await runScenario(workflow, {
        name: `legacy position ${resume_from_task} after the first of three tasks`,
        mockInputs: {
          "obtain-tasks": intake(threeTasks),
          "execute-task": ({ variables }) => {
            actions.push(variables.current_task_action);
            return completedTask(`Verified task ${String(variables.current_task)}`);
          },
          "teleport-revise-tasks": {
            tasks: threeTasks,
            resume_from_task,
            progress_checklist_outcome: "All three tasks still apply",
            progress_execution_outcome: "First task verified",
          },
        },
        teleportAfter: reviseAfterFirst,
        expect: {
          status: "completed",
          reaches: ["teleport-revise-tasks", "notify-finished"],
          contextContains: { total_tasks: 3, current_task: 4 },
        },
      });

      expect(actions).toEqual(threeTasks.map((task) => task.action));
    },
  );

  test("resumes at the correction without treating a completed position as current evidence", async () => {
    const change = "The file needs the new configuration before the suite can run";
    const revisedTasks = [
      suppliedTasks[0],
      {
        action: "Update the file to match the revised configuration",
        expected_result: "The service starts with the corrected configuration",
      },
      {
        action: "Re-run the affected suite",
        expected_result: "The suite passes against the corrected configuration",
      },
    ];
    const presented: Array<string | undefined> = [];

    const result = await runScenario(workflow, {
      name: "checklist revision through the teleport",
      mockInputs: {
        "obtain-tasks": intake(suppliedTasks),
        "execute-task": ({ directive, visitCount }) => {
          presented.push(directive);
          return completedTask(
            [
              "The file matches the original configuration",
              "The service starts with the updated file",
              "The suite passed with the updated file and independent review accepted the result",
            ][visitCount],
          );
        },
        "teleport-revise-tasks": {
          tasks: revisedTasks,
          progress_checklist_outcome: change,
          progress_execution_outcome: "Pending",
        },
      },
      teleportAfter: reviseAfterFirst,
      expect: {
        status: "completed",
        reaches: ["teleport-revise-tasks", "notify-finished"],
        contextContains: {
          total_tasks: 3,
          current_task: 4,
          progress_checklist_outcome: change,
        },
      },
    });

    expect(presented).toEqual(
      revisedTasks.map(({ action, expected_result }) =>
        expect.stringContaining(`Action: ${action}\nExpected result: ${expected_result}`),
      ),
    );
    expect(presented[1]).toContain(change);
    expect(presented[1]).toContain("No applicable earlier result supplied");
    expect(presented[1]).not.toContain("The file matches the original configuration");
    expect(presented[2]).toContain("The service starts with the updated file");
    expect(result.finalContext.tasks).toEqual(revisedTasks);
    expect(result.inputSubmissionCounts["teleport-revise-tasks"]).toBe(1);
  });

  test("rejects changing or deleting a completed task, then accepts reordered pending work", async () => {
    const [first, second, third] = threeTasks;
    const corrected = {
      tasks: [first, third, second],
      resume_from_task: 2,
      progress_checklist_outcome: "Check documentation before running tests",
      progress_execution_outcome: "File verified",
    };
    const work: unknown[] = [];
    const result = await runScenario(workflow, {
      name: "protect the completed action and its expected result",
      mockInputs: {
        "obtain-tasks": intake(threeTasks),
        "execute-task": ({ variables }) => {
          work.push({
            action: variables.current_task_action,
            expected_result: variables.current_task_expected_result,
          });
          return completedTask(`Verified task ${String(variables.current_task)}`);
        },
        "teleport-revise-tasks": [
          {
            ...corrected,
            tasks: [{ ...first, expected_result: "Any file exists" }, second, third],
          },
          { ...corrected, tasks: [second, third] },
          corrected,
        ],
      },
      teleportAfter: reviseAfterFirst,
      allowValidationErrorsAt: ["teleport-revise-tasks"],
      expect: { status: "completed" },
    });

    expect(result.inputSubmissionCounts["teleport-revise-tasks"]).toBe(3);
    expect(work).toEqual([first, third, second]);
    expect(result.finalContext.tasks).toEqual(corrected.tasks);
  });

  test("partial revisions are refused and cancelling restores the current task and progress", async () => {
    const tasks = [threeTasks[0]];
    const progress_checklist_outcome = "Only the file remains in scope";
    const progress_execution_outcome = "No further work";
    const seen: unknown[] = [];
    const result = await runScenario(workflow, {
      name: "cancel revision after incomplete replacements",
      mockInputs: {
        "obtain-tasks": intake(threeTasks),
        "execute-task": ({ variables }) => {
          seen.push([
            variables.current_task_action,
            variables.progress_checklist_outcome,
            variables.progress_execution_outcome,
          ]);
          return completedTask(`Verified task ${String(variables.current_task)}`);
        },
        "teleport-revise-tasks": [
          { resume_from_task: 4 },
          { tasks, progress_checklist_outcome },
          { tasks, progress_execution_outcome },
          { progress_checklist_outcome, progress_execution_outcome },
          {},
        ],
      },
      teleportAfter: reviseAfterFirst,
      allowValidationErrorsAt: ["teleport-revise-tasks"],
      expect: { status: "completed" },
    });

    expect(result.inputSubmissionCounts["teleport-revise-tasks"]).toBe(4);
    expect(result.finalContext.tasks).toEqual(threeTasks);
    expect(seen).toEqual([
      [threeTasks[0].action, "3 ordered tasks ready", "Pending"],
      [threeTasks[1].action, "3 ordered tasks ready", "Verified task 1"],
      [threeTasks[2].action, "3 ordered tasks ready", "Verified task 2"],
    ]);
  });

  test("before intake a revision cannot supply the initial list and cancellation returns to the guide", async () => {
    const result = await runScenario(workflow, {
      name: "recover an early jump without bypassing checklist intake",
      mockInputs: {
        "teleport-revise-tasks": [
          {
            tasks: threeTasks,
            resume_from_task: 1,
            progress_checklist_outcome: "Unconfirmed checklist",
            progress_execution_outcome: "Pending",
          },
          {},
        ],
        "obtain-tasks": intake([suppliedTasks[0]]),
        "execute-task": completedTask("File verified"),
      },
      teleportAfter: { afterNode: "obtain-tasks", teleportTo: "teleport-revise-tasks" },
      allowValidationErrorsAt: ["teleport-revise-tasks"],
      expect: { status: "completed", reaches: ["teleport-revise-tasks", "notify-checklist-ready"] },
    });

    const afterJump = result.visitedNodes.slice(
      result.visitedNodes.indexOf("teleport-revise-tasks"),
    );
    expect(afterJump).toContain("materialize-workflow-guide");
    expect(result.inputSubmissionCounts["obtain-tasks"]).toBe(1);
    expect(result.finalContext.tasks).toEqual([suppliedTasks[0]]);
  });

  test("before the first completion the whole checklist can change but cannot become empty", async () => {
    const revision = {
      resume_from_task: 1,
      progress_checklist_outcome: "Only documentation needs checking",
      progress_execution_outcome: "Pending",
    };
    const actions: unknown[] = [];
    const result = await runScenario(workflow, {
      name: "revise with no completed tasks",
      mockInputs: {
        "obtain-tasks": intake(suppliedTasks),
        "teleport-revise-tasks": [
          { ...revision, tasks: [] },
          { ...revision, tasks: [threeTasks[2]] },
        ],
        "execute-task": ({ variables }) => {
          actions.push(variables.current_task_action);
          return completedTask("Documentation matches the file");
        },
      },
      teleportAfter: { afterNode: "execute-task", teleportTo: "teleport-revise-tasks" },
      allowValidationErrorsAt: ["teleport-revise-tasks"],
      expect: { status: "completed", contextContains: { total_tasks: 1, current_task: 2 } },
    });

    expect(result.inputSubmissionCounts["teleport-revise-tasks"]).toBe(2);
    expect(actions).toEqual([threeTasks[2].action]);
  });

  test("completes after revision removes the entire unfinished tail", async () => {
    const executedActions: unknown[] = [];
    const result = await runScenario(workflow, {
      name: "empty-tail checklist revision",
      mockInputs: {
        "obtain-tasks": intake(threeTasks),
        "execute-task": ({ variables }) => {
          executedActions.push(variables.current_task_action);
          return completedTask("First task verified");
        },
        "teleport-revise-tasks": {
          tasks: [suppliedTasks[0]],
          resume_from_task: 2,
          progress_checklist_outcome: "Completed prefix retained with no remaining tasks",
          progress_execution_outcome: "First task verified",
        },
      },
      teleportAfter: reviseAfterFirst,
      expect: {
        status: "completed",
        reaches: ["teleport-revise-tasks", "notify-finished", "end"],
        contextContains: { total_tasks: 1, current_task: 2 },
      },
    });

    expect(executedActions).toEqual([suppliedTasks[0].action]);
    expect(result.finalContext.tasks).toEqual([suppliedTasks[0]]);
    expect(result.inputSubmissionCounts["execute-task"]).toBe(1);
  });

  test("covers every reachable node and every declared exit", () => {
    const coverage = calculateCoverage(workflow, coverageResults, { includeGapAnalysis: true });
    expect(coverage.unvisitedNodes).toEqual([]);
    expect(coverage.uncoveredBranches).toEqual([]);
  });
});
