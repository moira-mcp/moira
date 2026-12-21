import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "@jest/globals";
import { randomUUID } from "node:crypto";
import {
  AuditAction,
  ConflictError,
  ValidationError,
  deleteUserAccount,
  getDatabase,
  getSqliteInstance,
  getWorkflowService,
  user,
} from "@mcp-moira/shared";
import { executionTagsRevision } from "@mcp-moira/shared/execution-tags";
import {
  DatabaseRepository,
  ExecutionMutationCoordinator,
  InMemoryRepository,
  UniversalGraphExecutor,
  type IDataRepository,
  type WorkflowExecution,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";

const owner = `tags-${randomUUID().slice(0, 8)}`;
let workflow: WorkflowGraph;

beforeAll(async () => {
  const now = new Date().toISOString();
  await getDatabase()
    .insert(user)
    .values({
      id: owner,
      email: `${owner}@example.test`,
      handle: owner,
      createdAt: now,
      updatedAt: now,
    });
  const graph: WorkflowGraph = {
    metadata: { name: "Tag runs", version: "1.0.0", description: "Organize runs" },
    nodes: [
      { id: "start", type: "start", connections: { default: "work" } },
      {
        id: "work",
        type: "agent-directive",
        directive: "Work",
        completionCondition: "Done",
        connections: { success: "end" },
      },
      { id: "end", type: "end" },
    ],
  };
  const saved = await getWorkflowService().save({ graph, userId: owner, visibility: "private" });
  workflow = { ...graph, id: saved.id };
});

afterAll(() => {
  deleteUserAccount(getDatabase(), owner);
  getSqliteInstance().prepare("DELETE FROM executionChange WHERE userId = ?").run(owner);
});

async function createRun(repository: IDataRepository) {
  const run = new UniversalGraphExecutor(repository).createWorkflowExecution(
    workflow,
    { topic: "unchanged" },
    owner,
    "Keep this note",
  );
  run.currentNodeId = "work";
  run.waitingForInputNodeId = "work";
  run.visits = [{ seq: 0, nodeId: "work", exitKey: null, changes: {}, enteredAt: run.createdAt }];
  await repository.saveExecution(run);
  return (await repository.getExecution(run.executionId))!;
}

describe.each(["memory", "SQLite"])("execution tags in %s", (storage) => {
  let repository: IDataRepository;
  let original: WorkflowExecution;

  beforeEach(async () => {
    repository = storage === "memory" ? new InMemoryRepository() : new DatabaseRepository();
    if (storage === "memory") await repository.saveWorkflow(workflow, owner);
    original = await createRun(repository);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function replace(
    tags: string[],
    tagsRevision = executionTagsRevision(),
    revision = original.revision,
  ) {
    return repository.updateExecutionTags(
      original.executionId,
      owner,
      revision,
      tagsRevision,
      tags,
    );
  }

  test("reordering the same set preserves its order, revision, timestamp and workflow activity", async () => {
    const changedAt = original.updatedAt + 100;
    const clock = jest.spyOn(Date, "now").mockReturnValue(changedAt);
    const first = await replace(["Beta", " Alpha ", "Beta"]);
    expect(first).toMatchObject({
      changed: true,
      tags: ["Beta", "Alpha"],
      revision: original.revision,
    });
    clock.mockReturnValue(changedAt + 100);
    const same = await replace(["Alpha", "Beta"], first.tagsRevision);
    expect(same).toEqual({ ...first, changed: false });
    const [header] = await repository.getExecutionManagementHeaders([original.executionId]);
    expect(header.tags).toEqual(["Beta", "Alpha"]);
    expect(executionTagsRevision(header.tags, header.tagsChangeId)).toBe(first.tagsRevision);
    header.tags!.push("local edit");
    first.tags.push("local edit");
    expect(await repository.getExecution(original.executionId)).toEqual({
      ...original,
      tags: ["Beta", "Alpha"],
      tagsChangeId: header.tagsChangeId,
      updatedAt: changedAt,
    });
  });

  test("the owner and both revisions are checked even for an unchanged set after A → B → A", async () => {
    jest.spyOn(Date, "now").mockReturnValue(original.updatedAt + 100);
    const a = await replace(["A"]);
    const b = await replace(["B"], a.tagsRevision);
    const restored = await replace(["A"], b.tagsRevision);
    expect(restored.tagsRevision).not.toBe(a.tagsRevision);
    await expect(replace(["A"], a.tagsRevision)).rejects.toBeInstanceOf(ConflictError);
    await expect(
      replace(["A"], restored.tagsRevision, original.revision + 1),
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      repository.updateExecutionTags(
        original.executionId,
        "other",
        original.revision,
        restored.tagsRevision,
        ["A"],
      ),
    ).rejects.toBeInstanceOf(ValidationError);
    expect((await replace([], restored.tagsRevision)).tags).toEqual([]);
    await expect(replace(["late"])).rejects.toBeInstanceOf(ConflictError);
    expect(await repository.getExecution(original.executionId)).toMatchObject({ tags: [] });
  });

  test("clearing the tag filter keeps the other selection criteria and includes untagged runs", async () => {
    const label = randomUUID();
    await repository.updateExecutionNote(original.executionId, label);
    await replace(["Atlas", "review"]);
    const neighbor = await createRun(repository);
    await repository.updateExecutionNote(neighbor.executionId, label);
    await createRun(repository);
    const query = { userId: owner, search: label };
    const filtered = await repository.listExecutionsWithFilters({
      ...query,
      tags: ["review", "Atlas", "review"],
    });
    expect(filtered.executions.map((e) => e.executionId)).toEqual([original.executionId]);
    const cleared = await repository.listExecutionsWithFilters({ ...query, tags: [] });
    expect(cleared.executions.map((e) => e.executionId).sort()).toEqual(
      [original.executionId, neighbor.executionId].sort(),
    );
  });

  test("only one writer can commit against the same snapshot", async () => {
    const writes = await Promise.allSettled([replace(["first"]), replace(["second"])]);
    const successes = writes.filter((result) => result.status === "fulfilled");
    expect(successes).toHaveLength(1);
    expect(writes.filter((result) => result.status === "rejected")).toEqual([
      expect.objectContaining({ reason: expect.any(ConflictError) }),
    ]);
    expect(await repository.getExecution(original.executionId)).toMatchObject({
      tags: successes[0].value.tags,
    });
  });

  test.each(["save", "recovery", "step"])(
    "%s from an older snapshot preserves newer tags and their revision",
    async (writer) => {
      const { executionId, revision } = original;
      const coordinator = new ExecutionMutationCoordinator(repository);
      const presented = coordinator.newPresentedAttempt(original, workflow, "Work");
      await repository.createPresentedExecutionAttempt(presented);
      const edit = await replace(["current"]);
      const moved = {
        ...original,
        globalContext: { ...original.globalContext, variables: { updated: true } },
      };
      if (writer === "save") {
        await repository.saveExecution(moved);
      } else if (writer === "recovery") {
        await repository.recoverExecutionToNode({
          expectedExecution: original,
          execution: moved,
          nextAttempt: coordinator.newPresentedAttempt(
            { ...moved, revision: revision + 1 },
            workflow,
            null,
          ),
        });
      } else {
        const claim = await coordinator.claimStep(presented.attemptId, original, workflow, {});
        if (claim.kind !== "claimed") throw new Error("Expected a fresh step claim");
        await repository.completeExecutionAttempt({
          ...claim,
          attemptId: presented.attemptId,
          expectedExecution: original,
          execution: {
            ...moved,
            status: "completed",
            completedAt: Date.now(),
            currentNodeId: null,
            waitingForInputNodeId: null,
          },
          response: "Done",
        });
      }
      const current = (await repository.getExecution(executionId))!;
      expect(current).toMatchObject({
        revision: revision + 1,
        tags: ["current"],
        status: writer === "step" ? "completed" : "running",
        globalContext: { variables: { updated: true } },
      });
      expect(executionTagsRevision(current.tags, current.tagsChangeId)).toBe(edit.tagsRevision);
      await expect(replace(["late"], edit.tagsRevision, revision)).rejects.toBeInstanceOf(
        ConflictError,
      );
      expect(await replace(["archive"], edit.tagsRevision, current.revision)).toMatchObject({
        changed: true,
      });
      expect(await repository.getExecution(executionId)).toMatchObject({
        tags: ["archive"],
        status: current.status,
        revision: current.revision,
      });
    },
  );

  test("organizing a stopped run keeps its stop reason and completion time", async () => {
    const { executionId, revision } = original;
    await repository.stopExecution(executionId, owner, revision, "No longer needed");
    const stopped = (await repository.getExecution(executionId))!;
    await replace(["archive"], executionTagsRevision(), stopped.revision);
    expect(await repository.getExecution(executionId)).toMatchObject({
      tags: ["archive"],
      status: "completed",
      stopReason: "No longer needed",
      completedAt: stopped.completedAt,
      revision: stopped.revision,
    });
  });

  test("recent runs include stops, break ties by ID across pages and put unknown dates last", async () => {
    const { executionId, revision } = original;
    const completedAt = original.updatedAt + 100;
    const finished = {
      ...original,
      status: "completed" as const,
      currentNodeId: null,
      waitingForInputNodeId: null,
      updatedAt: completedAt,
      completedAt,
    };
    const first = `${executionId}-a`;
    const second = `${executionId}-b`;
    const stopped = `${executionId}-c`;
    const epoch = `${executionId}-d`;
    await repository.saveExecution({
      ...finished,
      completedAt: undefined,
      updatedAt: completedAt + 200,
    });
    await repository.saveExecution({ ...finished, executionId: second });
    await repository.saveExecution({ ...finished, executionId: first });
    await repository.saveExecution({
      ...finished,
      executionId: epoch,
      createdAt: 0,
      completedAt: 0,
      visits: [],
    });
    await repository.saveExecution({ ...original, executionId: stopped });
    jest.spyOn(Date, "now").mockReturnValue(completedAt + 100);
    await repository.stopExecution(stopped, owner, revision, "No longer needed");

    const page = (offset: number) =>
      repository.listExecutionsWithFilters({
        userId: owner,
        search: executionId,
        status: ["completed"],
        includeStopped: true,
        sort: "completedAt",
        sortOrder: "desc",
        limit: 2,
        offset,
      });
    const recent = await page(0);
    expect(recent.executions.map((run) => run.executionId)).toEqual([stopped, first]);
    const older = await page(2);
    expect(older.executions.map((run) => run.executionId)).toEqual([second, epoch]);
    expect(older.executions[1].completedAt).toBe(0);
    const last = await page(4);
    expect(last.executions.map((run) => run.executionId)).toEqual([executionId]);
    expect(last.executions[0].completedAt).toBeUndefined();
  });
});

test("SQLite records one metadata event and a redacted audit only for a change", async () => {
  const repository = new DatabaseRepository();
  const { executionId, revision } = await createRun(repository);
  const changed = await repository.updateExecutionTags(
    executionId,
    owner,
    revision,
    executionTagsRevision(),
    ["private"],
  );
  await repository.updateExecutionTags(executionId, owner, revision, changed.tagsRevision, [
    "private",
  ]);
  expect(
    getSqliteInstance()
      .prepare("SELECT kind FROM executionChange WHERE executionId = ? ORDER BY seq")
      .all(executionId),
  ).toEqual([{ kind: "created" }, { kind: "meta" }]);
  const entries = await repository.listAuditLogs({
    resourceId: executionId,
    action: AuditAction.EXECUTION_UPDATE_CONTEXT,
  });
  expect(entries.map((entry) => JSON.parse(entry.metadata!))).toEqual([
    { action: "update-tags", tagsRevision: changed.tagsRevision },
  ]);
});
