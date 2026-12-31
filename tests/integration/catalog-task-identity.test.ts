import { afterEach, beforeAll, describe, expect, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { getDatabase, getMcpTextService, getWorkflowService, user } from "@mcp-moira/shared";
import {
  DatabaseRepository,
  GraphTemplateProcessor,
  MaterializeHandler,
  UserCommunicationService,
  UserNotificationHandler,
  diagnoseContinuation,
  recoverContinuation,
  isMaterializeNode,
  renderMaterializeBasePath,
  type ReminderMutationResult,
  type WorkflowExecution,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { MCPEngine } from "../../packages/mcp-server/src/core/mcp-engine.js";
import { requestContext } from "../../packages/mcp-server/src/core/request-context.js";
import { getSessionInfo } from "../../packages/mcp-server/src/tools/get-session-info.js";
import { manageWorkflow } from "../../packages/mcp-server/src/tools/manage-workflow.js";
import { invokeToolDefinition } from "../../packages/mcp-server/src/tools/tool-bindings.js";
import { getToolDefinition } from "../../packages/mcp-server/src/tools/tool-definitions.js";
import { catalogGraph } from "../helpers/catalog-graphs.js";

const USER_ID = "catalog-task-identity-user";
const callerWorkspaces: string[] = [];
const SLUG = "workflow-management-flow";
const INTAKE = {
  action_type: "create",
  operating_mode: "autonomous",
  workspace_path: "./moira-ws/task-identity-test",
  progress_source_outcome: "Create a release checklist workflow",
};

function currentGraph(slug = SLUG): WorkflowGraph {
  return catalogGraph(slug, { baseDir: process.env.TASK_IDENTITY_CATALOG_DIR });
}

function earlierGraph(slug = SLUG, version?: string): WorkflowGraph {
  // Keep versioned snapshots byte-for-byte, outside the JSON formatter's file selection.
  const file = version ? `${slug}-${version}.json.fixture` : `${slug}.json`;
  return JSON.parse(
    readFileSync(`tests/fixtures/task-identity-earlier/${file}`, "utf8"),
  ) as WorkflowGraph;
}

function attemptId(presentation: string): string {
  const match = presentation.match(/Step attempt ID:\s*([a-f0-9-]+)/i);
  if (!match) throw new Error("The ordinary step was not presented");
  return match[1];
}

function record(root: string, relativePath: string, content: string) {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
  expect(readFileSync(path, "utf8")).toBe(content);
  return path;
}

function retained(files: Map<string, string>) {
  for (const [path, content] of files) expect(readFileSync(path, "utf8")).toBe(content);
}

function snapshot(paths: string[]) {
  return new Map(paths.map((path) => [path, readFileSync(path, "utf8")]));
}

// A new cursor value must follow the accepted work or verdict, including across recovery.
function stepProgress(execution: WorkflowExecution, owner: "execute-step" | "review-step") {
  const visits = execution.visits ?? [];
  const first = visits.findIndex(({ nodeId }) => nodeId === owner);
  expect(first).toBeGreaterThanOrEqual(0);
  return visits
    .slice(first)
    .flatMap(({ nodeId, exitKey, changes }) => [
      ...(nodeId === owner && exitKey !== null && exitKey !== "teleport" ? [owner] : []),
      ...("current_step" in changes ? [changes.current_step] : []),
    ]);
}

function session(params: Parameters<typeof getSessionInfo>[0]) {
  return requestContext.run({ userId: USER_ID }, () => getSessionInfo(params));
}

async function inspect(executionId: string) {
  const result = await session({ action: "execution_context", executionId });
  expect(result.success).toBe(true);
  return result.data as {
    revision: number;
    note: string;
    context: unknown;
    metadataRevisions: { context: string; parent: string; reminders: string; taskIdentity: string };
    taskIdentity: { title: string; changedAt: number; changeId: string } | null;
  };
}

async function rename(executionId: string, taskTitle: string) {
  const before = await inspect(executionId);
  const result = await session({
    action: "update-task-title",
    executionId,
    taskTitle,
    expectedRevision: before.revision,
    expectedTaskIdentityRevision: before.metadataRevisions.taskIdentity,
  });
  expect(result.success).toBe(true);
  const after = await inspect(executionId);
  expect(after.taskIdentity?.title).toBe(taskTitle);
  expect(after.taskIdentity?.changeId).not.toBe(before.taskIdentity?.changeId);
  expect(after.metadataRevisions.taskIdentity).not.toBe(before.metadataRevisions.taskIdentity);
  expect(after.revision).toBe(before.revision);
  expect(after.context).toEqual(before.context);
  expect(after.note).toBe(before.note);
  for (const key of ["context", "parent", "reminders"] as const) {
    expect(after.metadataRevisions[key]).toBe(before.metadataRevisions[key]);
  }
  const progress = await session({ action: "progress", executionId });
  expect(progress.success).toBe(true);
  expect(progress.data).toMatchObject({
    taskTitle,
    taskIdentity: after.taskIdentity,
    taskIdentityRevision: after.metadataRevisions.taskIdentity,
    executionRevision: before.revision,
  });
  return after;
}

async function start(graph: WorkflowGraph, notifications?: string[]) {
  const repository = new DatabaseRepository();
  const saved = await getWorkflowService().save({
    graph: { ...graph, id: randomUUID() },
    userId: USER_ID,
    visibility: "private",
  });
  const stored = (await repository.getWorkflowGraph(saved.id, USER_ID))!;
  const engine = MCPEngine.getInstance(repository);
  const internal = engine.executor as unknown as {
    graphEngine: { nodeHandlers: Map<string, MaterializeHandler | UserNotificationHandler> };
  };
  internal.graphEngine.nodeHandlers.set(
    "materialize",
    new MaterializeHandler(undefined, () => "https://moira.example"),
  );
  if (notifications) {
    const channel = new UserCommunicationService([
      {
        id: "catalog-test",
        provider: "catalog-test",
        capabilities: { text: true, image: false, document: false, trusted: false },
        metadata: { title: "Catalog test", origin: "builtin", settingKeys: [] },
        isConfigured: async () => true,
        deliver: async ({ text }) => {
          notifications.push(text);
        },
      },
    ]);
    internal.graphEngine.nodeHandlers.set(
      "user-notification",
      new UserNotificationHandler(channel),
    );
  }
  const executionId = await engine.executor.startWorkflow(
    stored,
    undefined,
    USER_ID,
    "An arbitrary deployment observation, unrelated to the task title",
  );
  const present = (id: string) =>
    engine.executor.executeStep(id, undefined, undefined, {
      userId: USER_ID,
      createPresentation: true,
    });
  const presentation = await present(executionId);
  mkdirSync(join(process.cwd(), "agent_temp_files_local"), { recursive: true });
  const callerRoot = mkdtempSync(
    join(process.cwd(), "agent_temp_files_local/task-identity-caller-"),
  );
  callerWorkspaces.push(callerRoot);
  async function deliverToContext() {
    // The documented fallback uses the real grant and delivery service without an HTTP listener.
    const result = await session({ action: "materialize", executionId });
    expect(result.success).toBe(true);
    const { files } = result.data as { files: Array<{ path: string; content: string }> };
    return files;
  }
  async function deliverFiles() {
    const execution = (await repository.getExecution(executionId))!;
    const graph = (await repository.getWorkflowGraph(execution.workflowId, USER_ID))!;
    const node = graph.nodes.find((candidate) => candidate.id === execution.currentNodeId);
    if (!node || !isMaterializeNode(node))
      throw new Error("Delivery must use a current materialize node");
    const basePath = await renderMaterializeBasePath(
      node,
      graph.variableRegistry,
      execution.globalContext,
    );
    const files = await deliverToContext();
    const written = new Map<string, string>();
    for (const file of files) {
      const path = join(callerRoot, basePath, file.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, file.content, "utf8");
      expect(readFileSync(path, "utf8")).toBe(file.content);
      written.set(file.path, path);
    }
    return written;
  }
  async function guideSource(variableName: string, current: WorkflowGraph) {
    const source = await requestContext.run({ userId: USER_ID }, () =>
      manageWorkflow({ action: "get-variable", workflowId: saved.id, variableName }),
    );
    expect(source.success).toBe(true);
    const { value } = source.data as { value: string };
    expect(value).toBe(current.variableRegistry![variableName].default);
    return value;
  }
  // Once the run has moved past materialize, fetch the current static source without
  // replaying the bootstrap. Preserve the actual earlier file beside its replacement.
  async function refreshGuide(
    path: string,
    variableName: string,
    current: WorkflowGraph,
    files?: Map<string, string>,
  ) {
    const previous = readFileSync(path, "utf8");
    expect(previous).toBe(stored.variableRegistry![variableName].default);
    const value = await guideSource(variableName, current);
    const archive = record(dirname(path), join(stored.metadata.version, basename(path)), previous);
    record(dirname(path), basename(path), value);
    files?.set(archive, previous);
    files?.set(path, value);
    return { value, previous, archive };
  }

  async function installAddedGuides(
    directory: string,
    current: WorkflowGraph,
    files?: Map<string, string>,
  ) {
    const guides = current.nodes.find(isMaterializeNode);
    if (!guides) throw new Error("Missing guidance delivery");
    for (const { from, path } of guides.files) {
      if (!from || stored.variableRegistry?.[from]) continue;
      expect(existsSync(join(directory, path))).toBe(false);
      const value = await guideSource(from, current);
      const installed = record(directory, path, value);
      files?.set(installed, value);
    }
  }

  async function acknowledgeGuidance(before: WorkflowExecution) {
    const source = await requestContext.run({ userId: USER_ID }, () =>
      manageWorkflow({ action: "get", workflowId: saved.id, includeValidation: false }),
    );
    expect(source.success).toBe(true);
    const { metadata, nodes } = source.data as WorkflowGraph;
    expect(nodes).toContainEqual(expect.objectContaining({ id: before.currentNodeId }));
    const guidanceVersion = metadata.version;
    const result = await session({ action: "acknowledge-guidance", executionId, guidanceVersion });
    expect(result.data).toEqual({ executionId, guidanceVersion, changed: true });
    const confirmed = (await repository.getExecution(executionId))!;
    expect(confirmed).toEqual({
      ...before,
      globalContext: { ...before.globalContext, _guidanceVersion: guidanceVersion },
    });
    return confirmed;
  }

  const step = (input?: Record<string, unknown>, teleportTo?: string) =>
    engine.executor.executeStep(executionId, input, teleportTo, {
      userId: USER_ID,
      attemptId: attemptIdOfCurrent(),
    });
  let currentPresentation = presentation;
  function attemptIdOfCurrent() {
    return attemptId(currentPresentation);
  }
  async function advance(input?: Record<string, unknown>, teleportTo?: string) {
    currentPresentation = await step(input, teleportTo);
    return currentPresentation;
  }
  return {
    repository,
    engine,
    stored,
    executionId,
    presentation,
    present,
    advance,
    guideSource,
    refreshGuide,
    installAddedGuides,
    acknowledgeGuidance,
    deliverToContext,
    deliverFiles,
    callerRoot,
  };
}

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

describe("quick-task delivered naming guidance and complete earlier-definition compatibility", () => {
  function paths(executionId: string) {
    const root = `./moira-ws/quick-task-${executionId}`;
    return {
      task_file: `${root}/task.md`,
      execution_file: `${root}/execution.md`,
      plan: (iteration: number) => `${root}/plans/${iteration}/plan.md`,
      review: (iteration: number) => `${root}/plans/${iteration}/review.md`,
    };
  }

  function intake(executionId: string) {
    const files = paths(executionId);
    return {
      task_file: files.task_file,
      execution_file: files.execution_file,
      operating_mode: "autonomous",
      progress_scope_outcome: "Prepare an accurate release announcement",
    };
  }

  async function quickGuides(run: Awaited<ReturnType<typeof start>>, current: WorkflowGraph) {
    // These earlier definitions created the workspace themselves and had no materialize node.
    const directory = join(run.callerRoot, dirname(paths(run.executionId).task_file));
    expect(readFileSync(join(directory, "process-id.txt"), "utf8").trim()).toBe(run.executionId);
    const guides = current.nodes.find(isMaterializeNode);
    if (!guides) throw new Error("Missing Quick Task guidance");
    for (const { from, path } of guides.files) {
      if (!from || !path.startsWith("guides/")) continue;
      record(directory, path, await run.guideSource(from, current));
    }
    expect(readFileSync(join(directory, "guides/intake.md"), "utf8")).toContain(
      "update-task-title",
    );
  }

  function changedQuickStep(changed: string[], added: string[] = []) {
    return {
      continuable: false,
      causes: [{ kind: "continuation_changed", blocks: true, changed, added }],
    };
  }

  test("delivers guides before intake and renames the revised task without repeating completed units", async () => {
    const globalReminder = await getMcpTextService().getSystemReminder();
    expect(globalReminder.length).toBeGreaterThan(0);
    const run = await start(currentGraph("quick-task"));
    const files = paths(run.executionId);
    const delivered = await run.deliverFiles();
    expect(readFileSync(delivered.get("process-id.txt")!, "utf8")).toBe(run.executionId);
    const naming = readFileSync(delivered.get("guides/intake.md")!, "utf8");
    expect(naming).toContain("update-task-title");
    expect(naming).toContain("metadataRevisions.taskIdentity");
    const first = await run.advance();
    expect((await run.repository.getExecution(run.executionId))?.currentNodeId).toBe("get-task");
    expect(first).toContain("guides/intake.md");
    expect(first).toContain(globalReminder);
    expect(existsSync(join(run.callerRoot, files.task_file))).toBe(false);
    const taskPath = record(
      run.callerRoot,
      files.task_file,
      "Prepare a release v1.0 announcement describing CSV export autonomously. No publication. Scope extensions require explicit later authorization.\n",
    );
    const journal = "Task: task.md\n";
    const evidencePath = record(run.callerRoot, files.execution_file, journal);
    const intakeFiles = snapshot([taskPath, evidencePath]);
    const intakeAttempt = await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID);
    const initial = await rename(run.executionId, "Prepare a release announcement");
    retained(intakeFiles);
    expect(
      (await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID))?.attemptId,
    ).toBe(intakeAttempt?.attemptId);
    await run.advance(intake(run.executionId));
    const units = [{ title: "Draft the announcement" }, { title: "Verify release facts" }];
    const planPath = record(
      run.callerRoot,
      files.plan(1),
      "1. Draft a v1.0 CSV export release announcement; read the result for the version and feature.\n2. Verify release facts against the captured task; record the verification.\n",
    );
    await run.advance({
      current_plan_file: files.plan(1),
      plan_steps: units,
      progress_plan_outcome: "Draft and verify the release announcement",
    });
    const reviewPath = record(
      run.callerRoot,
      files.review(1),
      "Independent review: both units cover the captured release task, preserve the no-publication boundary and specify direct verification. No blocking findings.\n",
    );
    await run.advance({
      review_file: files.review(1),
      issues_count: 0,
      progress_plan_outcome: "Two release announcement units independently reviewed clean",
    });
    const resultPath = record(
      run.callerRoot,
      dirname(files.task_file) + "/announcement.md",
      "Release v1.0: users can export their data as CSV.\n",
    );
    expect(readFileSync(resultPath, "utf8")).toContain("v1.0");
    expect(readFileSync(resultPath, "utf8")).toContain("CSV");
    const completedEvidence =
      "0: announcement.md describes CSV export in release v1.0. Direct reading confirms its version and feature.\n";
    expect(completedEvidence.length).toBeLessThanOrEqual(500);
    record(run.callerRoot, files.execution_file, journal + completedEvidence);
    await run.advance({
      progress_execution_outcome: "Release announcement drafted and directly verified",
    });
    const completedFiles = new Map(
      [taskPath, evidencePath, planPath, reviewPath, resultPath].map((path) => [
        path,
        readFileSync(path, "utf8"),
      ]),
    );
    const paused = (await run.repository.getExecution(run.executionId))!;
    expect(paused.currentNodeId).toBe("execute-step");
    expect(paused.globalContext.variables.current_step).toBe(1);
    const replan = await run.advance(undefined, "teleport-replan");
    expect(replan).toContain(globalReminder);
    record(
      run.callerRoot,
      dirname(files.plan(1)) + "/replan.md",
      "After the draft, the owner asked to add migration instructions. Keep position zero and verify the release facts next. No publication.\n",
    );
    const revision = await run.advance({
      progress_plan_outcome: "The draft remains valid. The plan lacks migration instructions.",
    });
    expect(revision).toContain("guides/intake.md");
    expect(await run.repository.getExecution(run.executionId)).toMatchObject({
      currentNodeId: "revise-plan",
      taskIdentity: initial.taskIdentity,
    });
    const replanAttempt = await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID);
    const named = await rename(run.executionId, "Prepare release notes and migration instructions");
    retained(completedFiles);
    expect(
      (await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID))?.attemptId,
    ).toBe(replanAttempt?.attemptId);
    record(
      run.callerRoot,
      files.plan(2).replace("/plan.md", "/change.md"),
      "Explicit revised request: add migration instructions alongside the release announcement. The completed first draft and original no-publication authority remain valid.\n",
    );
    record(
      run.callerRoot,
      files.plan(2),
      "1. Retain the completed v1.0 CSV export release draft.\n2. Verify release facts by direct comparison.\n3. Add the explicitly requested migration instructions and verify their steps.\n",
    );
    const scope = "Autonomously draft the announcement and migration guide. No publication.";
    await run.advance({
      current_plan_file: files.plan(2),
      plan_steps: [...units, { title: "Add migration instructions" }],
      progress_scope_outcome: scope,
      progress_plan_outcome: "Three-unit revised plan preserves the completed release draft",
    });
    record(
      run.callerRoot,
      files.review(2),
      "Independent review: the authorized migration extension is covered, completed position zero and its evidence remain valid, and publication remains excluded. No blocking findings.\n",
    );
    await run.advance({
      review_file: files.review(2),
      issues_count: 0,
      progress_plan_outcome: "Revised release and migration announcement plan reviewed clean",
    });
    const continued = (await run.repository.getExecution(run.executionId))!;
    expect(continued.executionId).toBe(paused.executionId);
    expect(continued.currentNodeId).toBe("execute-step");
    expect(continued.globalContext.variables.current_step).toBe(1);
    expect(continued.globalContext.variables.progress_scope_outcome).toBe(scope);
    expect((continued.globalContext.variables.plan_steps as unknown[])[0]).toEqual(units[0]);
    expect(continued.globalContext.variables["get-task"]).toMatchObject({
      task_file: files.task_file,
      execution_file: files.execution_file,
    });
    expect(continued.taskIdentity).toEqual(named.taskIdentity);
    expect(stepProgress(continued, "execute-step")).toEqual(["execute-step", 1]);
    retained(completedFiles);
    expect(readFileSync(evidencePath, "utf8")).toBe(journal + completedEvidence);
  });

  async function atAnnouncementPlan() {
    const run = await start(earlierGraph("quick-task", "4.13.1"), []);
    const { executionId, callerRoot } = run;
    const files = paths(executionId);
    const root = dirname(files.task_file);
    const processPath = record(callerRoot, root + "/process-id.txt", executionId + "\n");
    const taskPath = record(
      callerRoot,
      files.task_file,
      "Draft one sentence announcing CSV export in release v1.0. Do not publish it. Ask me to approve the plan and the result.\n",
    );
    const journal = record(callerRoot, files.execution_file, "");
    await rename(executionId, "Prepare a release announcement");
    await run.advance({
      ...intake(executionId),
      operating_mode: "interactive",
      progress_scope_outcome: "Draft a release announcement for approval without publishing it",
    });
    const plan = record(
      callerRoot,
      files.plan(1),
      "1. Draft one sentence and check its version and feature against the request. Keep it local.\n",
    );
    const proposal = {
      current_plan_file: files.plan(1),
      plan_steps: [{ title: "Draft the announcement" }],
      progress_plan_outcome: "One unit to draft and check the announcement",
    };
    return { ...run, files, root, processPath, taskPath, journal, plan, proposal };
  }

  test("a 4.13.1 planning attempt needs updated guides and separate recovery to review the existing plan", async () => {
    const run = await atAnnouncementPlan();
    const { executionId, repository, proposal } = run;
    const sources = snapshot([run.processPath, run.taskPath, run.journal, run.plan]);
    const paused = (await repository.getExecution(executionId))!;
    expect(paused.currentNodeId).toBe("create-plan");
    const current = currentGraph("quick-task");
    await repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId });
    expect(diagnosis.data).toMatchObject(
      changedQuickStep(["node.completionCondition", "node.directive"]),
    );
    const refused = await session({ action: "recover", executionId, nodeId: "create-plan" });
    expect(refused.success).toBe(false);
    expect(refused.error).toContain("GUIDANCE_UPDATE_REQUIRED");
    await quickGuides(run, current);
    const confirmed = await run.acknowledgeGuidance(paused);
    await expect(run.advance(proposal)).rejects.toThrow("ATTEMPT_STALE");
    expect(await repository.getExecution(executionId)).toEqual(confirmed);
    const recovery = await session({ action: "recover", executionId, nodeId: "create-plan" });
    expect(recovery.data).toMatchObject({ executionId, nodeId: "create-plan" });
    const { presentation } = recovery.data as { presentation: string };
    expect(presentation).toContain(run.files.task_file);
    expect(presentation).toContain("guides/plans.md");
    expect(presentation).not.toContain(GraphTemplateProcessor.UNDEFINED_PLACEHOLDER);
    const restored = (await repository.getExecution(executionId))!;
    expect(restored.globalContext).toEqual(confirmed.globalContext);
    retained(sources);

    // The first plan was already written before interruption. Submit that same record once.
    const review = await run.engine.executor.executeStep(executionId, proposal, undefined, {
      userId: USER_ID,
      attemptId: attemptId(presentation),
    });
    expect(review).toContain(proposal.current_plan_file);
    expect(review).toContain(run.files.execution_file);
    expect(review).toContain("guides/review.md");
    expect(review).not.toContain(GraphTemplateProcessor.UNDEFINED_PLACEHOLDER);
    const continued = (await repository.getExecution(executionId))!;
    expect(continued).toMatchObject({
      executionId,
      workflowVersion: "4.13.1",
      currentNodeId: "plan-review",
      globalContext: { variables: { ...proposal, operating_mode: "interactive" } },
    });
    const next = await session({ action: "diagnose", executionId });
    expect(next.data).toMatchObject({
      continuable: true,
      currentNodeId: "plan-review",
      causes: [],
    });
    const reviewFile = run.files.review(1);
    record(run.callerRoot, reviewFile, "Plan 1 covers the release facts and scope. No findings.\n");
    const approval = await run.engine.executor.executeStep(
      executionId,
      {
        review_file: reviewFile,
        issues_count: 0,
        progress_plan_outcome: "The original single-unit plan passed review",
      },
      undefined,
      { userId: USER_ID, attemptId: attemptId(review) },
    );
    expect(approval).toContain(proposal.current_plan_file);
    expect(approval).toContain(reviewFile);
    expect(await repository.getExecution(executionId)).toMatchObject({
      executionId,
      currentNodeId: "present-plan",
      taskIdentity: paused.taskIdentity,
      globalContext: { variables: { current_step: 0, total_steps: 1 } },
    });
    retained(sources);
  });

  test("a 4.13.1 rereview after rework rejects the stale attempt and recovers the exact result decision", async () => {
    const run = await atAnnouncementPlan();
    const { executionId, repository, callerRoot, files, root } = run;
    await run.advance(run.proposal);
    const planReview = record(
      callerRoot,
      files.review(1),
      "Plan 1 covers the requested facts, length and publication restriction. No findings.\n",
    );
    await run.advance({
      review_file: files.review(1),
      issues_count: 0,
      progress_plan_outcome: "The single announcement unit passed review",
    });
    const approval = root + "/plans/1/decision.md";
    const planDecision = record(callerRoot, approval, "I approve plan 1.\n");
    await run.advance({
      approval: "yes",
      decision_file: approval,
      progress_plan_outcome: "The user approved the single announcement unit",
    });
    const draft = record(
      callerRoot,
      root + "/announcement-1.md",
      "CSV export is supported in release v1.0.\n",
    );
    record(callerRoot, files.execution_file, "0: The local draft names v1.0 and CSV export.\n");
    await run.advance({ progress_execution_outcome: "The one-sentence draft matches the task" });
    const reviews = root + "/result-reviews";
    const review = reviews + "/001/review.md";
    const firstReview = record(
      callerRoot,
      review,
      "announcement-1.md covers v1.0 and CSV export in one sentence. No findings.\n",
    );
    await run.advance({
      review_file: review,
      issues_count: 0,
      result_summary: "The draft announces CSV export in v1.0",
      progress_review_outcome: "The first draft passed review",
    });
    const decision = reviews + "/001/decision.md";
    const feedback = record(
      callerRoot,
      decision,
      "Please reword announcement-1.md in the active voice. Keep the version and feature.\n",
    );
    const rework = await run.advance({
      decision: "rework",
      decision_file: decision,
      progress_result_outcome: "The user requested a wording correction",
    });
    expect(rework).toContain(decision);
    const result = root + "/announcement-2.md";
    const corrected = record(callerRoot, result, "Release v1.0 supports CSV export.\n");
    const change = record(
      callerRoot,
      reviews + "/001/change.md",
      `Following ${decision}, ${result} uses the active verb “supports” and retains v1.0 and CSV export.\n`,
    );
    const original = await run.advance({
      progress_result_outcome: "The revised draft preserves the release facts",
    });
    const sources = snapshot([
      run.processPath,
      run.taskPath,
      run.journal,
      run.plan,
      planReview,
      planDecision,
      draft,
      firstReview,
      feedback,
      corrected,
      change,
    ]);
    const paused = (await repository.getExecution(executionId))!;
    expect(paused.currentNodeId).toBe("final-review");
    expect(original).not.toContain(decision);
    const current = currentGraph("quick-task");
    await repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId });
    expect(diagnosis.data).toMatchObject(
      changedQuickStep(
        [
          "node.completionCondition",
          "node.directive",
          "node.inputSchema",
          "registry.result_summary",
        ],
        ["node.expressions", "registry.result_ref"],
      ),
    );
    const answer = {
      review_file: reviews + "/002/review.md",
      issues_count: 0,
      result_summary: "The revised draft announces CSV export in v1.0",
      progress_review_outcome: "The revised draft passed review",
    };
    await quickGuides(run, current);
    const confirmed = await run.acknowledgeGuidance(paused);
    await expect(run.advance(answer)).rejects.toThrow("ATTEMPT_STALE");
    expect(await repository.getExecution(executionId)).toEqual(confirmed);
    const recovery = await session({ action: "recover", executionId, nodeId: "final-review" });
    expect(recovery.data).toMatchObject({ executionId, nodeId: "final-review" });
    const { presentation } = recovery.data as { presentation: string };
    expect(attemptId(presentation)).not.toBe(attemptId(original));
    expect(presentation).toContain("result-reviews/");
    expect(presentation).toContain(files.task_file);
    expect(presentation).toContain(files.plan(1));
    expect(presentation).toContain(files.execution_file);
    expect(presentation).toContain("guides/review.md");
    expect(presentation).not.toContain(GraphTemplateProcessor.UNDEFINED_PLACEHOLDER);
    const restored = (await repository.getExecution(executionId))!;
    expect(restored.globalContext).toEqual(confirmed.globalContext);
    retained(sources);

    const priorDecision = restored.globalContext.variables["present-to-user"] as {
      decision_file: string;
    };
    const changePath = join(callerRoot, dirname(priorDecision.decision_file), "change.md");
    expect(readFileSync(changePath, "utf8")).toContain(priorDecision.decision_file);
    expect(readFileSync(changePath, "utf8")).toContain(result);
    record(
      callerRoot,
      answer.review_file,
      `${result} satisfies ${decision} with active wording and preserves both release facts in one local sentence. No findings.\n`,
    );
    const next = await run.engine.executor.executeStep(
      executionId,
      {
        ...answer,
        result_ref: result,
        result_summary: "Accepting the revised CSV export announcement for v1.0 finishes the task",
      },
      undefined,
      { userId: USER_ID, attemptId: attemptId(presentation) },
    );
    expect(next).toContain(result);
    expect(next).toContain(answer.review_file);
    expect(await repository.getExecution(executionId)).toMatchObject({
      executionId,
      workflowVersion: "4.13.1",
      currentNodeId: "present-to-user",
      taskIdentity: paused.taskIdentity,
      globalContext: {
        variables: {
          current_step: 1,
          "present-to-user": { decision: "rework", decision_file: decision },
          "final-review": { review_file: answer.review_file, issues_count: 0 },
          active_result_review: answer.review_file,
          result_ref: result,
        },
      },
    });
    retained(sources);
  });

  test("public recovery of a real4.12 midrun retains physical task, immutable records and completed evidence before ordinary continuation", async () => {
    const run = await start(earlierGraph("quick-task"));
    const files = paths(run.executionId);
    const processPath = record(
      run.callerRoot,
      dirname(files.task_file) + "/process-id.txt",
      run.executionId + "\n",
    );
    const taskPath = record(
      run.callerRoot,
      files.task_file,
      "Prepare the v1.0 CSV export release announcement and independently verify its release facts. No publication.\n",
    );
    const evidencePath = record(run.callerRoot, files.execution_file, "");
    await rename(run.executionId, "Prepare a release announcement");
    await run.advance({
      ...intake(run.executionId),
      execution_note: "An arbitrary old-run observation",
    });
    const units = [{ title: "Draft the announcement" }, { title: "Verify release facts" }];
    const planPath = record(
      run.callerRoot,
      files.plan(1),
      "1. Draft the v1.0 CSV export release announcement and read its version/feature.\n2. Independently verify the release facts against the captured task and record the observation.\n",
    );
    await run.advance({
      current_plan_file: files.plan(1),
      plan_steps: units,
      progress_plan_outcome: "Two release announcement units ready for review",
    });
    const reviewPath = record(
      run.callerRoot,
      files.review(1),
      "Independent review: the complete plan covers both captured outcomes with direct verification and no publication. No blocking findings.\n",
    );
    await run.advance({
      review_file: files.review(1),
      issues_count: 0,
      progress_plan_outcome: "Release announcement plan independently reviewed clean",
    });
    const resultPath = record(
      run.callerRoot,
      dirname(files.task_file) + "/announcement.md",
      "Release v1.0: users can export their data as CSV.\n",
    );
    expect(readFileSync(resultPath, "utf8")).toBe(
      "Release v1.0: users can export their data as CSV.\n",
    );
    const firstEvidence =
      "0: Release v1.0 CSV export announcement produced; direct file reading confirms the version and feature.\n";
    expect(firstEvidence.length).toBeLessThanOrEqual(500);
    record(run.callerRoot, files.execution_file, firstEvidence);
    await run.advance({
      progress_execution_outcome: "Announcement draft produced and directly verified",
    });
    const paused = (await run.repository.getExecution(run.executionId))!;
    expect(paused.currentNodeId).toBe("execute-step");
    expect(paused.globalContext.variables.current_step).toBe(1);
    expect(paused.globalContext.variables.execution_task_naming_contract).toBeUndefined();
    const priorFiles = new Map(
      [processPath, taskPath, evidencePath, planPath, reviewPath, resultPath].map((path) => [
        path,
        readFileSync(path, "utf8"),
      ]),
    );
    const current = currentGraph("quick-task");
    await run.repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId: run.executionId });
    expect(diagnosis.success).toBe(true);
    expect(diagnosis.data).toMatchObject(
      changedQuickStep(["node.completionCondition", "node.directive"]),
    );
    await quickGuides(run, current);
    const confirmed = await run.acknowledgeGuidance(paused);
    const recovery = await session({
      action: "recover",
      executionId: run.executionId,
      nodeId: "execute-step",
    });
    expect(recovery.success).toBe(true);
    const recovered = recovery.data as {
      executionId: string;
      nodeId: string;
      presentation: string;
    };
    expect(recovered).toMatchObject({ executionId: paused.executionId, nodeId: "execute-step" });
    expect(recovered.presentation).toContain(files.execution_file);
    expect(recovered.presentation).toContain("guides/retry.md");
    expect(recovered.presentation).not.toContain(GraphTemplateProcessor.UNDEFINED_PLACEHOLDER);
    const restored = (await run.repository.getExecution(run.executionId))!;
    expect(restored.globalContext).toEqual(confirmed.globalContext);
    expect(restored.taskIdentity).toEqual(paused.taskIdentity);
    expect(restored.note).toBe(paused.note);
    expect(restored.globalContext.variables.current_step).toBe(1);
    expect(restored.globalContext.variables.plan_steps).toEqual(units);
    expect(restored.globalContext.variables["get-task"]).toEqual(
      paused.globalContext.variables["get-task"],
    );
    retained(priorFiles);
    const verificationPath = record(
      run.callerRoot,
      dirname(files.task_file) + "/release-facts.md",
      "Direct comparison: the announcement version v1.0 and CSV export feature match the captured task.\n",
    );
    expect(readFileSync(verificationPath, "utf8")).toContain("match the captured task");
    const secondEvidence =
      "1: Direct comparison of announcement and captured task confirms the v1.0 release and CSV export facts.\n";
    expect(secondEvidence.length).toBeLessThanOrEqual(500);
    record(run.callerRoot, files.execution_file, firstEvidence + secondEvidence);
    const presentation = await run.engine.executor.executeStep(
      run.executionId,
      {
        progress_execution_outcome:
          "Release announcement facts directly verified against the captured task",
      },
      undefined,
      { userId: USER_ID, attemptId: attemptId(recovered.presentation) },
    );
    expect(presentation).toContain("guides/review.md");
    const continued = (await run.repository.getExecution(run.executionId))!;
    expect(continued.executionId).toBe(paused.executionId);
    expect(continued.currentNodeId).toBe("final-review");
    expect(continued.globalContext.variables.current_step).toBe(2);
    expect(continued.taskIdentity).toEqual(paused.taskIdentity);
    expect(continued.note).toBe(paused.note);
    expect(stepProgress(continued, "execute-step")).toEqual(["execute-step", 1, "execute-step", 2]);
    priorFiles.delete(evidencePath); // The caller legitimately appends the newly completed second unit.
    retained(priorFiles);
    expect(readFileSync(evidencePath, "utf8")).toBe(firstEvidence + secondEvidence);
    expect(readFileSync(evidencePath, "utf8").trim().split("\n")).toHaveLength(2);
  });

  test("recovers the 4.12 intake with installed guides and continues the same execution", async () => {
    const old = earlierGraph("quick-task");
    expect(old.metadata.version).toBe("4.12.0");
    const run = await start(old);
    const files = paths(run.executionId);
    record(run.callerRoot, dirname(files.task_file) + "/process-id.txt", run.executionId);
    const paused = (await run.repository.getExecution(run.executionId))!;
    expect(paused.globalContext.variables.execution_task_naming_contract).toBeUndefined();
    const current = currentGraph("quick-task");
    await run.repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId: run.executionId });
    expect(diagnosis.success).toBe(true);
    expect(diagnosis.data).toMatchObject(
      changedQuickStep(["node.completionCondition", "node.directive", "node.inputSchema"]),
    );
    await quickGuides(run, current);
    const confirmed = await run.acknowledgeGuidance(paused);
    const recovered = await session({
      action: "recover",
      executionId: run.executionId,
      nodeId: "get-task",
    });
    expect(recovered.success).toBe(true);
    const result = recovered.data as { executionId: string; nodeId: string; presentation: string };
    expect(result).toMatchObject({ executionId: paused.executionId, nodeId: "get-task" });
    expect(result.presentation).toContain("guides/intake.md");
    expect(result.presentation).toContain("guides/questions.md");
    expect(result.presentation).not.toContain(GraphTemplateProcessor.UNDEFINED_PLACEHOLDER);
    const restored = (await run.repository.getExecution(run.executionId))!;
    expect(restored.globalContext).toEqual(confirmed.globalContext);
    expect(restored.note).toBe(paused.note);
    expect(restored.globalContext.variables.current_step).toBe(
      paused.globalContext.variables.current_step,
    );
    record(
      run.callerRoot,
      files.task_file,
      "Prepare an accurate v1.0 CSV export announcement autonomously. Do not publish it.\n",
    );
    record(run.callerRoot, files.execution_file, "Task: task.md\n");
    await rename(run.executionId, "Prepare a release announcement");
    const presentation = await run.engine.executor.executeStep(
      run.executionId,
      intake(run.executionId),
      undefined,
      {
        userId: USER_ID,
        attemptId: attemptId(result.presentation),
      },
    );
    expect(presentation).toContain(files.task_file);
    expect(presentation).toContain("guides/plans.md");
    const continued = (await run.repository.getExecution(run.executionId))!;
    expect(continued.executionId).toBe(paused.executionId);
    expect(continued.currentNodeId).toBe("create-plan");
    expect(continued.note).toBe(paused.note);
    expect(continued.taskIdentity?.title).toBe("Prepare a release announcement");
  });
});
afterEach(() => {
  MCPEngine.resetInstance();
  for (const root of callerWorkspaces.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("workflow-management-flow persisted naming and complete earlier-definition compatibility", () => {
  const create = {
    ...INTAKE,
    request_basis:
      "Create a private release checklist workflow autonomously. Keep it local. Do not publish it.",
    workspace_path: "./moira-ws/workflow-management-flow-release-checklist-create-20261003-1420",
    progress_source_outcome: "Selected a private workspace for the new release checklist",
  };
  const legacyIntake = { ...INTAKE, execution_note: "A legacy note, not a title" };

  test("names the actual first intake before materialization, then renames at revised requirements without consuming either step", async () => {
    const run = await start(currentGraph());
    expect((await run.repository.getExecution(run.executionId))?.currentNodeId).toBe(
      "get-action-type",
    );
    // This is the delivered intake instruction, before any guide file can exist.
    expect(run.presentation).toContain("update-task-title");
    expect(run.presentation).toContain("expectedTaskIdentityRevision");
    expect(run.presentation).toContain("metadataOnly: true");
    expect(run.presentation).not.toContain("reference/");
    expect(existsSync(join(run.callerRoot, create.workspace_path))).toBe(false);
    const firstAttempt = await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID);
    const named = await rename(run.executionId, "Create a release checklist workflow");
    expect(
      (await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID))?.attemptId,
    ).toBe(firstAttempt?.attemptId);
    await run.advance(create);
    expect((await run.repository.getExecution(run.executionId))?.currentNodeId).toBe(
      "materialize-workspace-bootstrap",
    );
    const delivered = await run.deliverFiles();
    expect(readFileSync(delivered.get("process-id.txt")!, "utf8")).toBe(run.executionId);
    expect(readFileSync(delivered.get("reference/identity.md")!, "utf8")).toContain(
      "update-task-title",
    );
    const requirements = await run.advance();
    expect(requirements).toContain(create.request_basis);
    expect(requirements).toContain(create.workspace_path + "/reference/identity.md");
    expect((await run.repository.getExecution(run.executionId))?.currentNodeId).toBe(
      "gather-workflow-requirements",
    );
    const requirementsAttempt = await run.repository.getCurrentExecutionAttempt(
      run.executionId,
      USER_ID,
    );
    const requirementsPath = create.workspace_path + "/workflow-requirements.md";
    record(
      run.callerRoot,
      requirementsPath,
      "Create a private release checklist. The owner added approval before completion. A refusal keeps the release open for correction and fresh approval. No publication. Use the complex tier to review the approval and return routes.\n",
    );
    const renamed = await rename(
      run.executionId,
      "Create a release checklist with approval requirements",
    );
    expect(renamed.taskIdentity?.changeId).not.toBe(named.taskIdentity?.changeId);
    expect(
      (await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID))?.attemptId,
    ).toBe(requirementsAttempt?.attemptId);
    const design = await run.advance({
      complexity_tier: "complex",
      progress_requirements_outcome: "Scope revised to include approval requirements",
    });
    expect(design).toContain(requirementsPath);
    expect(design).toContain("waiting.md");
    expect(readFileSync(delivered.get("reference/waiting.md")!, "utf8")).toContain("humanGate");
    expect((await run.repository.getExecution(run.executionId))?.currentNodeId).toBe(
      "design-workflow-structure",
    );
    expect((await inspect(run.executionId)).taskIdentity).toEqual(renamed.taskIdentity);
  });

  test("diagnoses the real 6.18 intake change, recovers and ordinarily continues the same execution", async () => {
    const earlier = earlierGraph();
    expect(earlier.metadata.version).toBe("6.18.0");
    const run = await start(earlier);
    await run.repository.saveWorkflow({ ...currentGraph(), id: run.stored.id }, USER_ID);
    const paused = (await run.repository.getExecution(run.executionId))!;
    const diagnosis = await diagnoseContinuation(
      run.repository,
      paused,
      await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID),
    );
    expect(diagnosis).toMatchObject({
      continuable: false,
      causes: expect.arrayContaining([
        expect.objectContaining({
          kind: "continuation_changed",
          blocks: true,
          changed: expect.arrayContaining(["node.directive", "node.inputSchema"]),
        }),
      ]),
    });
    const confirmed = await run.acknowledgeGuidance(paused);
    await expect(run.advance(legacyIntake)).rejects.toThrow("ATTEMPT_STALE");
    expect(await run.repository.getExecution(run.executionId)).toEqual(confirmed);
    const recovered = await recoverContinuation(
      run.repository,
      confirmed,
      "get-action-type",
      {},
      run.present,
    );
    expect(recovered.outcome).toBe("recovered");
    if (recovered.outcome !== "recovered") throw new Error("Recovery failed");
    expect(recovered.result.presentation).toContain("update-task-title");
    expect(recovered.result.presentation).toContain("request_basis");
    await rename(run.executionId, "Create a release checklist workflow");
    await run.engine.executor.executeStep(run.executionId, create, undefined, {
      userId: USER_ID,
      attemptId: attemptId(recovered.result.presentation),
    });
    const continued = (await run.repository.getExecution(run.executionId))!;
    expect(continued.executionId).toBe(paused.executionId);
    expect(continued.currentNodeId).toBe("materialize-workspace-bootstrap");
    expect(continued.workflowVersion).toBe("6.18.0");
    expect(continued.globalContext.variables["get-action-type"]).toEqual(create);
  });

  test("a 6.18 bootstrap requires recovery after guide delivery changes and keeps the saved defaults", async () => {
    const run = await start(earlierGraph());
    const request = record(run.callerRoot, "request.md", create.request_basis);
    await run.advance(legacyIntake);
    const paused = (await run.repository.getExecution(run.executionId))!;
    expect(paused.currentNodeId).toBe("materialize-workspace-bootstrap");
    expect(paused.workflowVersion).toBe("6.18.0");
    const intake = paused.globalContext.variables["get-action-type"];
    expect(intake).toEqual(legacyIntake);
    if (!intake || typeof intake !== "object") throw new Error("Missing original intake");
    const copiedGuide = paused.globalContext.variables.workflow_reference_progress;
    expect(copiedGuide).toBe(run.stored.variableRegistry!.workflow_reference_progress.default);
    const current = currentGraph();
    await run.repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const diagnosis = await diagnoseContinuation(
      run.repository,
      paused,
      await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID),
    );
    expect(diagnosis).toMatchObject({
      continuable: false,
      causes: [{ kind: "continuation_changed", blocks: true, changed: ["node.files"] }],
    });
    const delivered = await run.deliverFiles();
    const actualGuide = readFileSync(delivered.get("reference/progress.md")!, "utf8");
    expect(actualGuide).toBe(current.variableRegistry!.workflow_reference_progress.default);
    expect(actualGuide).not.toBe(copiedGuide);
    expect(readFileSync(delivered.get("reference/identity.md")!, "utf8")).toContain(
      "update-task-title",
    );
    const confirmed = await run.acknowledgeGuidance(paused);
    await expect(run.advance()).rejects.toThrow("ATTEMPT_STALE");
    expect(await run.repository.getExecution(run.executionId)).toEqual(confirmed);
    // The new requirements owner needs the original request. Recovery replaces the whole
    // intake object, so retain the actual workspace, mode and note selected on 6.18.
    const restoredIntake = { ...intake, request_basis: readFileSync(request, "utf8") };
    const recovery = await session({
      action: "recover",
      executionId: run.executionId,
      nodeId: "materialize-workspace-bootstrap",
      variableValues: { "get-action-type": restoredIntake },
    });
    expect(recovery.data).toMatchObject({
      executionId: run.executionId,
      nodeId: "materialize-workspace-bootstrap",
      appliedVariables: ["get-action-type"],
    });
    const { presentation } = recovery.data as { presentation: string };
    const requirements = await run.engine.executor.executeStep(run.executionId, {}, undefined, {
      userId: USER_ID,
      attemptId: attemptId(presentation),
    });
    expect(requirements).toContain(INTAKE.workspace_path + "/reference/identity.md");
    expect(requirements).toContain(create.request_basis);
    expect(requirements).not.toContain(GraphTemplateProcessor.UNDEFINED_PLACEHOLDER);
    const continued = (await run.repository.getExecution(run.executionId))!;
    expect(continued.executionId).toBe(paused.executionId);
    expect(continued.currentNodeId).toBe("gather-workflow-requirements");
    expect(continued.globalContext.variables["get-action-type"]).toEqual(restoredIntake);
    expect(continued.note).toBe(paused.note);
    expect(continued.globalContext.variables.workflow_reference_progress).toBe(copiedGuide);
  });
});

describe("todo-list persisted naming and complete earlier-definition compatibility", () => {
  const tasks = [
    { action: "Draft release notes", expected_result: "Notes cover the released changes" },
    { action: "Review release notes", expected_result: "The approved notes are accurate" },
  ];
  const intake = { tasks, progress_checklist_outcome: "Draft and review release notes" };

  async function atIntake(graph: WorkflowGraph, expected = "obtain-tasks") {
    const run = await start(graph);
    expect((await run.repository.getExecution(run.executionId))?.currentNodeId).toBe(
      "materialize-workflow-guide",
    );
    const delivered = await run.deliverFiles();
    const guidePath = delivered.get("workflow-guide.md");
    if (!guidePath) throw new Error("The actual canonical guide was not delivered");
    const presentation = await run.advance();
    expect((await run.repository.getExecution(run.executionId))?.currentNodeId).toBe(expected);
    return { ...run, intakePresentation: presentation, guidePath };
  }

  test("persists a real intake name and renames the actual revision teleport while preserving completed work and each presented step", async () => {
    const run = await atIntake(currentGraph("todo-list"), "capture-requirements");
    expect(run.intakePresentation).toContain("actually persist the human name");
    const intakeState = (await run.repository.getExecution(run.executionId))!;
    expect(intakeState.globalContext.variables.workflow_guide).toContain("update-task-title");
    expect(readFileSync(run.guidePath, "utf8")).toContain("update-task-title");
    const firstAttempt = await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID);
    await rename(run.executionId, "Prepare release notes");
    expect(
      (await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID))?.attemptId,
    ).toBe(firstAttempt?.attemptId);
    await run.advance({});
    expect((await run.repository.getExecution(run.executionId))?.currentNodeId).toBe(
      "obtain-tasks",
    );
    await run.advance(intake);
    await run.advance({
      evidence: "Draft directly inspected",
      progress_execution_outcome: "Release notes drafted",
    });
    const paused = (await run.repository.getExecution(run.executionId))!;
    expect(paused.currentNodeId).toBe("execute-task");
    expect(paused.globalContext.variables.current_task).toBe(2);
    const revisionPresentation = await run.advance(undefined, "teleport-revise-tasks");
    expect(revisionPresentation).toContain("Update the title for a scope change");
    expect(revisionPresentation).toContain("Name the run in workflow-guide.md");
    const revisionAttempt = await run.repository.getCurrentExecutionAttempt(
      run.executionId,
      USER_ID,
    );
    const renamed = await rename(run.executionId, "Prepare release notes and a migration notice");
    expect(
      (await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID))?.attemptId,
    ).toBe(revisionAttempt?.attemptId);
    await run.advance({
      tasks: [
        ...tasks,
        { action: "Write migration notice", expected_result: "Users can follow the migration" },
      ],
      progress_checklist_outcome: "Review notes and add the authorized migration notice",
      progress_execution_outcome: "Release notes draft remains valid",
    });
    const continued = (await run.repository.getExecution(run.executionId))!;
    expect(continued.executionId).toBe(paused.executionId);
    expect(continued.currentNodeId).toBe("execute-task");
    expect(continued.globalContext.variables.current_task).toBe(2);
    expect((continued.globalContext.variables.tasks as unknown[])[0]).toEqual(tasks[0]);
    expect(continued.taskIdentity).toEqual(renamed.taskIdentity);
  });

  const draft = {
    evidence: "The draft lists CSV export and matches the release manifest",
    progress_execution_outcome: "Release notes drafted",
  };

  async function atFirstTask(version: string) {
    const run = await atIntake(earlierGraph("todo-list", version));
    await rename(run.executionId, "Prepare release notes");
    await run.advance(intake);
    return run;
  }

  async function refreshChecklist(
    run: Awaited<ReturnType<typeof atIntake>>,
    current: WorkflowGraph,
  ) {
    const guide = await run.refreshGuide(run.guidePath, "workflow_guide", current);
    await run.installAddedGuides(dirname(run.guidePath), current);
    return guide;
  }

  test("a 3.11.1 task rejects the stale attempt and advances exactly once after recovery", async () => {
    const run = await atFirstTask("3.11.1");
    const { executionId, repository } = run;
    const current = currentGraph("todo-list");
    await repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId });
    expect(diagnosis.data).toMatchObject({
      continuable: false,
      causes: [
        {
          kind: "continuation_changed",
          blocks: true,
          changed: ["node.completionCondition", "node.directive"],
        },
      ],
    });
    const paused = (await repository.getExecution(executionId))!;
    await refreshChecklist(run, current);
    const confirmed = await run.acknowledgeGuidance(paused);
    await expect(run.advance(draft)).rejects.toThrow("ATTEMPT_STALE");
    expect(await repository.getExecution(executionId)).toEqual(confirmed);
    const recovery = await session({ action: "recover", executionId, nodeId: "execute-task" });
    expect(recovery.data).toMatchObject({ executionId, nodeId: "execute-task" });
    const { presentation } = recovery.data as { presentation: string };
    expect(presentation).toContain("execution.md");
    const submit = () =>
      run.engine.executor.executeStep(executionId, draft, undefined, {
        userId: USER_ID,
        attemptId: attemptId(presentation),
      });
    const next = await submit();
    expect(next).toContain(tasks[1].action);
    expect(await submit()).toBe(next);
    expect(await repository.getExecution(executionId)).toMatchObject({
      executionId,
      workflowVersion: "3.11.1",
      currentNodeId: "execute-task",
      globalContext: {
        variables: {
          tasks,
          current_task: 2,
          current_task_action: tasks[1].action,
          workflow_guide: paused.globalContext.variables.workflow_guide,
        },
      },
    });
  });

  test("a 3.11.1 revision rejects the stale answer and resumes the revised second task after recovery", async () => {
    const run = await atFirstTask("3.11.1");
    const { executionId, repository, guidePath } = run;
    await run.advance(draft);
    const original = await run.advance(undefined, "teleport-revise-tasks");
    const paused = (await repository.getExecution(executionId))!;
    expect(paused.currentNodeId).toBe("teleport-revise-tasks");
    expect(paused.globalContext.variables).toMatchObject({ tasks, current_task: 2 });
    const current = currentGraph("todo-list");
    await repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId });
    expect(diagnosis.data).toMatchObject({
      continuable: false,
      causes: expect.arrayContaining([
        expect.objectContaining({
          kind: "continuation_changed",
          blocks: true,
          changed: expect.arrayContaining(["node.inputSchema"]),
        }),
      ]),
    });
    const check = { action: "Check CSV examples", expected_result: "Examples match the export" };
    const revision = {
      tasks: [tasks[0], check, tasks[1]],
      progress_checklist_outcome: "The owner requires a CSV example check before review",
      progress_execution_outcome: draft.progress_execution_outcome,
    };
    const { value, previous, archive } = await refreshChecklist(run, current);
    expect(previous).toBe(paused.globalContext.variables.workflow_guide);
    expect(value).not.toBe(previous);
    const confirmed = await run.acknowledgeGuidance(paused);
    await expect(run.advance({ ...revision, resume_from_task: 2 })).rejects.toThrow(
      "ATTEMPT_STALE",
    );
    expect(await repository.getExecution(executionId)).toEqual(confirmed);
    const recovery = await session({
      action: "recover",
      executionId,
      nodeId: "teleport-revise-tasks",
      variableValues: { workflow_guide: value },
    });
    expect(recovery.data).toMatchObject({ executionId, nodeId: "teleport-revise-tasks" });
    const { presentation } = recovery.data as { presentation: string };
    expect(attemptId(presentation)).not.toBe(attemptId(original));
    expect(readFileSync(archive, "utf8")).toBe(previous);
    expect(readFileSync(guidePath, "utf8")).toBe(value);

    const next = await run.engine.executor.executeStep(executionId, revision, undefined, {
      userId: USER_ID,
      attemptId: attemptId(presentation),
    });
    expect(next).toContain(check.action);
    expect(next).toContain(check.expected_result);
    const continued = (await repository.getExecution(executionId))!;
    expect(continued).toMatchObject({
      executionId,
      workflowVersion: "3.11.1",
      currentNodeId: "execute-task",
      taskIdentity: paused.taskIdentity,
    });
    expect(continued.globalContext.variables).toMatchObject({
      ...revision,
      workflow_guide: value,
      current_task: 2,
      total_tasks: 3,
    });
  });

  test("a changed real3.10 intake is diagnosed and recovered with current guide on the same execution", async () => {
    const old = earlierGraph("todo-list");
    expect(old.metadata.version).toBe("3.10.0");
    const run = await atIntake(old);
    const oldGuide = readFileSync(run.guidePath, "utf8");
    expect(oldGuide).not.toContain("update-task-title");
    const current = currentGraph("todo-list");
    const originallyPaused = (await run.repository.getExecution(run.executionId))!;
    expect(originallyPaused.globalContext.variables.workflow_guide).not.toBe(
      current.variableRegistry?.workflow_guide.default,
    );
    await run.repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const context = await inspect(run.executionId);
    // A counterexample at recovery's guarded context-storage boundary, not an external
    // guide-edit permission: this graph deliberately grants no session set-variable policy.
    await run.repository.updateExecutionContext(
      run.executionId,
      {
        variables: {
          ...originallyPaused.globalContext.variables,
          workflow_guide: current.variableRegistry!.workflow_guide.default,
        },
      },
      context.revision,
      context.metadataRevisions.context,
    );
    expect(
      (await run.repository.getExecution(run.executionId))?.globalContext.variables.workflow_guide,
    ).toBe(current.variableRegistry!.workflow_guide.default);
    expect(readFileSync(run.guidePath, "utf8")).toBe(oldGuide);
    const before = (await run.repository.getExecution(run.executionId))!;
    const diagnosis = await diagnoseContinuation(
      run.repository,
      before,
      await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID),
    );
    expect(diagnosis.continuable).toBe(false);
    expect(
      diagnosis.causes.filter((cause) => cause.blocks).map((cause) => JSON.stringify(cause)),
    ).toEqual(expect.arrayContaining([expect.stringContaining("node.directive")]));
    await refreshChecklist(run, current);
    await run.acknowledgeGuidance(before);
    const recovery = await session({
      action: "recover",
      executionId: run.executionId,
      nodeId: "materialize-workflow-guide",
    });
    expect(recovery.success).toBe(true);
    const recovered = recovery.data as {
      executionId: string;
      nodeId: string;
      presentation: string;
    };
    expect(recovered.executionId).toBe(before.executionId);
    expect(recovered.nodeId).toBe("materialize-workflow-guide");
    expect((await run.repository.getExecution(run.executionId))?.currentNodeId).toBe(
      "materialize-workflow-guide",
    );
    const delivered = await run.deliverFiles();
    expect(delivered.get("workflow-guide.md")).toBe(run.guidePath);
    expect(readFileSync(run.guidePath, "utf8")).toBe(
      current.variableRegistry!.workflow_guide.default,
    );
    expect(readFileSync(run.guidePath, "utf8")).toContain("update-task-title");
    const intakePresentation = await run.engine.executor.executeStep(
      run.executionId,
      {},
      undefined,
      {
        userId: USER_ID,
        attemptId: attemptId(recovered.presentation),
      },
    );
    expect(intakePresentation).toContain("actually persist the human name");
    const restored = (await run.repository.getExecution(run.executionId))!;
    expect(restored.currentNodeId).toBe("capture-requirements");
    expect(restored.note).toBe(before.note);
    await rename(run.executionId, "Prepare release notes");
    const checklist = await run.engine.executor.executeStep(run.executionId, {}, undefined, {
      userId: USER_ID,
      attemptId: attemptId(intakePresentation),
    });
    await run.engine.executor.executeStep(run.executionId, intake, undefined, {
      userId: USER_ID,
      attemptId: attemptId(checklist),
    });
    const continued = (await run.repository.getExecution(run.executionId))!;
    expect(continued.executionId).toBe(before.executionId);
    expect(continued.currentNodeId).toBe("execute-task");
  });

  test("a 3.10 task recovers with refreshed guidance while retaining the saved guide variable", async () => {
    const run = await atIntake(earlierGraph("todo-list"));
    await run.advance({ ...intake, execution_note: "A legacy arbitrary note" });
    await rename(run.executionId, "Prepare release notes");
    const paused = (await run.repository.getExecution(run.executionId))!;
    const original = (await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID))!;
    const deliveredOldGuide = readFileSync(run.guidePath, "utf8");
    const current = currentGraph("todo-list");
    expect(paused.globalContext.variables.workflow_guide).not.toBe(
      current.variableRegistry?.workflow_guide.default,
    );
    await run.repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const diagnosis = await diagnoseContinuation(run.repository, paused, original);
    expect({ continuable: diagnosis.continuable, causes: diagnosis.causes }).toEqual({
      continuable: false,
      causes: [
        {
          kind: "continuation_changed",
          changed: ["node.completionCondition", "node.directive"],
          removed: [],
          added: [],
          blocks: true,
        },
      ],
    });
    expect(await run.repository.getExecutionAttempt(original.attemptId)).toEqual(original);
    expect(await run.repository.getExecution(run.executionId)).toEqual(paused);

    const { value, archive } = await refreshChecklist(run, current);
    const confirmed = await run.acknowledgeGuidance(paused);
    const recovery = await requestContext.run({ userId: USER_ID }, () =>
      invokeToolDefinition(getToolDefinition("execution"), {
        action: "recover",
        executionId: run.executionId,
        nodeId: "execute-task",
      }),
    );
    expect(recovery.isError).not.toBe(true);
    const recoveryText = recovery.content.find((part) => part.type === "text");
    if (!recoveryText || recoveryText.type !== "text") throw new Error("Missing recovery result");
    const recovered = JSON.parse(recoveryText.text) as {
      executionId: string;
      nodeId: string;
      presentation: string;
    };
    expect(recovered).toMatchObject({ executionId: paused.executionId, nodeId: "execute-task" });
    expect(recovered.presentation).toContain(
      'execution({ action: "step", processId, attemptId, input })',
    );
    const freshAttemptId = attemptId(recovered.presentation);
    expect(freshAttemptId).not.toBe(original.attemptId);
    expect(await run.repository.getExecutionAttempt(original.attemptId)).toMatchObject({
      state: "superseded",
      nextAttemptId: expect.stringMatching(/\S/),
      response: original.response,
      workflowVersion: original.workflowVersion,
      workflowDigest: original.workflowDigest,
      executionRevision: original.executionRevision,
      continuationDigest: original.continuationDigest,
      continuationFacts: original.continuationFacts,
      requestPayload: original.requestPayload,
      inputFingerprint: original.inputFingerprint,
    });
    expect(await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID)).toMatchObject(
      {
        attemptId: freshAttemptId,
        state: "presented",
        nodeId: "execute-task",
      },
    );
    const restored = (await run.repository.getExecution(run.executionId))!;
    expect(restored.globalContext).toEqual(confirmed.globalContext);
    expect(restored.note).toBe(paused.note);
    expect(restored.taskIdentity).toEqual(paused.taskIdentity);
    expect(readFileSync(archive, "utf8")).toBe(deliveredOldGuide);
    expect(readFileSync(run.guidePath, "utf8")).toBe(value);
    const completion = await requestContext.run({ userId: USER_ID }, () =>
      invokeToolDefinition(getToolDefinition("execution"), {
        action: "step",
        processId: run.executionId,
        attemptId: freshAttemptId,
        input: {
          evidence: "Draft directly inspected",
          progress_execution_outcome: "Release notes drafted",
        },
      }),
    );
    expect(completion.isError).not.toBe(true);
    const continued = (await run.repository.getExecution(run.executionId))!;
    expect(continued.executionId).toBe(paused.executionId);
    expect(continued.globalContext.variables.current_task).toBe(2);
    expect(continued.globalContext.variables.workflow_guide).toBe(
      paused.globalContext.variables.workflow_guide,
    );
    expect(readFileSync(archive, "utf8")).toBe(deliveredOldGuide);
    expect(readFileSync(run.guidePath, "utf8")).toBe(value);
    expect(deliveredOldGuide).not.toContain("update-task-title");
    expect(continued.taskIdentity).toEqual(paused.taskIdentity);
  });
});

describe("robust-task canonical delivered naming and complete earlier-definition compatibility", () => {
  const workspace = "./moira-ws/robust-task-release-20261003-1420/";
  const units = [{ title: "Draft the announcement" }, { title: "Verify release facts" }];
  const revisedGoal = "Release communication covers CSV export and migration instructions";
  const replanReason = {
    replan_reason: "The requester added migration instructions while retaining the reviewed draft",
    progress_plan_outcome: "The current plan omits the newly authorized migration instructions",
  };
  const intake = {
    workspace_path: workspace,
    operating_mode: "autonomous",
    goal_summary: "Release communication accurately describes the v1.0 CSV export feature",
    progress_intake_outcome: "Release communication task and no-publication authority captured",
  };
  const revision = {
    current_plan_file: "plans/002/plan.md",
    withdrawal_basis: "",
    plan_steps: [...units, { title: "Add migration instructions" }],
    progress_plan_outcome:
      "Authorized migration extension covered while the release draft remains valid",
    progress_execution_outcome: "The release announcement draft remains completed",
    progress_step_review_outcome: "The completed first draft retains its passed verdict",
    progress_final_review_outcome: "Pending final review of the complete revised task",
  };

  async function capture(graph: WorkflowGraph) {
    const notifications: string[] = [];
    const run = await start(graph, notifications);
    expect((await run.repository.getExecution(run.executionId))?.currentNodeId).toBe(
      "initialize-workspace",
    );
    const requirementsPath = record(
      run.callerRoot,
      workspace + "task-requirements.md",
      "Prepare release v1.0 communication describing CSV export. No publication. Any migration extension requires an exact later authorization.\n",
    );
    const processPath = record(
      run.callerRoot,
      workspace + "process-id.txt",
      run.executionId + "\n",
    );
    const directory = join(run.callerRoot, workspace);
    expect(existsSync(join(directory, "revision.md"))).toBe(false);
    return { ...run, notifications, requirementsPath, processPath, directory };
  }

  async function materialize(run: Awaited<ReturnType<typeof capture>>) {
    const delivered = await run.deliverFiles();
    const revisionPath = join(run.directory, "revision.md");
    expect(delivered.get("revision.md")).toBe(revisionPath);
    const guide = readFileSync(revisionPath, "utf8");
    expect(guide).toBe(currentGraph("robust-task").variableRegistry!.revision_guide.default);
    expect(guide).toContain("update-task-title");
  }

  async function reviewedFirstUnit(run: Awaited<ReturnType<typeof capture>>, earlier = false) {
    const planPath = record(
      run.callerRoot,
      workspace + "plans/001/plan.md",
      "1. Draft the v1.0 CSV export announcement and directly read its version and feature.\n2. Verify its release facts against the captured task and record the observation.\n",
    );
    await run.advance({
      current_plan_file: "plans/001/plan.md",
      plan_steps: units,
      progress_plan_outcome: "Two release communication steps ready for independent review",
    });
    const reviewPath = record(
      run.callerRoot,
      workspace + "plans/001/review.md",
      "Independent review: both captured outcomes and no-publication authority are covered with direct verification. No blocking findings.\n",
    );
    await run.advance({
      review_outcome: "pass",
      ...(earlier ? {} : { goal_summary: intake.goal_summary }),
      progress_plan_outcome:
        "The complete release communication plan is independently reviewed clean",
    });
    expect((await run.repository.getExecution(run.executionId))?.currentNodeId).toBe(
      "execute-step",
    );
    const resultPath = record(
      run.callerRoot,
      workspace + "announcement.md",
      "Release v1.0: users can export their data as CSV.\n",
    );
    expect(readFileSync(resultPath, "utf8")).toContain("v1.0");
    expect(readFileSync(resultPath, "utf8")).toContain("CSV");
    const evidence =
      "Release v1.0 announcement produced; direct result-file reading confirms the captured CSV export feature.\n";
    expect(evidence.length).toBeLessThanOrEqual(500);
    const evidencePath = record(
      run.callerRoot,
      workspace + "steps/1/plans/001/attempts/1/evidence.md",
      evidence,
    );
    await run.advance({
      evidence_file: "steps/1/plans/001/attempts/1/evidence.md",
      progress_execution_outcome: "Release announcement produced and directly verified",
    });
    expect(
      (await run.repository.getExecution(run.executionId))?.globalContext.variables.current_step,
    ).toBe(1);
    const verdictPath = record(
      run.callerRoot,
      workspace + "steps/1/plans/001/attempts/1/verdict.md",
      "Independent verdict: the exact announcement matches the captured version and feature, has direct evidence and performs no publication. Pass.\n",
    );
    await run.advance({
      review_outcome: "pass",
      verdict_file: "steps/1/plans/001/attempts/1/verdict.md",
      progress_step_review_outcome: "The exact completed release draft independently passes review",
    });
    const paused = (await run.repository.getExecution(run.executionId))!;
    expect(paused.currentNodeId).toBe("execute-step");
    expect(paused.globalContext.variables.current_step).toBe(2);
    expect(paused.globalContext.variables.step_index).toBe(1);
    return snapshot([
      run.requirementsPath,
      run.processPath,
      join(run.directory, earlier ? "workflow-guide.md" : "revision.md"),
      planPath,
      reviewPath,
      resultPath,
      evidencePath,
      verdictPath,
    ]);
  }

  async function nameRevisedScope(
    run: Awaited<ReturnType<typeof capture>>,
    replacement: string,
    initial: Awaited<ReturnType<typeof rename>>,
    completed: Map<string, string>,
  ) {
    const { executionId, repository } = run;
    expect(await repository.getExecution(executionId)).toMatchObject({
      currentNodeId: "replan-from-reality",
      taskIdentity: initial.taskIdentity,
    });
    expect(replacement).toContain(replanReason.replan_reason);
    expect(replacement).toContain("revision.md");
    const change = record(
      run.callerRoot,
      workspace + "plans/002/change.md",
      "Explicit revised request authorizes migration guidance alongside the release communication; completed position one and original no-publication authority remain valid.\n",
    );
    retained(completed);
    const original = readFileSync(run.requirementsPath, "utf8");
    const archive = record(run.directory, "plans/001/original-requirements.md", original);
    const updated = original + readFileSync(change, "utf8");
    record(run.directory, "task-requirements.md", updated);
    completed.set(archive, original);
    completed.set(run.requirementsPath, updated);
    const named = await rename(executionId, "Prepare release and migration communication");
    expect(await repository.getCurrentExecutionAttempt(executionId, USER_ID)).toMatchObject({
      nodeId: "replan-from-reality",
      attemptId: attemptId(replacement),
      state: "presented",
    });
    return named;
  }

  function revisedRecords(run: Awaited<ReturnType<typeof capture>>) {
    record(
      run.callerRoot,
      workspace + "plans/002/plan.md",
      "1. Retain the completed reviewed release draft.\n2. Verify release facts by direct comparison.\n3. Add the authorized migration instructions and verify the described steps.\n",
    );
    record(
      run.callerRoot,
      workspace + "plans/002/review.md",
      "Independent review: the completed prefix is preserved, the authorized migration extension is covered with verification, and publication remains excluded. No blockers.\n",
    );
  }

  test("actually names intake before guide delivery and a reviewed replan without erasing concrete completed evidence", async () => {
    const run = await capture(currentGraph("robust-task"));
    expect(run.presentation).toContain("update-task-title");
    expect(run.presentation).toContain("metadataRevisions.taskIdentity");
    expect(run.presentation).toContain("Guides arrive next");
    const captured = snapshot([run.requirementsPath, run.processPath]);
    const intakeAttempt = await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID);
    const initial = await rename(run.executionId, "Prepare release communication");
    expect(
      (await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID))?.attemptId,
    ).toBe(intakeAttempt?.attemptId);
    retained(captured);
    await run.advance(intake);
    await materialize(run);
    await run.advance();
    const completed = await reviewedFirstUnit(run);
    const presentation = await run.advance(undefined, "teleport-replan");
    expect(presentation).toContain("Do not change the plan, name");
    const replacement = await run.advance(replanReason);
    const named = await nameRevisedScope(run, replacement, initial, completed);
    revisedRecords(run);
    await run.advance(revision);
    const pass = {
      review_outcome: "pass",
      progress_plan_outcome: "The revised complete plan independently passes review",
    };
    await run.advance(pass);
    expect((await run.repository.getExecution(run.executionId))?.currentNodeId).toBe("review-plan");
    expect(run.notifications).toEqual([expect.stringContaining(intake.goal_summary)]);
    await run.advance({ ...pass, goal_summary: revisedGoal });
    expect(run.notifications).toHaveLength(2);
    expect(run.notifications.at(-1)).toContain(revisedGoal);
    expect(run.notifications.at(-1)).not.toContain(intake.goal_summary);
    const continued = (await run.repository.getExecution(run.executionId))!;
    expect(continued.currentNodeId).toBe("execute-step");
    expect(continued.globalContext.variables.current_step).toBe(2);
    expect((continued.globalContext.variables.plan_steps as unknown[])[0]).toEqual(units[0]);
    expect(continued.taskIdentity).toEqual(named.taskIdentity);
    expect(stepProgress(continued, "review-step")).toEqual(["review-step", 2]);
    retained(completed);
  });

  async function continueBootstrap(old: WorkflowGraph) {
    const run = await capture(old);
    await run.advance({ ...intake, execution_note: "An arbitrary legacy observation" });
    const paused = (await run.repository.getExecution(run.executionId))!;
    expect(paused.currentNodeId).toBe("materialize-workflow-guide");
    expect(paused.globalContext.variables.workflow_guide).toBe(
      old.variableRegistry!.workflow_guide.default,
    );
    const callerFiles = snapshot([run.requirementsPath, run.processPath]);
    const current = currentGraph("robust-task");
    await run.repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId: run.executionId });
    expect(diagnosis.success).toBe(true);
    expect(diagnosis.data).toMatchObject({
      continuable: false,
      causes: [{ kind: "continuation_changed", blocks: true, changed: ["node.files"] }],
    });
    await materialize(run);
    const confirmed = await run.acknowledgeGuidance(paused);
    await expect(run.advance()).rejects.toThrow("ATTEMPT_STALE");
    expect(await run.repository.getExecution(run.executionId)).toEqual(confirmed);
    const recovery = await session({
      action: "recover",
      executionId: run.executionId,
      nodeId: "materialize-workflow-guide",
    });
    expect(recovery.data).toMatchObject({
      executionId: run.executionId,
      nodeId: "materialize-workflow-guide",
    });
    const { presentation } = recovery.data as { presentation: string };
    const plan = await run.engine.executor.executeStep(run.executionId, {}, undefined, {
      userId: USER_ID,
      attemptId: attemptId(presentation),
    });
    expect(plan).toContain("planning.md");
    const continued = (await run.repository.getExecution(run.executionId))!;
    expect(continued.executionId).toBe(paused.executionId);
    expect(continued.currentNodeId).toBe("create-plan");
    expect(continued.note).toBe(paused.note);
    expect(continued.globalContext.variables.workflow_guide).toBe(
      paused.globalContext.variables.workflow_guide,
    );
    retained(callerFiles);
  }

  test.each(["9.8.0", "9.9.1"])(
    "a %s materialization attempt needs recovery to continue with current guides and the saved default intact",
    async (version) => {
      const old = earlierGraph("robust-task", version === "9.8.0" ? undefined : version);
      expect(old.metadata.version).toBe(version);
      await continueBootstrap(old);
    },
  );

  async function pausedIncompleteDelivery() {
    const run = await capture(earlierGraph("robust-task", "9.9.1"));
    await rename(run.executionId, "Prepare release communication");
    await run.advance(intake);
    await run.deliverFiles();
    await run.advance();
    const files = await reviewedFirstUnit(run, true);
    function keep(path: string, text: string) {
      files.set(record(run.callerRoot, workspace + path, text), text);
    }
    const attempts = [
      ["v1.1 XML import", "The version differs from the v1.0 draft"],
      ["v1.0 XML import", "The draft names CSV and makes no XML claim"],
      ["v1.0 CSV import", "The draft describes export only"],
      ["v1.0 CSV import and export", "The check still claims unsupported CSV import"],
    ];
    for (const [index, [claim, finding]] of attempts.entries()) {
      const path = `steps/2/plans/001/attempts/${index + 1}/`;
      const evidence = path + "evidence.md";
      const verdict = path + "verdict.md";
      keep(evidence, `Release facts checked: ${claim}.\n`);
      await run.advance({
        evidence_file: evidence,
        ...(index === 0
          ? { progress_execution_outcome: claim }
          : { repair_outcome: "changed", progress_step_review_outcome: claim }),
      });
      keep(verdict, `${finding}. Correct the fact check.\n`);
      await run.advance({
        review_outcome: "repair",
        repair_owner: "result",
        verdict_file: verdict,
        failure_summary: finding,
        progress_step_review_outcome: finding,
      });
    }
    const decision = {
      decision: "finish_incomplete",
      decision_file: "steps/2/decisions/001.md",
      decision_summary: "Stop because the fact check still claims unsupported CSV import",
      progress_step_review_outcome: "The draft passed but its fact check remains open",
    };
    keep(
      decision.decision_file,
      `Autonomous finish_incomplete for plans/001/plan.md. ${decision.decision_summary}. See steps/2/plans/001/attempts/4/verdict.md. No new basis for another repair.\n`,
    );
    const original = await run.advance(decision);
    expect(run.notifications.at(-1)).toContain(decision.decision_summary);
    return { ...run, files, decision, original };
  }

  test("a 9.9.1 finish_incomplete blocks stale delivery and recovers only the open work on the same execution", async () => {
    const run = await pausedIncompleteDelivery();
    const { executionId, repository, files, notifications, decision } = run;
    const paused = (await repository.getExecution(executionId))!;
    expect(paused.currentNodeId).toBe("deliver-result");
    expect(paused.globalContext.variables).toMatchObject({
      current_step: 2,
      step_retry: 3,
      "ask-retry-decision": { decision: decision.decision, decision_file: decision.decision_file },
    });
    const sent = [...notifications];
    const current = currentGraph("robust-task");
    await repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId });
    expect(diagnosis.data).toMatchObject({
      continuable: false,
      causes: expect.arrayContaining([
        expect.objectContaining({
          kind: "continuation_changed",
          blocks: true,
          changed: expect.arrayContaining(["node.inputSchema"]),
        }),
      ]),
    });
    const answer = {
      delivery_file: "final/delivery.md",
      delivery_status: "complete",
      summary: "Draft ready. Fact check open after three corrections.",
      result_summary: "The release draft passed but verification of CSV export is still open",
      progress_delivery_outcome: "Draft retained. The fact check needs correction.",
    };
    retained(files);
    expect(files.get(join(run.directory, "workflow-guide.md"))).toBe(
      paused.globalContext.variables.workflow_guide,
    );
    await run.installAddedGuides(run.directory, current, files);
    const confirmed = await run.acknowledgeGuidance(paused);
    await expect(run.advance(answer)).rejects.toThrow("ATTEMPT_STALE");
    expect(await repository.getExecution(executionId)).toEqual(confirmed);
    expect(notifications).toEqual(sent);

    const variableValues = { delivery_status: "incomplete" };
    const recovery = await session({
      action: "recover",
      executionId,
      nodeId: "deliver-incomplete",
      variableValues,
    });
    expect(recovery.data).toMatchObject({ executionId, nodeId: "deliver-incomplete" });
    const { presentation } = recovery.data as { presentation: string };
    expect(attemptId(presentation)).not.toBe(attemptId(run.original));
    expect(presentation).toContain(workspace);
    expect(presentation).toContain("delivery.md");
    expect(presentation).toContain("plans/001/plan.md");
    expect(presentation).not.toContain(GraphTemplateProcessor.UNDEFINED_PLACEHOLDER);
    expect((await repository.getExecution(executionId))!.globalContext).toEqual({
      ...confirmed.globalContext,
      variables: { ...confirmed.globalContext.variables, ...variableValues },
    });
    retained(files);

    const delivery = [
      answer.summary,
      "Keep announcement.md and its passed steps/1/plans/001/attempts/1/verdict.md. No publication.",
      `Autonomous stop under ${decision.decision_file}. See steps/2/plans/001/attempts/4/verdict.md.`,
      "The verifier must remove the unsupported import claim, compare both release facts with task-requirements.md and obtain a fresh verdict for step 2 of plans/001/plan.md.",
    ].join("\n");
    record(run.callerRoot, workspace + answer.delivery_file, delivery);
    const retry = await run.engine.executor.executeStep(executionId, answer, undefined, {
      userId: USER_ID,
      attemptId: attemptId(presentation),
    });
    expect((await repository.getExecution(executionId))?.currentNodeId).toBe("deliver-incomplete");
    expect(notifications).toEqual(sent);
    await run.engine.executor.executeStep(
      executionId,
      { ...answer, delivery_status: "incomplete" },
      undefined,
      { userId: USER_ID, attemptId: attemptId(retry) },
    );
    const finished = (await repository.getExecution(executionId))!;
    expect(finished).toMatchObject({
      executionId,
      workflowVersion: "9.9.1",
      status: "completed",
      taskIdentity: paused.taskIdentity,
    });
    const end = finished.globalContext.variables.end as {
      workspace_path: string;
      delivery_file: string;
    };
    expect(end).toEqual({
      workspace_path: workspace,
      delivery_file: answer.delivery_file,
      delivery_status: "incomplete",
      summary: answer.summary,
    });
    expect(readFileSync(join(run.callerRoot, end.workspace_path, end.delivery_file), "utf8")).toBe(
      delivery,
    );
    expect(finished.globalContext.variables["ask-retry-decision"]).toEqual(
      paused.globalContext.variables["ask-retry-decision"],
    );
    expect(notifications).toEqual([...sent, expect.stringContaining(answer.result_summary)]);
    expect(notifications.at(-1)).toContain("Completed with open items");
    retained(files);
  });

  test("public recovery of a genuine9.8 scope-owner pause physically refreshes the guide and preserves passed work on the same execution", async () => {
    const run = await capture(earlierGraph("robust-task"));
    const initial = await rename(run.executionId, "Prepare release communication");
    await run.advance({ ...intake, execution_note: "An arbitrary legacy observation" });
    const earlier = await run.deliverFiles();
    expect(readFileSync(earlier.get("workflow-guide.md")!, "utf8")).not.toContain(
      "update-task-title",
    );
    await run.advance();
    const completed = await reviewedFirstUnit(run, true);
    await run.advance(undefined, "teleport-replan");
    const paused = (await run.repository.getExecution(run.executionId))!;
    expect(paused.currentNodeId).toBe("teleport-replan");
    const current = currentGraph("robust-task");
    await run.repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId: run.executionId });
    expect(diagnosis.success).toBe(true);
    expect(diagnosis.data).toMatchObject({ continuable: false });
    retained(completed);
    await run.installAddedGuides(run.directory, current, completed);
    await run.acknowledgeGuidance(paused);
    const recovery = await session({
      action: "recover",
      executionId: run.executionId,
      nodeId: "materialize-workflow-guide",
    });
    expect(recovery.success).toBe(true);
    const recovered = recovery.data as {
      executionId: string;
      nodeId: string;
      presentation: string;
    };
    expect(recovered).toMatchObject({
      executionId: paused.executionId,
      nodeId: "materialize-workflow-guide",
    });
    expect((await run.repository.getExecution(run.executionId))?.currentNodeId).toBe(
      "materialize-workflow-guide",
    );
    retained(completed);
    await materialize(run);
    const restored = (await run.repository.getExecution(run.executionId))!;
    expect(restored.globalContext.variables.current_step).toBe(2);
    expect(restored.globalContext.variables.workflow_guide).toBe(
      paused.globalContext.variables.workflow_guide,
    );
    expect(restored.taskIdentity).toEqual(paused.taskIdentity);
    expect(restored.note).toBe(paused.note);
    retained(completed);
    const planning = await run.engine.executor.executeStep(run.executionId, {}, undefined, {
      userId: USER_ID,
      attemptId: attemptId(recovered.presentation),
    });
    expect((await run.repository.getExecution(run.executionId))?.currentNodeId).toBe("create-plan");
    const replan = await run.engine.executor.executeStep(
      run.executionId,
      undefined,
      "teleport-replan",
      { userId: USER_ID, attemptId: attemptId(planning) },
    );
    expect(replan).toContain("Do not change the plan, name");
    const replacement = await run.engine.executor.executeStep(
      run.executionId,
      replanReason,
      undefined,
      {
        userId: USER_ID,
        attemptId: attemptId(replan),
      },
    );
    const named = await nameRevisedScope(run, replacement, initial, completed);
    revisedRecords(run);
    const review = await run.engine.executor.executeStep(run.executionId, revision, undefined, {
      userId: USER_ID,
      attemptId: attemptId(replacement),
    });
    await run.engine.executor.executeStep(
      run.executionId,
      {
        review_outcome: "pass",
        goal_summary: revisedGoal,
        progress_plan_outcome: "The revised complete plan independently passes review",
      },
      undefined,
      { userId: USER_ID, attemptId: attemptId(review) },
    );
    const continued = (await run.repository.getExecution(run.executionId))!;
    expect(continued.executionId).toBe(paused.executionId);
    expect(continued.currentNodeId).toBe("execute-step");
    expect(continued.globalContext.variables.current_step).toBe(2);
    expect((continued.globalContext.variables.plan_steps as unknown[])[0]).toEqual(units[0]);
    expect(continued.taskIdentity).toEqual(named.taskIdentity);
    expect(continued.note).toBe(paused.note);
    expect(stepProgress(continued, "review-step")).toEqual(["review-step", 2]);
    retained(completed);
  });
});

describe("prd-creation continuation from 2.2.0", () => {
  test("author recovery delivers the new guides and a description edit keeps the source attempt usable", async () => {
    const slug = "prd-creation";
    const run = await start(earlierGraph(slug, "2.2.0"));
    const { executionId, repository } = run;
    const request = record(
      run.callerRoot,
      "request.md",
      "Document checkout retry requirements using only the approved retry policy. The product owner has not supplied it yet.\n",
    );
    const sources = snapshot([request]);
    const paused = (await repository.getExecution(executionId))!;
    expect(paused.currentNodeId).toBe("author");
    expect(run.presentation).toContain("prd_contract");
    const original = (await repository.getCurrentExecutionAttempt(executionId, USER_ID))!;
    const current = { ...currentGraph(slug), id: paused.workflowId };
    await repository.saveWorkflow(current, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId });
    expect(diagnosis.data).toMatchObject({
      continuable: false,
      causes: expect.arrayContaining([
        expect.objectContaining({
          kind: "continuation_changed",
          blocks: true,
          changed: expect.arrayContaining(["node.inputSchema"]),
        }),
      ]),
    });
    // The old author could not submit a complete contract without this policy. No workspace
    // has been created yet. Read the new guides in context before recovering their delivery.
    const workspace = `./moira-ws/prd-creation-${executionId}`;
    expect(existsSync(join(run.callerRoot, workspace))).toBe(false);
    const handoff = await run.guideSource("handoff_guide", current);
    expect(handoff).toContain("update-task-title");
    expect(handoff).toContain("expectedTaskIdentityRevision");
    const quality = await run.guideSource("quality_guide", current);
    const readiness = await run.guideSource("readiness_guide", current);
    const gap = {
      author_outcome: "source_gap",
      source_issue: "The approved checkout retry policy required by request.md is missing.",
    };
    const confirmed = await run.acknowledgeGuidance(paused);
    await expect(run.advance(gap)).rejects.toThrow("ATTEMPT_STALE");
    expect(await repository.getExecution(executionId)).toEqual(confirmed);

    const recovery = await session({
      action: "recover",
      executionId,
      nodeId: "materialize-workspace",
    });
    expect(recovery.data).toMatchObject({
      executionId,
      nodeId: "materialize-workspace",
      appliedVariables: [],
    });
    const { presentation } = recovery.data as { presentation: string };
    expect(attemptId(presentation)).not.toBe(original.attemptId);
    expect(await repository.getExecutionAttempt(original.attemptId)).toMatchObject({
      state: "superseded",
      workflowVersion: "2.2.0",
      workflowDigest: original.workflowDigest,
      response: original.response,
    });
    const restored = (await repository.getExecution(executionId))!;
    expect(restored.globalContext).toEqual(confirmed.globalContext);
    expect(restored.visits).toEqual([
      ...(paused.visits ?? []),
      expect.objectContaining({ nodeId: "materialize-workspace", waited: true, exitKey: null }),
    ]);
    const files = await run.deliverFiles();
    expect(readFileSync(files.get("process-id.txt")!, "utf8")).toBe(executionId);
    expect(readFileSync(files.get("handoff.md")!, "utf8")).toBe(handoff);
    expect(readFileSync(files.get("quality.md")!, "utf8")).toBe(quality);
    expect(readFileSync(files.get("readiness.md")!, "utf8")).toBe(readiness);
    const author = await run.engine.executor.executeStep(executionId, {}, undefined, {
      userId: USER_ID,
      attemptId: attemptId(presentation),
    });
    expect(author).toContain(workspace);
    expect(author).toContain("handoff.md");
    const named = await rename(executionId, "Document checkout retry requirements");
    const decision = await run.engine.executor.executeStep(executionId, gap, undefined, {
      userId: USER_ID,
      attemptId: attemptId(author),
    });
    const waiting = (await repository.getExecution(executionId))!;
    expect(waiting.currentNodeId).toBe("resolve-source");
    expect(waiting.globalContext.variables.author).toStrictEqual(gap);

    // A metadata-only edit preserves the pending decision about the missing source.
    const description = "Create a reviewed PRD or identify the missing source and its owner.";
    await repository.saveWorkflow(
      { ...current, metadata: { ...current.metadata, description } },
      USER_ID,
    );
    const edited = await repository.getWorkflowGraph(paused.workflowId, USER_ID);
    expect(edited?.metadata.description).toBe(description);
    const compatible = await session({ action: "diagnose", executionId });
    expect(compatible.data).toMatchObject({ continuable: true, causes: [] });
    const blocker = {
      blocked_reason: "Supply the approved retry policy before documenting checkout behavior.",
      return_owner: "Product owner",
    };
    await run.engine.executor.executeStep(
      executionId,
      { source_outcome: "blocked", ...blocker },
      undefined,
      { userId: USER_ID, attemptId: attemptId(decision) },
    );
    const finished = (await repository.getExecution(executionId))!;
    expect(finished).toMatchObject({
      executionId,
      workflowVersion: "2.2.0",
      status: "completed",
      taskIdentity: named.taskIdentity,
      note: paused.note,
    });
    expect(finished.globalContext.variables["end-blocked"]).toStrictEqual({
      document_status: "blocked",
      ...blocker,
    });
    retained(sources);
  });
});

describe("ux-design continuation from 2.2.0", () => {
  test("updated guides preserve the brief and a description edit keeps the recovered intake usable", async () => {
    const slug = "ux-design";
    const run = await start(earlierGraph(slug, "2.2.0"));
    const { executionId, repository, callerRoot } = run;
    const workspace = `./moira-ws/ux-design-${executionId}`;
    const directory = join(callerRoot, workspace);
    const files = await run.deliverFiles();
    const standard = join(directory, "design-standard.md");
    const processPath = join(directory, "process-id.txt");
    expect(files.get("process-id.txt")).toBe(processPath);
    expect(readFileSync(processPath, "utf8")).toBe(executionId);
    expect(files.get("design-standard.md")).toBe(standard);
    const oldStandard = readFileSync(standard, "utf8");
    const original = await run.advance({});
    const paused = (await repository.getExecution(executionId))!;
    expect(paused.currentNodeId).toBe("capture-design-contract");
    expect(paused.globalContext.variables.design_standard).toBe(oldStandard);

    const request = record(
      callerRoot,
      "request.md",
      "Specify a keyboard-accessible retry after a library search fails. Preserve the query. Work autonomously on local specifications only.\n",
    );
    const contract = record(
      directory,
      "design-contract.md",
      "From request.md, a reader must be able to retry a failed search without retyping the query or using a mouse. Autonomous local specification and future validation plan only.\n",
    );
    expect(files.get("design-contract.md")).toBe(contract);
    const sources = snapshot([request, ...files.values()]);
    const intake = {
      operating_mode: "autonomous",
      design_package_path: workspace + "/design-package.md",
      validation_plan_path: workspace + "/validation-plan.md",
      intake_status: "ready",
    };
    const earlierIntake = {
      ...intake,
      intake_summary: "Specify a keyboard retry that keeps the library search query.",
    };
    expect(files.get("design-package.md")).toBe(join(callerRoot, intake.design_package_path));
    expect(files.get("validation-plan.md")).toBe(join(callerRoot, intake.validation_plan_path));
    const current = { ...currentGraph(slug), id: paused.workflowId };
    await repository.saveWorkflow(current, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId });
    expect(diagnosis.data).toMatchObject({
      continuable: false,
      causes: expect.arrayContaining([
        expect.objectContaining({
          kind: "continuation_changed",
          blocks: true,
          changed: expect.arrayContaining(["node.directive", "node.inputSchema"]),
        }),
      ]),
    });
    retained(sources);
    await run.installAddedGuides(directory, current, sources);
    expect(readFileSync(join(directory, "brief.md"), "utf8")).toContain("update-task-title");
    retained(sources);
    const confirmed = await run.acknowledgeGuidance(paused);
    await expect(run.advance(earlierIntake)).rejects.toThrow("ATTEMPT_STALE");
    expect(await repository.getExecution(executionId)).toEqual(confirmed);

    const recovery = await session({ action: "recover", executionId, nodeId: "inspect-inputs" });
    expect(recovery.data).toMatchObject({ executionId, nodeId: "inspect-inputs" });
    const { presentation } = recovery.data as { presentation: string };
    expect(attemptId(presentation)).not.toBe(attemptId(original));
    expect(presentation).toContain("update-task-title");
    expect(presentation).toContain("brief.md");
    expect(presentation).toContain("prototype.md");
    expect((await repository.getExecution(executionId))!.globalContext).toEqual(
      confirmed.globalContext,
    );
    retained(sources);

    const named = await rename(executionId, "Specify library search retry");
    const capture = await run.engine.executor.executeStep(
      executionId,
      { input_status: "ready" },
      undefined,
      { userId: USER_ID, attemptId: attemptId(presentation) },
    );
    expect((await repository.getExecution(executionId))?.currentNodeId).toBe(
      "capture-design-contract",
    );
    expect(capture).toContain(intake.design_package_path);
    expect(capture).toContain(intake.validation_plan_path);

    const description = "Specify local interactions and plan their future evaluation.";
    await repository.saveWorkflow(
      { ...current, metadata: { ...current.metadata, description } },
      USER_ID,
    );
    const edited = await repository.getWorkflowGraph(paused.workflowId, USER_ID);
    expect(edited?.metadata.description).toBe(description);
    const compatible = await session({ action: "diagnose", executionId });
    expect(compatible.data).toMatchObject({ continuable: true, causes: [] });
    const synthesis = await run.engine.executor.executeStep(executionId, intake, undefined, {
      userId: USER_ID,
      attemptId: attemptId(capture),
    });
    expect(synthesis).toContain("design-contract.md");
    expect(synthesis).toContain("interaction.md");
    expect(await repository.getExecution(executionId)).toMatchObject({
      executionId,
      workflowVersion: "2.2.0",
      currentNodeId: "create-design-package",
      taskIdentity: named.taskIdentity,
      note: paused.note,
      globalContext: {
        variables: {
          design_standard: oldStandard,
          operating_mode: intake.operating_mode,
          design_package_path: intake.design_package_path,
          validation_plan_path: intake.validation_plan_path,
          "capture-design-contract": { intake_status: "ready" },
        },
      },
    });
    retained(sources);
  });
});

describe("verified-research storage and continuation from 4.1.0", () => {
  const slug = "verified-research";
  const contract = {
    operating_mode: "autonomous",
    research_question: "Does the museum offer guided tours on weekdays?",
    research_use: "Decide whether to plan a weekday visit",
    research_scope: ["Current public timetable", "No group bookings"],
    output_language: "English",
    target_audience: "Trip planners",
    confidentiality_ceiling:
      "Use only the public museum website. No personal data. Private conversation storage is permitted.",
  };

  async function researchGuides(run: Awaited<ReturnType<typeof start>>, current: WorkflowGraph) {
    return {
      "guides/sources.md": await run.guideSource("source_guide", current),
      "guides/evidence.md": await run.guideSource("evidence_guide", current),
      "guides/synthesis.md": await run.guideSource("synthesis_guide", current),
      "guides/review.md": await run.guideSource("review_guide", current),
    };
  }

  async function deliverGuides(run: Awaited<ReturnType<typeof start>>, current: WorkflowGraph) {
    const files = await run.deliverToContext();
    const guides = await researchGuides(run, current);
    expect(Object.fromEntries(files.map(({ path, content }) => [path, content]))).toEqual({
      "process-id.txt": run.executionId,
      ...guides,
    });
    return files.filter(({ path }) => path !== "process-id.txt");
  }

  test("a stale intake is refused and recovery delivers only the current blocker on the same run", async () => {
    const run = await start(earlierGraph(slug, "4.1.0"));
    const { executionId, repository } = run;
    const request = record(
      run.callerRoot,
      "request.md",
      "Autonomously check weekday attendance for the Cedar pilot using only its signed register. Use the access decision in permission.txt.\n",
    );
    const permission = record(
      run.callerRoot,
      "permission.txt",
      "The sole permitted register requires consent that has not been granted.\n",
    );
    const sources = snapshot([request, permission]);
    const paused = (await repository.getExecution(executionId))!;
    expect(paused.currentNodeId).toBe("intake");
    const current = currentGraph(slug);
    await repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId });
    expect(diagnosis.data).toMatchObject({
      continuable: false,
      causes: expect.arrayContaining([
        expect.objectContaining({
          kind: "continuation_changed",
          blocks: true,
          changed: expect.arrayContaining(["node.inputSchema"]),
          added: expect.arrayContaining(["registry.terminal_reason"]),
        }),
      ]),
    });
    const blocked = { intake_outcome: "blocked", operating_mode: "autonomous" };
    // No storage was authorized at intake. Read the updated guidance in context only.
    await researchGuides(run, current);
    const confirmed = await run.acknowledgeGuidance(paused);
    await expect(run.advance({ ...blocked, blocker_reason: "Access unavailable" })).rejects.toThrow(
      "ATTEMPT_STALE",
    );
    expect(await repository.getExecution(executionId)).toEqual(confirmed);

    const recovery = await session({ action: "recover", executionId, nodeId: "intake" });
    expect(recovery.data).toMatchObject({ executionId, nodeId: "intake" });
    const { presentation } = recovery.data as { presentation: string };
    expect(attemptId(presentation)).not.toBe(attemptId(run.presentation));
    expect(presentation).toContain("update-task-title");
    expect(presentation).toContain("expectedTaskIdentityRevision");
    expect((await repository.getExecution(executionId))!.globalContext).toEqual(
      confirmed.globalContext,
    );
    retained(sources);
    const named = await rename(executionId, "Check weekday attendance");
    await run.engine.executor.executeStep(
      executionId,
      { ...blocked, terminal_reason: readFileSync(permission, "utf8").trim() },
      undefined,
      { userId: USER_ID, attemptId: attemptId(presentation) },
    );
    const finished = (await repository.getExecution(executionId))!;
    expect(finished).toMatchObject({
      executionId,
      workflowVersion: "4.1.0",
      status: "completed",
      taskIdentity: named.taskIdentity,
      note: paused.note,
    });
    expect(finished.globalContext.variables["end-intake-blocked"]).toEqual({
      terminal_status: "blocked",
      terminal_reason: "The sole permitted register requires consent that has not been granted.",
    });
    retained(sources);
  });

  test("a changed workspace delivery rejects the old attempt and preserves the original contract and files through recovery", async () => {
    const run = await start(earlierGraph(slug, "4.1.0"));
    const { executionId, repository } = run;
    const original = await run.advance({ intake_outcome: "actionable", ...contract });
    const paused = (await repository.getExecution(executionId))!;
    expect(paused.currentNodeId).toBe("materialize-workspace");
    expect(paused.globalContext.variables).toMatchObject(contract);

    // The caller received the 4.1.0 workspace but had not yet acknowledged delivery.
    const delivered = await run.deliverFiles();
    const workspace = `./moira-ws/verified-research-${executionId}`;
    const directory = join(run.callerRoot, workspace);
    const processPath = join(directory, "process-id.txt");
    expect(delivered.get("process-id.txt")).toBe(processPath);
    expect(readFileSync(processPath, "utf8")).toBe(executionId);
    const request = record(
      directory,
      "request.md",
      "Check weekday tours for a visit against the current public museum timetable. Exclude group bookings and personal data. Private conversation storage is permitted.\n",
    );
    const sources = snapshot([request, ...delivered.values()]);
    const current = { ...currentGraph(slug), id: run.stored.id };
    await repository.saveWorkflow(current, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId });
    expect(diagnosis.data).toMatchObject({
      continuable: false,
      causes: [{ kind: "continuation_changed", blocks: true, changed: ["node.files"] }],
    });
    const nodeId = "materialize-workspace";
    const refused = await session({ action: "recover", executionId, nodeId });
    expect(refused.error).toContain("GUIDANCE_UPDATE_REQUIRED");
    const guides = await deliverGuides(run, current);
    for (const { path, content } of guides) {
      expect(existsSync(join(directory, path))).toBe(false);
      sources.set(record(directory, path, content), content);
    }
    retained(sources);
    const confirmed = await run.acknowledgeGuidance(paused);
    await expect(run.advance({})).rejects.toThrow("ATTEMPT_STALE");
    expect(await repository.getExecution(executionId)).toEqual(confirmed);
    const recovery = await session({ action: "recover", executionId, nodeId });
    expect(recovery.data).toMatchObject({ executionId, nodeId });
    const { presentation } = recovery.data as { presentation: string };
    expect(attemptId(presentation)).not.toBe(attemptId(original));
    expect((await repository.getExecution(executionId))!.globalContext).toEqual(
      confirmed.globalContext,
    );

    // An edit outside the delivery contract must leave the recovered attempt usable.
    const description = "Research a bounded question and report the evidence and limits.";
    await repository.saveWorkflow(
      { ...current, metadata: { ...current.metadata, description } },
      USER_ID,
    );
    const edited = await repository.getWorkflowGraph(paused.workflowId, USER_ID);
    expect(edited?.metadata.description).toBe(description);
    const compatible = await session({ action: "diagnose", executionId });
    expect(compatible.data).toMatchObject({ continuable: true, causes: [] });
    const decision = await run.engine.executor.executeStep(executionId, {}, undefined, {
      userId: USER_ID,
      attemptId: attemptId(presentation),
    });
    expect((await repository.getExecution(executionId))?.currentNodeId).toBe("set-scope-initial");
    expect(decision).toContain(executionId);
    for (const { path } of guides) expect(decision).toContain(path);
    retained(sources);
    const framing = await run.engine.executor.executeStep(
      executionId,
      { storage_mode: "workspace" },
      undefined,
      { userId: USER_ID, attemptId: attemptId(decision) },
    );
    expect(framing).toContain(workspace);
    expect(framing).toContain("guides/sources.md");
    expect(framing).toContain(contract.research_question);
    expect(framing).toContain(contract.confidentiality_ceiling);
    expect(await repository.getExecution(executionId)).toMatchObject({
      executionId,
      workflowVersion: "4.1.0",
      currentNodeId: "frame-research",
      globalContext: {
        variables: {
          ...contract,
          storage_mode: "workspace",
          storage_selected: true,
          framing_scope: "initial",
        },
      },
    });
    retained(sources);
  });

  async function deliveredWithoutWriting(ceiling = contract.confidentiality_ceiling) {
    const notifications: string[] = [];
    const run = await start(currentGraph(slug), notifications);
    const { executionId, repository } = run;
    await rename(executionId, "Check weekday tour availability");
    await run.advance({
      intake_outcome: "actionable",
      ...contract,
      confidentiality_ceiling: ceiling,
    });
    const workspace = `./moira-ws/verified-research-${executionId}`;
    const directory = join(run.callerRoot, workspace);
    await deliverGuides(run, run.stored);
    expect(existsSync(join(directory, "process-id.txt"))).toBe(false);
    expect(existsSync(directory)).toBe(false);
    const decision = await run.advance({});
    expect((await repository.getExecution(executionId))?.currentNodeId).toBe("set-scope-initial");
    return { ...run, notifications, workspace, directory, decision };
  }

  test("context delivery with no writable disk and no permission for memory stops before framing", async () => {
    const ceiling = "Local files only. No retention in conversation.";
    const run = await deliveredWithoutWriting(ceiling);
    expect(run.decision).toContain(ceiling);
    await run.advance({ storage_unavailable: true });
    const finished = (await run.repository.getExecution(run.executionId))!;
    const internal = new Set(
      run.stored.nodes
        .filter(({ type }) => type === "condition" || type === "expression")
        .map(({ id }) => id),
    );
    const route =
      finished.visits?.map((visit) => visit.nodeId).filter((id) => !internal.has(id)) ?? [];
    expect(route.slice(route.indexOf("set-scope-initial"))).toEqual([
      "set-scope-initial",
      "end-intake-blocked",
    ]);
    expect(finished.status).toBe("completed");
    expect(finished.globalContext.variables.storage_selected).toBe(false);
    expect(finished.globalContext.variables["end-intake-blocked"]).toStrictEqual({
      terminal_status: "blocked",
      terminal_reason:
        "No workspace was established and private retention in the working conversation is not authorized.",
    });
    expect(run.notifications).toEqual([]);
    expect(existsSync(run.directory)).toBe(false);
  });

  test("context delivery without disk writes produces a reviewed but storage-limited answer", async () => {
    const run = await deliveredWithoutWriting();
    const { executionId, repository, notifications, workspace, directory } = run;
    const storage = {
      storage_mode: "memory",
      storage_limitation: "This host can receive files in context but cannot write them to disk.",
    };
    const framing = await run.advance(storage);
    expect(await repository.getExecution(executionId)).toMatchObject({
      currentNodeId: "frame-research",
      globalContext: { variables: { ...contract, ...storage, framing_scope: "initial" } },
    });
    expect(framing).toContain(run.stored.variableRegistry!.source_guide.default);
    expect(framing).not.toContain(workspace);

    // The timetable and review outcomes are fixtures. No external source is contacted.
    await run.advance({
      framing_outcome: "ready",
      source_policy: "Read the museum's public tour timetable without signing in.",
    });
    await run.advance({ policy_review_outcome: "pass", current_findings: "" });
    await run.advance({ evidence_status: "ready" });
    await run.advance({ synthesis_outcome: "ready" });
    const summaries = {
      answer_summary: "The public timetable lists guided tours on Wednesdays.",
      limitation_summary: "The timetable excludes group bookings.",
    };
    await run.advance({ completion_outcome: "ready", ...summaries });
    await run.advance({ validation_outcome: "pass", current_findings: "" });
    const report = await run.advance({ review_outcome: "pass", current_findings: "" });
    expect(report).toContain(storage.storage_limitation);
    expect(report).not.toContain(workspace);
    const result = {
      terminal_status: "limited",
      terminal_reason: "The report is available only in the working conversation.",
    };
    await run.advance(result);
    const finished = (await repository.getExecution(executionId))!;
    expect(finished.status).toBe("completed");
    expect(finished.globalContext.variables["end-limited"]).toStrictEqual({
      ...summaries,
      ...result,
      storage_limitation: storage.storage_limitation,
      review_status: "accepted",
      notification_status: "delivered",
    });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).not.toContain(workspace);
    expect(existsSync(directory)).toBe(false);
  });
});

describe("software-development-flow canonical naming and genuine earlier-unit compatibility", () => {
  const workspace = "./moira-ws/software-development-flow-csv-test/";
  const units = [{ title: "Implement quoted CSV export" }, { title: "Verify the export consumer" }];
  const revisedUnits = [...units, { title: "Add the authorized migration example" }];
  const revisedGoal = "Users can export quoted CSV and follow a migration example";
  type Run = Awaited<ReturnType<typeof start>>;
  type Step = (nodeId: string, input?: Record<string, unknown>) => Promise<string>;

  async function response(run: Run, nodeId: string, input: Record<string, unknown> = {}) {
    const execution = (await run.repository.getExecution(run.executionId))!;
    expect(execution.currentNodeId).toBe(nodeId);
    const graph = (await run.repository.getWorkflowGraph(execution.workflowId, USER_ID))!;
    const node = graph.nodes.find((candidate) => candidate.id === nodeId) as {
      inputSchema?: { globalInputs?: string[] };
    };
    const progress = (node.inputSchema?.globalInputs ?? []).filter((name) =>
      name.startsWith("progress_"),
    );
    return {
      ...Object.fromEntries(
        progress.map((name) => [
          name,
          name === "progress_checkpoint_outcome"
            ? "No local commit authority was granted"
            : "The captured CSV export contract and current evidence support this responsibility",
        ]),
      ),
      ...input,
    };
  }

  function ordinaryStep(run: Run): Step {
    return async (nodeId, input) => run.advance(await response(run, nodeId, input));
  }

  function recoveredStep(run: Run, presentation: string): Step {
    let current = presentation;
    return async (nodeId, input) => {
      current = await run.engine.executor.executeStep(
        run.executionId,
        await response(run, nodeId, input),
        undefined,
        { userId: USER_ID, attemptId: attemptId(current) },
      );
      return current;
    };
  }

  async function capture(graph: WorkflowGraph) {
    const notifications: string[] = [];
    const run = await start(graph, notifications);
    expect((await run.repository.getExecution(run.executionId))?.currentNodeId).toBe(
      "capture-task-and-context",
    );
    const requestPath = record(
      run.callerRoot,
      workspace + "sources/user-request.md",
      "Implement CSV export that correctly quotes commas, double quotes and line breaks; verify its consumer. No commits, publication or deployment. Scope extensions require explicit later authorization.\n",
    );
    const requirementsPath = record(
      run.callerRoot,
      workspace + "task-requirements.md",
      readFileSync(requestPath, "utf8"),
    );
    const processPath = record(
      run.callerRoot,
      workspace + "process-id.txt",
      run.executionId + "\n",
    );
    const baselinePath = join(run.callerRoot, workspace, "vcs-baseline.md");
    const contextPath = join(run.callerRoot, workspace, "project-context.md");
    // Earlier runs recorded these facts at intake, before standards delivery.
    if (!graph.nodes.some(({ id }) => id === "inspect-project")) recordProject(run);
    const planningPath = join(run.callerRoot, workspace, "standards/planning.md");
    expect(existsSync(planningPath)).toBe(false);
    return {
      ...run,
      notifications,
      requestPath,
      requirementsPath,
      processPath,
      baselinePath,
      contextPath,
      planningPath,
    };
  }

  function recordProject(run: Run) {
    record(
      run.callerRoot,
      workspace + "vcs-baseline.md",
      "The isolated fixture project is empty and has no VCS repository; no unrelated work or local commit authority exists. No release effects are authorized.\n",
    );
    record(
      run.callerRoot,
      workspace + "project-context.md",
      "An isolated native Node module will encode CSV rows. Native assertions check punctuation and line breaks; an actual sample exercises the consumer boundary. README documents the observed behavior after validation. Visual mode is disabled.\n",
    );
  }

  async function inspectProject(run: Awaited<ReturnType<typeof capture>>, step: Step) {
    const inspection = await run.advance();
    expect(inspection).toContain(workspace + "vcs-baseline.md");
    expect(inspection).toContain(workspace + "project-context.md");
    expect(existsSync(run.baselinePath)).toBe(false);
    expect(existsSync(run.contextPath)).toBe(false);
    recordProject(run);
    await step("inspect-project");
  }

  function intake(old = false) {
    return {
      workspace_path: old ? workspace : workspace.slice(0, -1),
      operating_mode: "autonomous",
      visual_validation_preference: "disabled",
      goal_summary: "Users can export punctuation-containing values as valid CSV",
      progress_intake_outcome: "CSV quoting requirements and no-release authority captured",
      ...(old ? { execution_note: "An arbitrary old execution observation" } : {}),
    };
  }

  async function baseline(run: Run, step: Step) {
    const projectRoot = join(run.callerRoot, "csv-project");
    expect(existsSync(projectRoot)).toBe(false);
    record(
      run.callerRoot,
      workspace + "project-health.md",
      "The isolated native Node project starts empty; no existing executable or baseline test can fail. Runtime and native assertions will verify the new CSV unit. No VCS authority.\n",
    );
    await step("assess-project-health", { health_outcome: "pass" });
  }

  async function reviewSolution(run: Run, step: Step, revision: number) {
    // Older runs retain a trailing slash in their persisted workspace path.
    const { variables } = (await run.repository.getExecution(run.executionId))!.globalContext;
    const root = variables.workspace_path + "/plans/" + revision + "/";
    const overview = record(
      run.callerRoot,
      root + "plan.md",
      revision === 1
        ? "Quote punctuation and line breaks in CSV and check the actual consumer output.\n"
        : "sources/authorized-change.md adds a migration example after consumer verification. Keep the accepted encoder from plans/1/step-1/.\n",
    );
    const design = await step("map-plan-scope");
    expect(design).toContain(root + "plan.md");
    expect(design).toContain("standards/architecture.md");
    addSection(
      overview,
      "Solution",
      "Keep quoting in the native encoder. The sample and any migration instructions can reuse its output without duplicating escaping rules.",
    );
    const review = await step("design-solution");
    expect(review).toContain(root + "review.md");
    record(
      run.callerRoot,
      root + "review.md",
      "Solution review fixture r" +
        revision +
        ": the encoder owns quoting for all consumers. The sample can expose incorrect cell boundaries. Pass.\n",
    );
    const planning = await step("review-solution", {
      design_outcome: "pass",
      progress_plan_outcome: "The shared CSV encoder design passed review",
    });
    expect(planning).toContain(root + "plan.md");
    expect(planning).not.toContain(GraphTemplateProcessor.UNDEFINED_PLACEHOLDER);
  }

  async function submitPlan(run: Run, step: Step, revision: number, inline: boolean) {
    const root = workspace + "plans/" + revision + "/";
    if (!inline) await reviewSolution(run, step, revision);
    const ordered = revision === 1 ? units : revisedUnits;
    const assignments = [
      "Quote CSV cells. Check punctuation and line breaks with native assertions and document the working sample.",
      "Use the encoder from step 1. Verify the sample header and quoted feature against its README.",
      "Use the verified example from step 2. Check the authorized migration instructions against the sample.",
    ];
    const paths: string[] = [];
    const plan = [
      revision === 1 ? intake().goal_summary : revisedGoal,
      "Work in order. No commits or external delivery.",
      ...(revision === 2
        ? ["Accepted at plans/1/step-1/. Keep its original report and review."]
        : []),
      ...ordered.map(({ title }, index) => {
        const file = `step-${index + 1}/plan.md`;
        const previous = join(run.callerRoot, workspace, "plans/1", file);
        const assignment =
          revision === 2 && index < units.length && !run.stored.metadata.version.startsWith("16.")
            ? readFileSync(previous, "utf8")
            : `${title}\n${assignments[index]} visualMode=disabled, userApproval=false.\n`;
        if (inline) return assignment;
        paths.push(record(run.callerRoot, root + file, assignment));
        return `[${title}](${file})`;
      }),
    ];
    const overview = join(run.callerRoot, root, "plan.md");
    if (inline) record(run.callerRoot, root + "plan.md", plan.join("\n"));
    else addSection(overview, "Plan", plan.join("\n"));
    paths.push(overview);
    const revisedNode = inline ? "revise-plan-for-teleport" : "assemble-revised-plan";
    await step(revision === 1 ? "create-plan" : revisedNode, {
      plan_units: ordered,
      ...(revision === 2 && !inline
        ? {
            goal_summary: revisedGoal,
            progress_intake_outcome: "The owner added the migration example without release",
            progress_implementation_outcome: "CSV quoting is complete. The example is pending.",
            progress_tests_outcome: "Encoder assertions passed. Consumer verification is pending.",
            progress_review_outcome: "The encoder review remains valid",
            progress_checkpoint_outcome: "No commits authorized",
            progress_finalize_outcome: "Consumer verification and migration example pending",
          }
        : {}),
      progress_plan_outcome:
        "Plan r" + revision + " preserves exact outcomes and completed origins",
    });
    return paths;
  }

  async function reviewAndActivate(
    run: Run,
    step: Step,
    revision: number,
    version: "16" | "18" | "current" = "current",
  ) {
    const reviewPath = join(run.callerRoot, workspace, "plans", String(revision), "review.md");
    const verdict =
      "Review fixture: captured outcomes, explicit authority, policies and direct evidence are covered; completed origin is preserved and release effects excluded. No blockers. This durable fixture verdict exercises consumer behavior rather than claiming an independent agent judgment.\n";
    if (version === "current") {
      addSection(reviewPath, "Plan review", verdict);
      addSection(
        reviewPath,
        "Plan acceptance",
        `The lead accepts revision ${revision} under autonomous authority. The ordered assignments cover the agreed scope and exclude publication.`,
      );
      expect(readFileSync(reviewPath, "utf8")).toContain("Solution review fixture r" + revision);
    } else {
      record(dirname(reviewPath), basename(reviewPath), verdict);
    }
    await step("review-plan", {
      review_outcome: "pass",
      ...(version === "16"
        ? {}
        : { goal_summary: revision === 1 ? intake().goal_summary : revisedGoal }),
      ...(version === "current" ? { owner_review_required: false } : {}),
    });
    const resume = revision === 1 ? 1 : 2;
    const preparation = await step("activate-reviewed-plan", {
      current_step_index: resume,
      ...(version === "current" ? {} : { vcs_commits_authorized: false }),
      progress_plan_outcome:
        "Plan r" +
        revision +
        ": " +
        (revision === 1 ? "2" : "3") +
        " executable units — quoted CSV export, consumer verification" +
        (revision === 1 ? "" : ", authorized migration example"),
    });
    expect(
      (await run.repository.getExecution(run.executionId))?.globalContext.variables.completed_units,
    ).toBe(resume - 1);
    return { reviewPath, preparation };
  }

  async function checkFirstEncoder(
    run: Awaited<ReturnType<typeof capture>>,
    step: Step,
    version: "16" | "18" | "current",
  ) {
    const planPaths = await submitPlan(run, step, 1, version !== "current");
    const { reviewPath, preparation: presented } = await reviewAndActivate(run, step, 1, version);
    const unitRoot = workspace + "plans/1/step-1/";
    expect(presented).toContain("plans/1/plan.md");
    expect(presented.includes("plans/1/step-1/plan.md")).toBe(version === "current");
    const preparation = record(
      run.callerRoot,
      unitRoot + "implementation-preparation.md",
      "Native CSV quoting covers commas, quotes and line breaks. Direct assertions distinguish naive comma joining; an actual sample checks consumer output. The empty baseline and approved disabled visuals/no-approval/no-VCS policy remain valid.\n",
    );
    const proposal = await step("prepare-plan-unit-implementation", {
      preparation_outcome: "ready",
      visual_mode: "disabled",
      ...(version === "current" ? {} : { approval_required: false }),
    });
    if (version === "current") {
      await critique(
        run,
        step,
        proposal,
        unitRoot,
        "Keep quoting in the encoder so callers never have to escape punctuation themselves.",
      );
    }
    const productPath = record(
      run.callerRoot,
      "csv-project/export.mjs",
      [
        "export function csv(rows) {",
        '  return rows.map(row => row.map(value => /[",\\n]/.test(value)',
        '    ? \'"\' + value.replaceAll(\'"\', \'""\') + \'"\' : value).join(",")).join("\\n");',
        "}",
        'if (process.argv[2] === "sample") process.stdout.write(csv([["version","feature"],["v1.0","CSV, export"]]));',
        "",
      ].join("\n"),
    );
    const testPath = record(
      run.callerRoot,
      "csv-project/export.test.mjs",
      [
        'import assert from "node:assert/strict";',
        'import { csv } from "./export.mjs";',
        'assert.equal(csv([["a","b"]]), "a,b");',
        'assert.equal(csv([[\'a,b\', \'say "hi"\', \'line\\nbreak\', \'\']]), \'"a,b","say ""hi""","line\\nbreak",\');',
        "",
      ].join("\n"),
    );
    execFileSync(process.execPath, [testPath], { encoding: "utf8" });
    const sample = execFileSync(process.execPath, [productPath, "sample"], { encoding: "utf8" });
    expect(sample).toBe('version,feature\nv1.0,"CSV, export"');
    const reportPath = record(
      run.callerRoot,
      unitRoot + "unit-report.md",
      "Quoted CSV export implemented against the empty baseline. Consumer verification remains a later unit.\n",
    );
    const docPath = join(run.callerRoot, "csv-project/README.md");
    expect(existsSync(docPath)).toBe(false);
    await step("implement-plan-unit", {
      progress_implementation_outcome:
        "CSV quoting behavior and native assertions exist; README deferred",
    });
    execFileSync(process.execPath, [testPath], { encoding: "utf8" });
    await step("complete-plan-unit", {
      completion_outcome: "ready",
    });
    expect(existsSync(docPath)).toBe(false);
    execFileSync(process.execPath, ["--check", productPath], { encoding: "utf8" });
    return {
      unitRoot,
      reportPath,
      productPath,
      docPath,
      sample,
      sources: [
        run.requestPath,
        run.requirementsPath,
        run.processPath,
        run.baselinePath,
        run.contextPath,
        run.planningPath,
        ...planPaths,
        reviewPath,
        preparation,
        productPath,
        testPath,
        reportPath,
      ],
    };
  }

  const encoderCheck = "The encoder passed Node syntax and CSV quoting assertions.";
  const adequacyBasis =
    "The assertions distinguish naive joining from escaping quotes, commas and embedded newlines.";

  function addSection(reportPath: string, section: string, finding: string) {
    const report = readFileSync(reportPath, "utf8");
    record(dirname(reportPath), basename(reportPath), `${report}\n## ${section}\n${finding}\n`);
  }

  async function critique(
    run: Run,
    step: Step,
    proposal: string,
    unitRoot: string,
    assessment: string,
  ) {
    const preparation = unitRoot + "implementation-preparation.md";
    expect(proposal).toContain(unitRoot + "plan.md");
    addSection(join(run.callerRoot, preparation), "Design decision", assessment);
    const challenge = await step("design-plan-unit");
    expect(challenge).toContain(preparation);
    const answer = { decision: "ready", assessment };
    const implementation = await step("critique-plan-unit", answer);
    expect(implementation).toContain(unitRoot + "plan.md");
    expect(await run.repository.getExecution(run.executionId)).toMatchObject({
      currentNodeId: "implement-plan-unit",
      globalContext: { variables: { "critique-plan-unit": answer } },
    });
  }

  function csvReview(dod: "unit_dod" | "overall_dod", observation: string) {
    const pass = (basis: string) => ({ status: "pass", basis });
    const absent = (basis: string) => ({ status: "not_applicable", basis });
    return {
      review_reason: "none",
      coverage: {
        [dod]: pass(observation),
        obligations_and_exceptions: pass("Quoting verified locally, no publication"),
        use_and_failures: pass("Commas and newlines stay inside quoted cells"),
        joins_and_returns: pass("The native sample calls the encoder"),
        interface_and_first_use: pass("The README reproduces the sample"),
      },
      architecture: {
        ownership_and_boundaries: pass("Only the encoder escapes fields"),
        dependencies_and_cycles: pass("Native module without external dependencies"),
        contracts_and_consumers: pass("The consumer preserves the CSV header and row"),
        complexity_and_evolution: pass("A pure encoder accepts additional rows"),
        compatibility_data_and_recovery: absent("Fresh isolated project without stored data"),
        permissions_and_risks: pass("No VCS writes or deployment"),
      },
      verification: {
        tests_and_regressions: pass(adequacyBasis),
        current_evidence_and_limits: pass(observation),
        documentation: pass("README matches the native output"),
        consent_and_decisions: pass("Delegated local checks only"),
      },
    };
  }

  async function completeFirstUnit(
    run: Awaited<ReturnType<typeof capture>>,
    step: Step,
    earlier = false,
  ) {
    const { unitRoot, reportPath, productPath, docPath, sample, sources } = await checkFirstEncoder(
      run,
      step,
      earlier ? "16" : "current",
    );
    // In the 16.x runs the original records must still be available after recovery.
    function evidence(legacyFile: string, section: string, finding: string) {
      if (earlier) {
        sources.push(
          record(run.callerRoot, unitRoot + "iteration-1/" + legacyFile, finding + "\n"),
        );
      } else {
        addSection(reportPath, section, finding);
      }
    }
    evidence("cheap-validation.md", "Deterministic", encoderCheck);
    await step("validate-cheap", { issues_count: 0 });
    if (earlier) {
      sources.push(
        record(run.callerRoot, unitRoot + "iteration-1/test-adequacy-review.md", adequacyBasis),
      );
    } else {
      record(
        run.callerRoot,
        unitRoot + "unit-report.md",
        readFileSync(reportPath, "utf8") + adequacyBasis + "\n",
      );
    }
    await step("review-test-adequacy", { review_outcome: "pass" });
    // Historical runs finish their first unit on the original graph.
    if (earlier) {
      const architecture = record(
        run.callerRoot,
        unitRoot + "iteration-1/architecture-review.md",
        "A native pure encoder and separate consumer sample preserve the boundary of this isolated project; no duplicate runtime or publication mechanism.\n",
      );
      sources.push(architecture);
      await step("review-architecture", { review_outcome: "pass" });
    }
    expect(execFileSync(process.execPath, [productPath, "sample"], { encoding: "utf8" })).toBe(
      sample,
    );
    evidence(
      "runtime-validation.md",
      "Runtime",
      `The native encoder quoted the sample feature name:\n${sample}`,
    );
    await step("validate-runtime", { validation_outcome: "pass" });
    if (earlier) {
      evidence(
        "expensive-validation.md",
        "Broad",
        "The isolated encoder has no package build or integration suite.",
      );
      await step("validate-expensive", { validation_outcome: "not_applicable" });
    }
    expect(existsSync(docPath)).toBe(false);
    record(
      run.callerRoot,
      "csv-project/README.md",
      "CSV export quotes commas and line breaks and doubles embedded quotes. Native sample output:\n" +
        sample +
        "\nNo release or deployment is performed.\n",
    );
    expect(readFileSync(docPath, "utf8")).toContain(sample);
    await step("update-unit-documentation", { documentation_outcome: "ready" });
    if (!earlier) {
      addSection(
        reportPath,
        "Checkpoint",
        "Empty baseline. Encoder, tests and README held locally without commit authority.",
      );
      await step("checkpoint-plan-unit", { checkpoint_outcome: "completed" });
    }
    const completeness = record(
      run.callerRoot,
      unitRoot + (earlier ? "completeness-review.md" : "iteration-1/completeness-review.md"),
      "Review fixture reads the current encoder/tests/README, approved unit, producer report and current native evidence. The CSV outcome is complete; later consumer work remains separate. No blocker; no VCS authority. This record does not claim independent agent judgment.\n",
    );
    const beforeClosure = (await run.repository.getExecution(run.executionId))!;
    expect(beforeClosure.globalContext.variables.completed_units).toBe(0);
    if (!earlier) {
      addSection(
        reportPath,
        "Unit acceptance",
        "The lead accepts the encoder under autonomous authority. The native checks cover all requested quoting cases.",
      );
    }
    await step("review-unit-completeness", {
      review_outcome: "pass",
      unit_result_summary: "CSV export correctly quotes punctuation-containing values",
      ...(earlier ? {} : { approval_required: false, ...csvReview("unit_dod", encoderCheck) }),
    });
    const paused = (await run.repository.getExecution(run.executionId))!;
    expect(paused.currentNodeId).toBe("prepare-plan-unit-implementation");
    expect(paused.globalContext.variables).toMatchObject({
      current_step_index: 2,
      completed_units: 1,
      plan_revision: 1,
      ...(earlier
        ? { vcs_commits_authorized: false }
        : { progress_checkpoint_outcome: "No local commit authority was granted" }),
    });
    const preparation = paused.globalContext.variables["prepare-plan-unit-implementation"];
    expect(preparation).toMatchObject({ visual_mode: "disabled" });
    const review = paused.globalContext.variables["review-unit-completeness"];
    expect(earlier ? preparation : review).toHaveProperty("approval_required", false);
    expect(earlier ? review : preparation).not.toHaveProperty("approval_required");
    return snapshot([...sources, docPath, completeness]);
  }

  function authorizedChange(
    run: Awaited<ReturnType<typeof capture>>,
    completed: Map<string, string>,
  ) {
    const source = record(
      run.callerRoot,
      workspace + "sources/authorized-change.md",
      "Explicit later user authorization: also add a migration example using the CSV export. Completed unit1 remains valid; commits/publication/deployment stay unauthorized.\n",
    );
    record(
      run.callerRoot,
      workspace + "task-requirements.md",
      readFileSync(run.requestPath, "utf8") + readFileSync(source, "utf8"),
    );
    completed.delete(run.requirementsPath); // Canonical requirements legitimately incorporate the explicit later authorization.
    expect(readFileSync(run.requirementsPath, "utf8")).toContain(
      readFileSync(run.requestPath, "utf8"),
    );
    return snapshot([run.requirementsPath, source]);
  }

  async function beginReplan(
    run: Awaited<ReturnType<typeof capture>>,
    step: Step,
    completed: Map<string, string>,
    earlier: boolean,
  ) {
    const revisionAttempt = await run.repository.getCurrentExecutionAttempt(
      run.executionId,
      USER_ID,
    );
    const named = await rename(run.executionId, "Implement CSV export and a migration example");
    expect(
      (await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID))?.attemptId,
    ).toBe(revisionAttempt?.attemptId);
    retained(completed);
    const revision = await step("teleport-replan", {
      replan_rationale:
        "The user explicitly authorized a migration example. Completed CSV encoder unit1 remains valid at plan1/step1; retain consumer verification and add a new migration unit before any such mutation.",
      progress_plan_outcome:
        "Authorized migration example requires a new plan; completed CSV export stays valid",
    });
    if (!earlier) {
      expect(revision).toContain("plans/1/plan.md");
      expect(revision).toContain("plans/2/plan.md");
      await step("revise-plan-for-teleport", {
        progress_plan_outcome: "Add the authorized migration example after consumer verification",
      });
      expect(
        (await run.repository.getExecution(run.executionId))?.globalContext.variables,
      ).toMatchObject({
        plan_revision: 2,
        plan_units: units,
        completed_units: 1,
        goal_summary: intake().goal_summary,
      });
    }
    const planPaths = await submitPlan(run, step, 2, earlier);
    return { named, planPaths };
  }

  async function finishReplan(
    run: Awaited<ReturnType<typeof capture>>,
    step: Step,
    completed: Map<string, string>,
  ) {
    const { named } = await beginReplan(run, step, completed, false);
    const { preparation } = await reviewAndActivate(run, step, 2);
    const resumed = (await run.repository.getExecution(run.executionId))!;
    // Match the workspace path kept across recovery.
    const root = resumed.globalContext.variables.workspace_path + "/";
    expect(preparation).toContain(root + "plans/2/plan.md");
    expect(preparation).toContain(root + "plans/2/step-2/plan.md");
    expect(preparation).not.toContain("plans/1/step-2/plan.md");
    expect(readFileSync(join(run.callerRoot, root, "plans/2/step-2/plan.md"), "utf8")).toContain(
      units[1].title,
    );
    expect(resumed.executionId).toBe(run.executionId);
    expect(resumed.currentNodeId).toBe("prepare-plan-unit-implementation");
    expect(resumed.globalContext.variables).toMatchObject({
      current_step_index: 2,
      completed_units: 1,
      plan_revision: 2,
      previous_plan_revision: 1,
      goal_summary: revisedGoal,
    });
    expect(resumed.globalContext.variables.vcs_commits_authorized).toBe(
      run.stored.metadata.version.startsWith("16.") ? false : undefined,
    );
    expect((resumed.globalContext.variables.plan_units as unknown[])[0]).toEqual(units[0]);
    expect(resumed.taskIdentity).toEqual(named.taskIdentity);
    expect(readFileSync(join(run.callerRoot, workspace, "plans/2/plan.md"), "utf8")).toContain(
      "Accepted at plans/1/step-1/",
    );
    const accepted = readFileSync(
      join(run.callerRoot, workspace, "plans/2/step-1/plan.md"),
      "utf8",
    );
    const previous = join(run.callerRoot, workspace, "plans/1");
    const original =
      completed.get(join(previous, "step-1/plan.md")) ?? completed.get(join(previous, "plan.md"));
    expect(original).toContain(accepted);
    expect(accepted).toContain(units[0].title);
    retained(completed);
  }

  test("names intake before standards and preserves a genuinely completed native software unit through actual authorized replan", async () => {
    const run = await capture(currentGraph("software-development-flow"));
    expect(run.presentation).toContain("update-task-title");
    expect(run.presentation).toContain("metadataRevisions.taskIdentity");
    expect(run.presentation).toContain("expectedTaskIdentityRevision");
    const attempt = await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID);
    await rename(run.executionId, "Implement quoted CSV export");
    expect(
      (await run.repository.getCurrentExecutionAttempt(run.executionId, USER_ID))?.attemptId,
    ).toBe(attempt?.attemptId);
    const step = ordinaryStep(run);
    await step("capture-task-and-context", intake());
    const delivered = await run.deliverFiles();
    expect(delivered.get("standards/planning.md")).toBe(run.planningPath);
    expect(readFileSync(run.planningPath, "utf8")).toBe(
      currentGraph("software-development-flow").variableRegistry!.planning_standards.default,
    );
    expect(readFileSync(delivered.get("standards/assignment.md")!, "utf8")).toContain(
      "update-task-title",
    );
    await inspectProject(run, step);
    await baseline(run, step);
    const completed = await completeFirstUnit(run, step);
    const authorized = authorizedChange(run, completed);
    const replan = await run.advance(undefined, "teleport-replan");
    expect(replan).toContain("standards/assignment.md");
    await finishReplan(run, step, completed);
    retained(authorized);
  });

  async function continueBootstrap(old: WorkflowGraph) {
    const run = await capture(old);
    const step = ordinaryStep(run);
    await step("capture-task-and-context", intake(true));
    const paused = (await run.repository.getExecution(run.executionId))!;
    expect(paused.currentNodeId).toBe("materialize-development-standards");
    const captured = snapshot([
      run.requestPath,
      run.requirementsPath,
      run.processPath,
      run.baselinePath,
      run.contextPath,
    ]);
    const current = currentGraph("software-development-flow");
    await run.repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId: run.executionId });
    expect(diagnosis.success).toBe(true);
    expect(diagnosis.data).toMatchObject({
      continuable: false,
      causes: [{ kind: "continuation_changed", blocks: true, changed: ["node.files"] }],
    });
    const delivered = await run.deliverFiles();
    expect(readFileSync(delivered.get("standards/planning.md")!, "utf8")).toBe(
      current.variableRegistry!.planning_standards.default,
    );
    expect(readFileSync(delivered.get("standards/assignment.md")!, "utf8")).toContain(
      "update-task-title",
    );
    expect(paused.globalContext.variables.planning_standards).toBe(
      old.variableRegistry!.planning_standards.default,
    );
    expect(readFileSync(run.planningPath, "utf8")).not.toBe(
      paused.globalContext.variables.planning_standards,
    );
    const confirmed = await run.acknowledgeGuidance(paused);
    await expect(run.advance()).rejects.toThrow("ATTEMPT_STALE");
    expect(await run.repository.getExecution(run.executionId)).toEqual(confirmed);
    const recovery = await session({
      action: "recover",
      executionId: run.executionId,
      nodeId: "materialize-development-standards",
    });
    expect(recovery.data).toMatchObject({
      executionId: run.executionId,
      nodeId: "materialize-development-standards",
    });
    const { presentation } = recovery.data as { presentation: string };
    const next = recoveredStep(run, presentation);
    await next("materialize-development-standards");
    await next("inspect-project");
    const continued = (await run.repository.getExecution(run.executionId))!;
    expect(continued.executionId).toBe(paused.executionId);
    expect(continued.currentNodeId).toBe("assess-project-health");
    expect(continued.globalContext.variables.planning_standards).toBe(
      paused.globalContext.variables.planning_standards,
    );
    expect(continued.note).toBe(paused.note);
    const progress = await session({ action: "progress", executionId: run.executionId });
    expect(progress.success).toBe(true);
    expect(progress.data).toMatchObject({
      taskIdentity: null,
      taskTitle: "Software Development · working revision 1",
    });
    retained(captured);
  }

  test.each(["16.2.0", "16.3.11"])(
    "a %s bootstrap requires recovery after delivery changes and preserves the saved defaults",
    async (version) => {
      const old = earlierGraph(
        "software-development-flow",
        version === "16.2.0" ? undefined : version,
      );
      expect(old.metadata.version).toBe(version);
      await continueBootstrap(old);
    },
  );

  async function refreshStandards(
    run: Run,
    paused: WorkflowExecution,
    current: WorkflowGraph,
    completed: Map<string, string>,
  ) {
    retained(completed);
    const standards = run.stored.nodes.find(isMaterializeNode);
    if (!standards) throw new Error("Missing development standards");
    const changed: string[] = [];
    for (const { from, path } of standards.files) {
      if (!from) continue;
      // 18.0 supplied a standalone naming guide. Preserve the original on disk.
      if (from === "naming_standards") {
        completed.set(
          join(run.callerRoot, workspace, path),
          String(paused.globalContext.variables[from]),
        );
        continue;
      }
      const { value, previous } = await run.refreshGuide(
        join(run.callerRoot, workspace, path),
        from,
        current,
        completed,
      );
      expect(previous).toBe(paused.globalContext.variables[from]);
      if (value !== previous) changed.push(from);
    }
    await run.installAddedGuides(join(run.callerRoot, workspace), current, completed);
    expect(
      readFileSync(join(run.callerRoot, workspace, "standards/assignment.md"), "utf8"),
    ).toContain("update-task-title");
    expect(changed).toEqual(
      expect.arrayContaining([
        "planning_standards",
        "engineering_standards",
        "test_standards",
        "review_standards",
      ]),
    );
  }

  test("a paused 18.0.0 review restores the original check in the unit report and keeps its inline plan", async () => {
    const run = await capture(earlierGraph("software-development-flow", "18.0.0"));
    const { executionId, repository, notifications } = run;
    const step = ordinaryStep(run);
    await rename(executionId, "Implement quoted CSV export");
    await step("capture-task-and-context", intake());
    await run.deliverFiles();
    await run.advance();
    await baseline(run, step);
    const { unitRoot, reportPath, sources } = await checkFirstEncoder(run, step, "18");
    const checkPath = unitRoot + "iteration-1/cheap-validation.md";
    const check = record(run.callerRoot, checkPath, encoderCheck);
    const original = await step("validate-cheap", { issues_count: 0 });
    expect(original).toContain(checkPath);
    const nodeId = "review-test-adequacy";
    const paused = (await repository.getExecution(executionId))!;
    expect(paused.currentNodeId).toBe(nodeId);
    expect(paused.globalContext.variables["validate-cheap"]).not.toHaveProperty("observation");
    const files = snapshot([...sources, check]);
    const sent = [...notifications];
    const current = currentGraph("software-development-flow");
    await repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId });
    expect(diagnosis.data).toMatchObject({
      continuable: false,
      causes: [
        {
          kind: "continuation_changed",
          blocks: true,
          changed: expect.arrayContaining(["node.directive"]),
        },
      ],
    });
    await refreshStandards(run, paused, current, files);
    const confirmed = await run.acknowledgeGuidance(paused);
    const verdict = { review_outcome: "pass" };
    await expect(step(nodeId, verdict)).rejects.toThrow("ATTEMPT_STALE");
    expect(await repository.getExecution(executionId)).toEqual(confirmed);
    const recovery = await session({ action: "recover", executionId, nodeId });
    expect(recovery.data).toMatchObject({ executionId, nodeId, appliedVariables: [] });
    const { presentation } = recovery.data as { presentation: string };
    expect(attemptId(presentation)).not.toBe(attemptId(original));
    expect(presentation).toContain("Deterministic in " + unitRoot + "unit-report.md");
    expect(presentation).toContain("standards/plan-layout.md");
    expect(presentation).toContain("standards/retry.md");
    expect(presentation).toContain("standards/evidence.md");
    expect(presentation).not.toContain(GraphTemplateProcessor.UNDEFINED_PLACEHOLDER);
    const guidance = join(run.callerRoot, workspace, "standards");
    expect(readFileSync(join(guidance, "retry.md"), "utf8")).toContain(
      "Include the actual visit after a pause",
    );
    expect(readFileSync(join(guidance, "plan-layout.md"), "utf8")).toContain(
      "original unit section",
    );
    expect(existsSync(join(run.callerRoot, unitRoot, "plan.md"))).toBe(false);
    retained(files);
    expect(readFileSync(check, "utf8")).toBe(encoderCheck);
    const checkVisit = paused.visits?.find(({ nodeId }) => nodeId === "validate-cheap");
    expect(checkVisit).toBeDefined();
    const origin = `validate-cheap visit ${checkVisit!.seq}, unchanged encoder: ${checkPath}`;
    addSection(reportPath, "Deterministic", origin + "\n" + adequacyBasis);
    files.set(reportPath, readFileSync(reportPath, "utf8"));
    const submit = await response(run, nodeId, verdict);
    const resume = () =>
      run.engine.executor.executeStep(executionId, submit, undefined, {
        userId: USER_ID,
        attemptId: attemptId(presentation),
      });
    const next = await resume();
    expect(next).toContain(unitRoot + "unit-report.md");
    expect(readFileSync(reportPath, "utf8")).toContain(origin);
    expect(existsSync(join(run.callerRoot, unitRoot, "iteration-1/test-adequacy-review.md"))).toBe(
      false,
    );
    const continued = await repository.getExecution(executionId);
    expect(continued).toMatchObject({
      executionId,
      workflowVersion: "18.0.0",
      currentNodeId: "validate-runtime",
      taskIdentity: paused.taskIdentity,
      globalContext: {
        variables: {
          [nodeId]: verdict,
          "validate-cheap": paused.globalContext.variables["validate-cheap"],
        },
      },
    });
    expect(await resume()).toBe(next);
    expect(await repository.getExecution(executionId)).toEqual(continued);
    retained(files);
    expect(notifications).toEqual(sent);
  });

  test("a 16.3.11 replan with a stale goal blocks until recovery and a fresh review on the same execution", async () => {
    const run = await capture(earlierGraph("software-development-flow", "16.3.11"));
    const { executionId, repository, notifications } = run;
    await rename(executionId, "Implement quoted CSV export");
    const step = ordinaryStep(run);
    await step("capture-task-and-context", { ...intake(), workspace_path: workspace });
    await run.deliverFiles();
    await run.advance();
    await baseline(run, step);
    const completed = await completeFirstUnit(run, step, true);
    const authorized = authorizedChange(run, completed);
    await run.advance(undefined, "teleport-replan");
    const { named, planPaths } = await beginReplan(run, step, completed, true);
    const revisedPlan = snapshot(planPaths);
    const [draft] = planPaths;
    const originalDraft = readFileSync(draft, "utf8");
    const paused = (await repository.getExecution(executionId))!;
    expect(paused.currentNodeId).toBe("review-plan");
    expect(paused.globalContext.variables).toMatchObject({
      plan_revision: 2,
      plan_units: revisedUnits,
      goal_summary: intake().goal_summary,
      completed_units: 1,
    });
    expect(notifications).toEqual([expect.stringContaining("Goal: " + intake().goal_summary)]);
    const original = (await repository.getCurrentExecutionAttempt(executionId, USER_ID))!;
    const current = currentGraph("software-development-flow");
    await repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId });
    expect(diagnosis.success).toBe(true);
    expect(diagnosis.data).toMatchObject({
      continuable: false,
      causes: expect.arrayContaining([
        expect.objectContaining({
          kind: "continuation_changed",
          blocks: true,
          changed: expect.arrayContaining(["node.inputSchema"]),
          added: expect.arrayContaining(["registry.goal_summary"]),
        }),
      ]),
    });
    expect(await repository.getExecution(executionId)).toEqual(paused);
    await refreshStandards(run, paused, current, completed);
    const confirmed = await run.acknowledgeGuidance(paused);
    await expect(step("review-plan", { review_outcome: "pass" })).rejects.toThrow("ATTEMPT_STALE");
    expect(await repository.getExecution(executionId)).toEqual(confirmed);
    // The unreviewed inline draft predates solution review. Reassess this same revision
    // from the authorized scope change before grouping the work or approving the plan.
    expect(paused.globalContext.variables["teleport-replan"]).toMatchObject({
      replan_rationale: expect.stringContaining("authorized a migration example"),
    });
    expect(paused.globalContext.variables.revision_kind).toBeUndefined();
    const variableValues = { revision_kind: "replan" };
    const recovery = await session({
      action: "recover",
      executionId,
      nodeId: "map-plan-scope",
      variableValues,
    });
    expect(recovery.success).toBe(true);
    expect(recovery.data).toMatchObject({
      executionId,
      nodeId: "map-plan-scope",
      appliedVariables: ["revision_kind"],
    });
    const { presentation } = recovery.data as { presentation: string };
    expect(attemptId(presentation)).not.toBe(original.attemptId);
    expect(presentation).toContain("plans/2/plan.md");
    expect(presentation).not.toContain(GraphTemplateProcessor.UNDEFINED_PLACEHOLDER);
    expect(await repository.getExecutionAttempt(original.attemptId)).toMatchObject({
      state: "superseded",
      response: original.response,
    });
    const restored = (await repository.getExecution(executionId))!;
    expect(restored.globalContext).toEqual({
      ...confirmed.globalContext,
      variables: { ...confirmed.globalContext.variables, ...variableValues },
    });
    expect(restored.taskIdentity).toEqual(named.taskIdentity);
    retained(completed);
    retained(revisedPlan);
    const archive = record(dirname(draft), "16.3.11/plan.md", originalDraft);
    const next = recoveredStep(run, presentation);
    const split = await submitPlan(run, next, 2, false);
    for (const [index, unit] of revisedUnits.entries()) {
      const assignment = readFileSync(split[index], "utf8");
      expect(assignment).toContain(unit.title);
      expect(originalDraft).toContain(assignment);
    }
    const revisedFiles = snapshot(split);
    // Neither the revised goal nor the decision about owner review can replace the other.
    await next("review-plan", { review_outcome: "pass", owner_review_required: false });
    expect((await repository.getExecution(executionId))?.currentNodeId).toBe("review-plan");
    expect(notifications).toHaveLength(1);
    await next("review-plan", { review_outcome: "pass", goal_summary: revisedGoal });
    expect((await repository.getExecution(executionId))?.currentNodeId).toBe("review-plan");
    expect(notifications).toHaveLength(1);
    await reviewAndActivate(run, next, 2);
    expect(notifications).toHaveLength(2);
    expect(notifications[1]).toContain("Goal: " + revisedGoal);
    expect(notifications[1]).not.toContain(intake().goal_summary);
    const continued = (await repository.getExecution(executionId))!;
    expect(continued.executionId).toBe(paused.executionId);
    expect(continued.currentNodeId).toBe("prepare-plan-unit-implementation");
    expect(continued.globalContext.variables).toMatchObject({
      plan_revision: 2,
      current_step_index: 2,
      completed_units: 1,
      plan_units: revisedUnits,
      goal_summary: revisedGoal,
      vcs_commits_authorized: false,
    });
    retained(completed);
    retained(authorized);
    retained(revisedFiles);
    expect(readFileSync(archive, "utf8")).toBe(originalDraft);
  });

  const release = "Check permissions before publishing the reviewed CSV release";
  const followUp = "Tell the requester which CSV checks ran";
  const finalReview = workspace + "final-reviews/001/review.md";

  async function addReminder(executionId: string, reminderText: string, idempotencyKey: string) {
    const state = await inspect(executionId);
    const request = {
      action: "add-reminder" as const,
      executionId,
      reminderText,
      idempotencyKey,
      expectedRevision: state.revision,
      expectedRemindersRevision: state.metadataRevisions.reminders,
    };
    const result = await session(request);
    expect(result.success).toBe(true);
    const receipt = result.data as ReminderMutationResult;
    expect(receipt.reminder).toMatchObject({ text: reminderText, status: "active" });
    return { request, receipt };
  }

  async function reachCompletion(run: Awaited<ReturnType<typeof capture>>, step: Step) {
    await baseline(run, step);
    const completed = await completeFirstUnit(run, step);
    const planRoot = workspace + "plans/1/";
    const unitRoot = planRoot + "step-2/";
    const report = unitRoot + "unit-report.md";
    const iteration = unitRoot + "iteration-1/";
    record(
      run.callerRoot,
      unitRoot + "implementation-preparation.md",
      "Check the existing sample against the documented CSV contract.",
    );
    const proposal = await step("prepare-plan-unit-implementation", {
      preparation_outcome: "ready",
      visual_mode: "disabled",
    });
    await critique(
      run,
      step,
      proposal,
      unitRoot,
      "Use the real consumer sample because checking the encoder alone cannot show what users receive.",
    );
    const reportPath = record(
      run.callerRoot,
      report,
      "Consumer verification uses the native sample from unit 1.\n",
    );
    await step("implement-plan-unit");
    const sample = execFileSync(
      process.execPath,
      [join(run.callerRoot, "csv-project/export.mjs"), "sample"],
      { encoding: "utf8" },
    );
    expect(sample).toBe('version,feature\nv1.0,"CSV, export"');
    const focused = await step("complete-plan-unit", {
      completion_outcome: "ready",
    });
    expect(focused).toContain(unitRoot + "plan.md");
    expect(focused).toContain(report);
    const cheap = "The CSV consumer sample has the expected header and one quoted field.";
    addSection(reportPath, "Deterministic", cheap);
    const adequacy = await step("validate-cheap", { issues_count: 0 });
    expect(adequacy).toContain("Deterministic in " + report);
    expect(adequacy).not.toContain(planRoot + "step-1/unit-report.md");
    record(
      run.callerRoot,
      report,
      readFileSync(reportPath, "utf8") + "The exact row assertion detects a split feature cell.\n",
    );
    await step("review-test-adequacy", { review_outcome: "pass" });
    const runtime = `Running the sample produced the two CSV rows:\n${sample}`;
    addSection(reportPath, "Runtime", runtime);
    await step("validate-runtime", { validation_outcome: "pass" });
    await step("update-unit-documentation", { documentation_outcome: "ready" });
    addSection(
      reportPath,
      "Checkpoint",
      "Verification only. The sample and documentation are unchanged.",
    );
    const review = await step("checkpoint-plan-unit", {
      checkpoint_outcome: "completed",
      progress_checkpoint_outcome: "No project changes to commit",
    });
    expect(review).toContain(unitRoot);
    expect(review).toContain("Check Deterministic and Runtime against primary results");
    expect(review).toContain(iteration + "completeness-review.md");
    expect(review).not.toContain("architecture-review.md");
    const evidence = readFileSync(reportPath, "utf8");
    for (const finding of [cheap, runtime]) expect(evidence).toContain(finding);
    expect(evidence).not.toContain(encoderCheck);
    const verdict = record(
      run.callerRoot,
      iteration + "completeness-review.md",
      "The native sample uses the encoder without reimplementing quoting. Confirm README agreement with the observed sample. See " +
        report,
    );
    const checks = csvReview("unit_dod", cheap);
    await step("review-unit-completeness", {
      ...checks,
      review_outcome: "repair",
      review_reason: "evidence",
      verification: {
        ...checks.verification,
        documentation: { status: "fail", basis: "Missing comparison to the README" },
      },
    });
    const beforeRecovery = (await run.repository.getExecution(run.executionId))!;
    expect(beforeRecovery.globalContext.variables.completed_units).toBe(1);
    expect(readFileSync(join(run.callerRoot, "csv-project/README.md"), "utf8")).toContain(sample);
    const comparison = "The README contains the exact two rows observed at runtime.";
    record(run.callerRoot, iteration + "repair.md", comparison);
    addSection(reportPath, "Evidence", comparison);
    const repeated = await step("recover-review-evidence", { progress_review_outcome: comparison });
    expect(repeated).toContain(iteration + "completeness-review.md");
    addSection(verdict, "Confirmation", comparison);
    addSection(
      reportPath,
      "Unit acceptance",
      "The lead accepts the sample under autonomous authority. The consumer receives the feature as one field.",
    );
    await step("review-unit-completeness", {
      review_outcome: "pass",
      ...checks,
      unit_result_summary: "The consumer receives the quoted feature name",
      approval_required: false,
    });
    expect(readFileSync(join(run.callerRoot, "csv-project/README.md"), "utf8")).toContain(sample);
    const feature = planRoot + "feature-validation.md";
    record(
      run.callerRoot,
      feature,
      "There is no separate application or integration suite for this consumer. The documented CSV example matches the complete output from the encoder. See " +
        report,
    );
    const final = await step("validate-feature-wide", {
      validation_outcome: "pass",
    });
    expect(final).toContain(feature);
    const { variables } = (await run.repository.getExecution(run.executionId))!.globalContext;
    for (const id of ["validate-cheap", "validate-runtime", "validate-feature-wide"]) {
      expect(variables[id]).not.toHaveProperty("observation");
    }
    retained(completed);
    record(
      run.callerRoot,
      finalReview,
      "Review fixture for csv-project/export.mjs and export.test.mjs. Native assertions cover quoting and the local sample preserves the feature name. The encoder is independent of its consumer. No gaps or release authority.\n",
    );
    const reporting = await step("review-final-semantics", {
      review_outcome: "pass",
      ...csvReview(
        "overall_dod",
        "Both native assertions and the documented consumer sample passed",
      ),
      gaps_count: 0,
      review_file: finalReview,
    });
    expect(reporting).toContain(feature);
    expect(reporting).toContain(finalReview);
    record(
      run.callerRoot,
      workspace + "finalization.md",
      "The lead accepts the local CSV result under autonomous authority. The reviewed encoder and consumer agree with the documented sample. No release is authorized.\n",
    );
    await step("create-final-report", {
      final_disposition: "delegated",
      final_report_url: "https://moira.example/reports/csv-v1",
      outcome_summary: "CSV quoting and the consumer sample passed",
      limitations_summary: "The checks cover the local sample only",
    });
    return step("finalize-feature", {
      finalization_outcome: "pass",
      progress_finalize_outcome: "Local result verified without commit authority",
    });
  }

  async function reachStop(run: Run, step: Step) {
    record(
      run.callerRoot,
      workspace + "project-health.md",
      "The owner stopped work before planning because the required CSV fixtures are unavailable.\n",
    );
    await step("assess-project-health", {
      health_outcome: "external_blocker",
      blocker_summary: "The required CSV fixtures are unavailable",
    });
    return step("wait-for-health-state-change", { blocker_decision: "end_workflow" });
  }

  test.each([
    {
      terminal: "end",
      reach: reachCompletion,
      reconcile: "reconcile-completion",
      message: "Development finished",
      handoff: {
        technical_status: "passed",
        local_closure: "settled",
        checked_scope: "CSV quoting and the local consumer sample",
        next_owner: "Requester",
        handoff_summary: "The local sample passed without a commit and publication was withdrawn.",
        result_ref: finalReview,
      },
    },
    {
      terminal: "end-aborted",
      reach: reachStop,
      reconcile: "reconcile-stop",
      message: "Stopped",
      handoff: {
        technical_status: "stopped",
        local_closure: "aborted",
        checked_scope: "No CSV implementation verified",
        next_owner: "Requester",
        handoff_summary: "The owner stopped work before planning. CSV export remains open.",
        result_ref: workspace + "project-health.md",
      },
    },
  ])(
    "$terminal delivers only the live follow-up and replays its receipt without another notification",
    async ({ terminal, reach, reconcile, message, handoff }) => {
      const run = await capture(currentGraph("software-development-flow"));
      const { executionId, repository, notifications } = run;
      await rename(executionId, "Implement quoted CSV export");
      const publication = await addReminder(executionId, release, "release");
      const sibling = await addReminder(executionId, followUp, "checks");
      const step = ordinaryStep(run);
      await step("capture-task-and-context", intake());
      await run.deliverFiles();
      await inspectProject(run, step);
      const presentation = await reach(run, step);
      const input = await response(run, reconcile, {
        ...(terminal === "end" ? { handoff_outcome: "ready" } : {}),
        ...handoff,
        progress_finalize_outcome: handoff.handoff_summary,
      });
      const before = await inspect(executionId);
      const cancel = {
        action: "remove-reminder" as const,
        executionId,
        reminderId: publication.receipt.reminder.id,
        expectedRevision: before.revision,
      };
      const stale = await session({
        ...cancel,
        expectedRemindersRevision: publication.receipt.remindersRevision,
      });
      expect(stale.success).toBe(false);
      expect(stale.error).toContain("reminders changed");
      const fresh = await inspect(executionId);
      expect(fresh.metadataRevisions.reminders).toBe(sibling.receipt.remindersRevision);
      const removed = await session({
        ...cancel,
        expectedRevision: fresh.revision,
        expectedRemindersRevision: fresh.metadataRevisions.reminders,
      });
      expect(removed.success).toBe(true);
      const cancelled = removed.data as ReminderMutationResult;
      expect(cancelled.reminder).toMatchObject({
        id: publication.receipt.reminder.id,
        status: "cancelled",
        text: release,
      });
      // Collecting the old add request must not reinstate the original active receipt.
      const collected = await session(publication.request);
      expect(collected.success).toBe(true);
      expect(collected.data).toMatchObject({ ...cancelled, changed: false });
      const live = await session({ action: "reminders", executionId, reminderStatus: "active" });
      expect(live.data).toEqual({
        revision: fresh.revision,
        remindersRevision: cancelled.remindersRevision,
        reminders: [sibling.receipt.reminder],
      });
      const sentBefore = notifications.length;
      const receipt = await run.advance(input);
      expect(receipt).toContain("**NEXT REQUESTED ACTIONS**\n- " + followUp);
      expect(receipt).not.toContain(release);
      expect(notifications).toHaveLength(sentBefore + 1);
      expect(notifications.at(-1)).toContain(message);
      expect(notifications.at(-1)).toContain(handoff.handoff_summary);
      expect(notifications.at(-1)).not.toContain(release);
      const finished = (await repository.getExecution(executionId))!;
      expect(finished.status).toBe("completed");
      expect(finished.visits?.at(-1)?.nodeId).toBe(terminal);
      expect(finished.reminders).toEqual([cancelled.reminder, sibling.receipt.reminder]);
      expect((await inspect(executionId)).context).toMatchObject({
        variables: { [terminal]: { workspace_path: intake().workspace_path, ...handoff } },
      });
      const replay = await run.engine.executor.executeStep(executionId, input, undefined, {
        userId: USER_ID,
        attemptId: attemptId(presentation),
      });
      expect(replay).toBe(receipt);
      expect(notifications).toHaveLength(sentBefore + 1);
      expect(await repository.getExecution(executionId)).toEqual(finished);
    },
  );

  test("public recovery of a real16.2 completed-unit scope pause physically refreshes standards and resumes the preserved origin", async () => {
    const run = await capture(earlierGraph("software-development-flow"));
    await rename(run.executionId, "Implement quoted CSV export");
    const step = ordinaryStep(run);
    await step("capture-task-and-context", intake(true));
    await run.deliverFiles();
    expect(readFileSync(run.planningPath, "utf8")).not.toContain("update-task-title");
    await run.advance();
    await baseline(run, step);
    const completed = await completeFirstUnit(run, step, true);
    await run.advance(undefined, "teleport-replan");
    const paused = (await run.repository.getExecution(run.executionId))!;
    expect(paused.currentNodeId).toBe("teleport-replan");
    const current = currentGraph("software-development-flow");
    await run.repository.saveWorkflow({ ...current, id: run.stored.id }, USER_ID);
    const diagnosis = await session({ action: "diagnose", executionId: run.executionId });
    expect(diagnosis.success).toBe(true);
    expect(diagnosis.data).toMatchObject({ continuable: false });
    await refreshStandards(run, paused, current, completed);
    await run.acknowledgeGuidance(paused);
    const recovery = await session({
      action: "recover",
      executionId: run.executionId,
      nodeId: "materialize-development-standards",
    });
    expect(recovery.success).toBe(true);
    const recovered = recovery.data as {
      executionId: string;
      nodeId: string;
      presentation: string;
    };
    expect(recovered).toMatchObject({
      executionId: paused.executionId,
      nodeId: "materialize-development-standards",
    });
    expect((await run.repository.getExecution(run.executionId))?.currentNodeId).toBe(
      "materialize-development-standards",
    );
    retained(completed);
    const delivered = await run.deliverFiles();
    expect(delivered.get("standards/planning.md")).toBe(run.planningPath);
    expect(readFileSync(run.planningPath, "utf8")).toBe(
      current.variableRegistry!.planning_standards.default,
    );
    expect(readFileSync(delivered.get("standards/assignment.md")!, "utf8")).toContain(
      "update-task-title",
    );
    const restored = (await run.repository.getExecution(run.executionId))!;
    expect(restored.globalContext.variables.planning_standards).toBe(
      paused.globalContext.variables.planning_standards,
    );
    expect(restored.globalContext.variables).toMatchObject({
      current_step_index: 2,
      completed_units: 1,
      plan_revision: 1,
      vcs_commits_authorized: false,
    });
    expect(restored.taskIdentity).toEqual(paused.taskIdentity);
    expect(restored.note).toBe(paused.note);
    const recoveredNext = recoveredStep(run, recovered.presentation);
    await recoveredNext("materialize-development-standards");
    const health = await recoveredNext("inspect-project");
    expect(health).toContain("standards/evidence.md");
    // The existing baseline remains true; recovering delivery does not fabricate a fresh empty project.
    expect(existsSync(join(run.callerRoot, "csv-project/export.mjs"))).toBe(true);
    const planning = await recoveredNext("assess-project-health", { health_outcome: "pass" });
    const replan = await run.engine.executor.executeStep(
      run.executionId,
      undefined,
      "teleport-replan",
      { userId: USER_ID, attemptId: attemptId(planning) },
    );
    expect(replan).toContain("standards/assignment.md");
    const authorized = authorizedChange(run, completed);
    await finishReplan(run, recoveredStep(run, replan), completed);
    retained(authorized);
    retained(completed);
  });
});
