import { executionContainer } from "../../fixtures/execution.js";
import { beforeEach, describe, expect, test } from "@jest/globals";
import {
  diagnoseContinuation,
  InMemoryRepository,
  recoverContinuation,
  type WorkflowExecution,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";

const USER_ID = "recovery-unit-user";

/**
 * The refusal paths, one state per row, against the in-memory repository — including the two a
 * concurrent caller produces, which the tool-level tests cannot reach without racing. Each row
 * asserts the refusal *and* that the run was left alone, because a refusal that changed something
 * is the failure this gate exists to prevent.
 */
function graph(): WorkflowGraph {
  return {
    id: "recovery-unit-workflow",
    metadata: { name: "Recovery", version: "1.0.0", description: "Refusal paths" },
    nodes: [
      { type: "start", id: "start", connections: { default: "task" } },
      {
        type: "agent-directive",
        id: "task",
        directive: "Do the work",
        completionCondition: "Done",
        connections: { success: "review" },
      },
      {
        type: "agent-directive",
        id: "review",
        directive: "Review the work in {{target}}",
        completionCondition: "Reviewed",
        connections: { success: "end" },
      },
      {
        type: "materialize",
        id: "deliver",
        basePath: "./out/{{release_dir}}",
        files: [{ path: "notes.md", from: "notes_source" }],
        connections: { success: "end" },
      },
      {
        type: "lock",
        id: "approve",
        reason: "Approve the {{release_name}} release",
        connections: { unlocked: "end" },
      },
      { type: "end", id: "end" },
    ],
  };
}

let repository: InMemoryRepository;
let execution: WorkflowExecution;
let present: (executionId: string) => Promise<string>;

beforeEach(async () => {
  repository = new InMemoryRepository();
  const definition = graph();
  await repository.saveWorkflow(definition, USER_ID);
  const executor = executionContainer().register("repository", repository).resolve("executor");
  const executionId = await executor.startWorkflow(definition, undefined, USER_ID);
  await executor.executeStep(executionId, undefined, undefined, {
    userId: USER_ID,
    createPresentation: true,
  });
  execution = (await repository.getExecution(executionId))!;
  present = (id) =>
    executor.executeStep(id, undefined, undefined, { userId: USER_ID, createPresentation: true });
});

/** Break the run the way a catalog deploy does: rewrite the node it is paused on. */
async function breakRun(): Promise<void> {
  const changed = graph();
  await repository.saveWorkflow(
    {
      ...changed,
      nodes: changed.nodes.map((node) =>
        node.id === "task" ? { ...node, directive: "Do entirely different work" } : node,
      ),
    },
    USER_ID,
  );
}

async function pauseInChild(retry: boolean, expressions?: string[]) {
  const executor = executionContainer().register("repository", repository).resolve("executor");
  const child = graph();
  child.id = "nested-review";
  const task = child.nodes.find((node) => node.id === "task");
  if (task?.type !== "agent-directive") throw new Error("Missing task");
  task.directive = "Review {{executionId}}{{#if retry}} after {{repair.reason}}{{/if}}";
  task.expressions = expressions;
  await repository.saveWorkflow(child, USER_ID);
  const parent = graph();
  parent.id = "parent-review";
  const nested = {
    type: "subgraph" as const,
    id: "task",
    graphId: child.id,
    inputMapping: { childRetry: "retry" },
    outputMapping: {},
    connections: { success: "end" },
  };
  parent.nodes = parent.nodes.map((node) => (node.id === "task" ? nested : node));
  await repository.saveWorkflow(parent, USER_ID);
  const id = await executor.startWorkflow(
    parent,
    { childRetry: retry, retry: !retry, repair: { reason: "parent only" } },
    USER_ID,
  );
  const first = await present(id);
  const paused = (await repository.getExecution(id))!;
  const attempt = await repository.getCurrentExecutionAttempt(id, USER_ID);
  const changeParent = async () => {
    nested.connections.success = "review";
    await repository.saveWorkflow(parent, USER_ID);
  };
  return { id, first, paused, attempt, changeParent };
}

test("a missing input for a child expression does not authorize moving its parent", async () => {
  const { id, paused, attempt, changeParent } = await pauseInChild(false, [
    "title = plan_units[0].title",
  ]);
  expect(
    await recoverContinuation(repository, paused, "review", { target: "other" }, present),
  ).toMatchObject({ outcome: "refused", refusal: { kind: "run_not_broken" } });

  await changeParent();
  expect(await recoverContinuation(repository, paused, "task", {}, present)).toMatchObject({
    outcome: "refused",
    refusal: { kind: "missing_variables", inSubgraph: true, references: ["plan_units"] },
  });
  expect(await repository.getCurrentExecutionAttempt(id, USER_ID)).toEqual(attempt);
});

test("a parent cannot supply a required value missing inside a paused child", async () => {
  const { id, paused, attempt, first, changeParent } = await pauseInChild(true);
  await changeParent();
  expect(first).toContain("after [[UNDEFINED_VARIABLE]]");
  expect((await diagnoseContinuation(repository, paused, attempt)).causes).toContainEqual({
    kind: "unresolved_references",
    references: ["repair.reason"],
    blocks: false,
  });
  expect(await recoverContinuation(repository, paused, "task", {}, present)).toMatchObject({
    outcome: "refused",
    refusal: { kind: "missing_variables", inSubgraph: true, references: ["repair.reason"] },
  });
  expect(await repository.getCurrentExecutionAttempt(id, USER_ID)).toEqual(attempt);
});

test("a hidden reference leaves the same child ready after parent recovery", async () => {
  const { paused, first, changeParent } = await pauseInChild(false);
  await changeParent();
  const childId = first.match(/Review ([a-f0-9-]+)/i)?.[1];
  expect(childId).toBeDefined();
  const recovered = await recoverContinuation(repository, paused, "task", {}, present);
  expect(recovered).toMatchObject({
    outcome: "recovered",
    result: { presentation: expect.stringContaining(`Review ${childId}`) },
  });
});

describe("refusing to recover a run that does not need it", () => {
  test("a run that can continue is refused and left untouched", async () => {
    const before = await repository.getExecution(execution.executionId);
    const beforeAttempt = await repository.getCurrentExecutionAttempt(
      execution.executionId,
      USER_ID,
    );

    const outcome = await recoverContinuation(repository, execution, "review", {}, present);

    expect(outcome.outcome).toBe("refused");
    expect(outcome.outcome === "refused" ? outcome.refusal.kind : "").toBe("run_not_broken");
    expect(await repository.getExecution(execution.executionId)).toEqual(before);
    expect(await repository.getCurrentExecutionAttempt(execution.executionId, USER_ID)).toEqual(
      beforeAttempt,
    );
  });

  test.each(["_activeSubprocess", "_lockId"])(
    "recovery cannot overwrite %s while filling missing inputs",
    async (key) => {
      await breakRun();
      const result = await recoverContinuation(
        repository,
        execution,
        "task",
        { [key]: null },
        present,
      );
      expect(result).toMatchObject({
        outcome: "refused",
        refusal: { kind: "invalid_variable_values" },
      });
      expect(await repository.getExecution(execution.executionId)).toEqual(execution);
    },
  );

  test("an unknown node is refused, naming the nodes that exist", async () => {
    await breakRun();

    const outcome = await recoverContinuation(repository, execution, "nowhere", {}, present);

    const refusal = outcome.outcome === "refused" ? outcome.refusal : null;
    expect(refusal?.kind).toBe("unknown_node");
    expect(refusal && "availableNodeIds" in refusal ? refusal.availableNodeIds : []).toEqual([
      "approve",
      "deliver",
      "end",
      "review",
      "start",
      "task",
    ]);
  });

  test("a target that would still be unresolved is refused, naming what is missing", async () => {
    await breakRun();

    const outcome = await recoverContinuation(repository, execution, "review", {}, present);

    const refusal = outcome.outcome === "refused" ? outcome.refusal : null;
    expect(refusal?.kind).toBe("missing_variables");
    expect(refusal && "references" in refusal ? refusal.references : []).toEqual(["target"]);
  });

  test("recovery requires only the selected fragment branch before replacing the attempt", async () => {
    const changed = graph();
    await repository.saveWorkflow(
      {
        ...changed,
        nodes: changed.nodes.map((node) =>
          node.id === "task" ? { ...node, directive: "Review {{review_prompt}}" } : node,
        ),
      },
      USER_ID,
    );
    const values = {
      review_prompt: "{{#if retry}}{{repair.reason}}{{else}}{{comment}}{{/if}}",
      comment: "Explain [[UNDEFINED_VARIABLE]]",
    };
    const before = await repository.getCurrentExecutionAttempt(execution.executionId, USER_ID);
    const recover = (retry: boolean) =>
      recoverContinuation(repository, execution, "task", { ...values, retry }, present);

    expect(await recover(true)).toEqual({
      outcome: "refused",
      refusal: { kind: "missing_variables", nodeId: "task", references: ["repair.reason"] },
    });
    expect(await repository.getExecution(execution.executionId)).toEqual(execution);
    expect(await repository.getCurrentExecutionAttempt(execution.executionId, USER_ID)).toEqual(
      before,
    );

    expect(await recover(false)).toMatchObject({
      outcome: "recovered",
      result: { presentation: expect.stringContaining("Review Explain [[UNDEFINED_VARIABLE]]") },
    });
  });

  test.each([
    ["materialize", "deliver", ["release_dir"]],
    ["lock", "approve", ["release_name"]],
  ])(
    "a %s target is refused for the references it presents through, not only for a directive",
    async (_type, nodeId, expected) => {
      // These two types present through fields an agent-directive does not have — a base path and
      // file paths, and a lock reason. Reading only directive and completionCondition would accept
      // the target and then present it carrying a placeholder.
      await breakRun();

      const outcome = await recoverContinuation(repository, execution, nodeId, {}, present);

      const refusal = outcome.outcome === "refused" ? outcome.refusal : null;
      expect(refusal?.kind).toBe("missing_variables");
      expect(refusal && "references" in refusal ? refusal.references : []).toEqual(expected);
    },
  );

  test("a recovery is refused while another caller is executing the attempt", async () => {
    // Claim the attempt the way an agent's step does, then break the run: the claim holds, so
    // recovery meets a live owner rather than a stale presentation.
    const attempt = (await repository.getCurrentExecutionAttempt(execution.executionId, USER_ID))!;
    const claimed = await repository.claimExecutionAttempt({
      attemptId: attempt.attemptId,
      userId: USER_ID,
      executionId: execution.executionId,
      executionRevision: execution.revision,
      nodeId: execution.currentNodeId!,
      workflowId: execution.workflowId,
      continuationDigest: attempt.continuationDigest!,
      inputFingerprint: "fingerprint",
      ownerId: "another-caller",
      now: Date.now(),
      leaseMs: 30_000,
    });
    expect(claimed.kind).toBe("claimed");
    await breakRun();
    const before = await repository.getExecution(execution.executionId);

    const outcome = await recoverContinuation(
      repository,
      execution,
      "review",
      { target: "staging" },
      present,
    );

    expect(outcome.outcome === "refused" ? outcome.refusal.kind : "").toBe("attempt_in_progress");
    expect(await repository.getExecution(execution.executionId)).toEqual(before);
  });

  test("a recovery is refused when the execution moved under the caller", async () => {
    await breakRun();
    const stale: WorkflowExecution = { ...execution, revision: execution.revision - 1 };
    const before = await repository.getExecution(execution.executionId);

    const outcome = await recoverContinuation(
      repository,
      stale,
      "review",
      { target: "staging" },
      present,
    );

    expect(outcome.outcome === "refused" ? outcome.refusal.kind : "").toBe("execution_changed");
    expect(await repository.getExecution(execution.executionId)).toEqual(before);
  });

  test("a node the run could never wait on is refused rather than run forward", async () => {
    await breakRun();
    const before = await repository.getExecution(execution.executionId);

    const outcome = await recoverContinuation(repository, execution, "end", {}, present);

    const refusal = outcome.outcome === "refused" ? outcome.refusal : null;
    expect(refusal?.kind).toBe("node_not_resumable");
    expect(refusal && "resumableNodeIds" in refusal ? refusal.resumableNodeIds : []).toEqual([
      "approve",
      "deliver",
      "review",
      "task",
    ]);
    // The run must be exactly as it was — not completed, not advanced past anything in between.
    expect(await repository.getExecution(execution.executionId)).toEqual(before);
  });

  test("the guarded write leaves the run holding an attempt at the target", async () => {
    await breakRun();

    await recoverContinuation(repository, execution, "review", { target: "staging" }, present);

    // Whatever happens to the rendering afterwards, the run waits on the node it was moved to and
    // holds a presented attempt: current_step can present it and step() has an id to use.
    const moved = (await repository.getExecution(execution.executionId))!;
    expect(moved.waitingForInputNodeId).toBe("review");
    expect(moved.currentNodeId).toBe("review");
    const attempt = await repository.getCurrentExecutionAttempt(execution.executionId, USER_ID);
    expect(attempt?.state).toBe("presented");
    expect(attempt?.nodeId).toBe("review");
    // Bound to the revision the move produced, so it is usable as it stands rather than needing a
    // rebind before the run can continue.
    expect(attempt?.executionRevision).toBe(moved.revision);
  });

  test("a run whose definition is gone is refused with no node to resume from", async () => {
    await repository.deleteWorkflow(execution.workflowId, USER_ID);
    const before = await repository.getExecution(execution.executionId);

    const outcome = await recoverContinuation(repository, execution, "task", {}, present);

    expect(outcome.outcome === "refused" ? outcome.refusal.kind : "").toBe("workflow_unavailable");
    expect(await repository.getExecution(execution.executionId)).toEqual(before);
  });

  test("a run is recovered at the node it is already paused on", async () => {
    await breakRun();

    const outcome = await recoverContinuation(repository, execution, "task", {}, present);

    expect(outcome.outcome).toBe("recovered");
    const moved = (await repository.getExecution(execution.executionId))!;
    expect(moved.currentNodeId).toBe("task");
    expect(moved.revision).toBeGreaterThan(execution.revision);
    expect(outcome.outcome === "recovered" ? outcome.result.presentation : "").toContain(
      "Do entirely different work",
    );
  });

  test("a broken run is moved to the named node with the values it needs", async () => {
    await breakRun();

    const outcome = await recoverContinuation(
      repository,
      execution,
      "review",
      { target: "staging" },
      present,
    );

    expect(outcome.outcome).toBe("recovered");
    const moved = (await repository.getExecution(execution.executionId))!;
    expect(moved.currentNodeId).toBe("review");
    expect(moved.globalContext.variables.target).toBe("staging");
    expect(moved.revision).toBeGreaterThan(execution.revision);
  });
});
