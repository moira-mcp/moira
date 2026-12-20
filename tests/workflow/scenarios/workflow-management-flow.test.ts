/** Behavioral scenarios for workflow-management-flow. */

import {
  blockStatuses,
  deriveProcess,
  GraphExecutionEngine,
  MaterializeHandler,
  type ExecutionVisit,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import {
  runScenario as runScenarioBase,
  type MockInput,
  type MockInputContext,
  type ScenarioResult,
  type TestScenario,
} from "../../helpers/scenario-runner.js";
import { catalogGraph } from "../../helpers/catalog-graphs.js";

const workflow = catalogGraph("workflow-management-flow");
const internalNodes = new Set(
  workflow.nodes
    .filter((node) => node.type === "condition" || node.type === "expression")
    .map((node) => node.id),
);

function useScenarioMaterializeGrant(engine: GraphExecutionEngine): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, MaterializeHandler> })
    .nodeHandlers;
  handlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "scenario-token" },
      () => "https://moira.example",
    ),
  );
}

const NO_EXTRA_SCOPE = { additional_edit_scope: "none" };
const APPROVED = { work_approved: "yes", delivery_predecided: false };
const NO_UPLOAD = { upload_confirmed: false, upload_method: "none", upload_success: "declined" };
const UPLOAD = { upload_confirmed: true, upload_method: "standard", upload_success: "pending" };
const NO_SYNC = { sync_authorized: false, repository_result: "not_requested" };
const SYNC = { sync_authorized: true, repository_result: "authorized" };
const CREATE_REQUEST = "Create a release checklist that checks each item before sign-off.";
const EDIT_REQUEST = "Check each release item before sign-off. Preserve the existing refusal path.";

function deliveryInputs(): Record<string, MockInput> {
  return {
    "user-final-review": APPROVED,
    "ask-upload": { ...NO_UPLOAD, ...NO_SYNC },
    "save-workflow-to-target": { upload_success: "yes" },
    "handle-upload-error": { error_action: "retry" },
    "sync-local-file": { repository_result: "synced" },
  };
}

function createInputs(name: string): Record<string, MockInput> {
  const workspace = `./moira-ws/workflow-management-flow-${name}-create`;
  return {
    "get-action-type": {
      action_type: "create",
      request_basis: CREATE_REQUEST,
      operating_mode: "interactive",
      workspace_path: workspace,
    },
    "gather-workflow-requirements": ({ directive }) => {
      expect(directive).toContain(CREATE_REQUEST);
      return { complexity_tier: "standard" };
    },
    "design-workflow-structure": {},
    "review-workflow-design": { design_review_outcome: "pass" },
    "fix-create-design": {
      repair_outcome: "changed",
      root_cause_class: "design contract defect",
      changed_knowledge: "The design contract now distinguishes the required behavior",
    },
    "reassess-design-contract": NO_EXTRA_SCOPE,
    "approve-structure": { structure_approved: "yes" },
    "create-workflow-json": { workflow_artifact_path: `${workspace}/workflow.json` },
    "review-workflow-quality": { quality_review_outcome: "pass" },
    "fix-quality-issues": {
      repair_outcome: "changed",
      root_cause_class: "workflow artifact defect",
      changed_knowledge: "The relevant workflow behavior changed and was structurally validated",
    },
    "revise-create-requirements": {},
    ...deliveryInputs(),
  };
}

function editInputs(name: string, localPath = `workflows/${name}.json`): Record<string, MockInput> {
  const workspace = `./moira-ws/workflow-management-flow-${name}-edit`;
  return {
    "get-action-type": {
      action_type: "edit",
      request_basis: EDIT_REQUEST,
      workflow_identity: name,
      offline_mode: false,
      operating_mode: "interactive",
      workspace_path: workspace,
    },
    "prepare-edit-workflow": ({ directive }) => {
      expect(directive).toContain(EDIT_REQUEST);
      return {
        local_workflow_path: localPath,
        workflow_artifact_path: `${workspace}/workflow.json`,
        escalation_reason: "",
      };
    },
    "gather-edit-requirements": ({ directive }) => {
      expect(directive).toContain(EDIT_REQUEST);
      return { recorded_tier: "none", complexity_tier: "standard", audit_predecided: false };
    },
    "ask-full-antipattern-audit": { full_antipattern_audit: "no" },
    "audit-complete-workflow": { additional_edit_scope: "none" },
    "create-edit-plan": {},
    "review-workflow-design": { design_review_outcome: "pass" },
    "reassess-design-contract": NO_EXTRA_SCOPE,
    "present-edit-plan": { plan_approval: "yes" },
    "revise-edit-plan": NO_EXTRA_SCOPE,
    "apply-workflow-changes": {},
    "review-workflow-quality": { quality_review_outcome: "pass" },
    "fix-quality-issues": {
      repair_outcome: "changed",
      root_cause_class: "workflow artifact defect",
      changed_knowledge: "The relevant workflow behavior changed and was structurally validated",
    },
    "revise-edit-requirements": NO_EXTRA_SCOPE,
    ...deliveryInputs(),
  };
}

function progressOutputsFor(
  workflow: WorkflowGraph,
  nodeId: string,
  input: Record<string, unknown>,
): Record<string, string> {
  if (["approve-structure", "present-edit-plan"].includes(nodeId)) return {};
  const node = workflow.nodes.find((candidate) => candidate.id === nodeId) as
    { progressNodeId?: string; inputSchema?: { globalInputs?: string[] } } | undefined;
  const globals = node?.inputSchema?.globalInputs ?? [];
  const ownOutcome = node?.progressNodeId ? `progress_${node.progressNodeId}_outcome` : null;
  return Object.fromEntries(
    globals
      .filter((name) => name.startsWith("progress_"))
      .map((name) => {
        if (name !== ownOutcome) return [name, `Pending — invalidated by ${nodeId}`];
        if (nodeId === "ask-upload") {
          return [
            name,
            input.upload_confirmed
              ? "Approved workflow is authorized for server upload"
              : "Server upload is not authorized; local result remains accepted",
          ];
        }
        if (nodeId === "save-workflow-to-target" || nodeId === "reconcile-upload") {
          return [name, `Server upload outcome: ${String(input.upload_success)}`];
        }
        if (nodeId === "handle-upload-error") {
          return [name, `Upload recovery selected: ${String(input.error_action)}`];
        }
        if (nodeId === "sync-local-file") {
          return [name, `Repository synchronization: ${String(input.repository_result)}`];
        }
        if (nodeId === "user-final-review") {
          return [
            name,
            input.work_approved === "yes"
              ? "Final workflow approved; delivery decision pending"
              : "Final workflow rejected; requirements revision required",
          ];
        }
        return [name, `${node?.progressNodeId ?? "workflow"}: ${nodeId} result accepted`];
      }),
  );
}

/** The plan list the plan writers return: the stages of a new workflow or the changes of an edit. */
const PLANNED_CHANGES = [{ title: "Capture the request" }, { title: "Check the result" }];
const PLAN_WRITERS = new Set([
  "gather-workflow-requirements",
  "gather-edit-requirements",
  "revise-create-requirements",
  "revise-edit-requirements",
  "reassess-design-contract",
  "design-workflow-structure",
  "create-edit-plan",
  "revise-edit-plan",
  "fix-create-design",
  "teleport-revise-process",
]);
const DECISIONS = new Set(["ask-full-antipattern-audit", "ask-upload", "handle-upload-error"]);

/** The fields a step writes for the person reading its notifications (the note, the plan list,
 * decision reasons, the result's name and version, an upload failure). */
function readerOutputsFor(nodeId: string, input: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(nodeId === "get-action-type" ? { execution_note: "Build the release checklist" } : {}),
    ...(nodeId === "teleport-revise-process" ? { light_repair_pending: "" } : {}),
    ...(nodeId === "teleport-revise-process" || nodeId === "reassess-design-contract"
      ? { revision_base: "current" }
      : {}),
    ...(PLAN_WRITERS.has(nodeId) && input.repair_outcome !== "reassess"
      ? { planned_changes: PLANNED_CHANGES }
      : {}),
    ...(DECISIONS.has(nodeId) ? { decision_summary: "Decided on the evidence at hand" } : {}),
    ...(nodeId === "ask-upload"
      ? {
          workflow_name: "Release checklist",
          workflow_version: "1.0.0",
          delivery_ref: "delivery/decision.md",
        }
      : {}),
    ...((nodeId === "save-workflow-to-target" || nodeId === "reconcile-upload") &&
    input.upload_success === "no"
      ? { failure_summary: "The server refused the upload" }
      : {}),
  };
}

function withOutputs(
  workflow: WorkflowGraph,
  nodeId: string,
  item: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...progressOutputsFor(workflow, nodeId, item),
    ...readerOutputsFor(nodeId, item),
    ...item,
  };
}

function addProgressOutputs(workflow: WorkflowGraph, nodeId: string, input: MockInput): MockInput {
  if (Array.isArray(input)) {
    return input.map((item) => withOutputs(workflow, nodeId, item));
  }
  if (typeof input === "function") {
    return (context: MockInputContext) => withOutputs(workflow, nodeId, input(context));
  }
  return withOutputs(workflow, nodeId, input);
}

async function runScenario(
  workflow: WorkflowGraph,
  testScenario: TestScenario,
  options?: Parameters<typeof runScenarioBase>[2],
): ReturnType<typeof runScenarioBase> {
  return runScenarioBase(
    workflow,
    {
      ...testScenario,
      mockInputs: Object.fromEntries(
        Object.entries(testScenario.mockInputs).map(([nodeId, input]) => [
          nodeId,
          addProgressOutputs(workflow, nodeId, input),
        ]),
      ),
    },
    options,
  );
}

/** Same run as the interactive helpers, but with the mode that routes around the approval gates. */
function autonomous(inputs: Record<string, MockInput>): Record<string, MockInput> {
  const entry = inputs["get-action-type"] as Record<string, unknown>;
  return {
    ...inputs,
    "get-action-type": { ...entry, operating_mode: "autonomous" },
    "report-final-result": {},
  };
}

function scenario(
  name: string,
  mockInputs: Record<string, MockInput>,
  reaches: string[] = [],
  avoids: string[] = [],
  options: Pick<TestScenario, "teleportAfter"> & { contextContains?: Record<string, unknown> } = {},
): TestScenario {
  const { contextContains, ...rest } = options;
  return {
    name,
    mockInputs,
    ...rest,
    expect: { status: "completed", reaches, avoids, maxSteps: 120, contextContains },
  };
}

/** A create run at the simple level: requirements go straight to the build and the light review. */
function simpleInputs(name: string): Record<string, MockInput> {
  return {
    ...createInputs(name),
    "gather-workflow-requirements": { complexity_tier: "simple" },
    "review-workflow-minimum": { light_repair_pending: "", light_review_outcome: "pass" },
    "fix-light-review-findings": { repair_outcome: "changed", light_repair_pending: "yes" },
  };
}

/** An edit run at the simple level: requirements go straight to the change and the light review. */
function simpleEditInputs(name: string): Record<string, MockInput> {
  return {
    ...editInputs(name),
    "gather-edit-requirements": {
      recorded_tier: "simple",
      complexity_tier: "simple",
      audit_predecided: false,
    },
    "review-workflow-minimum": { light_repair_pending: "", light_review_outcome: "pass" },
    "fix-light-review-findings": { repair_outcome: "changed", light_repair_pending: "yes" },
  };
}

/** The planning responsibilities the simple level skips on edit. */
const EDIT_PLAN_PATH = [
  "ask-full-antipattern-audit",
  "audit-complete-workflow",
  "create-edit-plan",
  "present-edit-plan",
];

/** A person's explicit request for a simpler process, as the lowering gates record it. */
const LOWER_TO_SIMPLE = {
  lowering_request: "Please keep this simple, just the steps in order",
  complexity_tier: "simple",
  escalation_reason: "",
};

const FIRST_CLAIM = "Declining marks the release ready despite the owner's rule.";
const DECLINE_TRACE = "A trace shows a decline with a blank reason marking the release ready.";
const DISPUTED_REASON = "I declined with a reason and the release stayed unready.";
const CURRENT_TRACE =
  "The trace came from the previous build. The current decline route skips the ready step.";
const DISPUTE_RESOLUTION =
  "Withdrawn. On this build I declined with a blank reason and the release stayed unready.";
const WRONG_TARGET = "workflows/archived-checklist.json";
const CORRECT_TARGET = "workflows/current-checklist.json";
const CORRECT_ARTIFACT = "./moira-ws/workflow-management-flow-correct-source-edit/workflow.json";
const replacementSources = [
  {
    local_workflow_path: WRONG_TARGET,
    workflow_artifact_path: "./moira-ws/workflow-management-flow-correct-source-edit/archived.json",
    escalation_reason: "",
  },
  {
    local_workflow_path: CORRECT_TARGET,
    workflow_artifact_path: CORRECT_ARTIFACT,
    escalation_reason: "",
  },
];
const OLD_ESCALATION = "The archived checklist requires a second approval loop";

/** The design responsibilities the simple level skips on create. */
const DESIGN_PATH = ["design-workflow-structure", "review-workflow-design", "approve-structure"];

function routeVisits(result: ScenarioResult): string[] {
  return result.visitedNodes.filter(
    (node, index, visits) => index === 0 || node !== visits[index - 1],
  );
}

function visibleRoute(result: ScenarioResult): string[] {
  return routeVisits(result).filter((id) => !internalNodes.has(id));
}

// The runner jumps from an open wait, before the paused directive has supplied its answer.
const earlyRevisions: Array<{
  pause: string;
  visitNumber?: number;
  inputs: Record<string, MockInput>;
  resume: string[];
}> = [
  {
    pause: "prepare-edit-workflow",
    inputs: editInputs("source-missing"),
    resume: ["prepare-edit-workflow", "gather-edit-requirements"],
  },
  {
    pause: "gather-workflow-requirements",
    inputs: createInputs("create-requirements-missing"),
    resume: ["gather-workflow-requirements", "design-workflow-structure"],
  },
  {
    pause: "gather-edit-requirements",
    inputs: editInputs("edit-requirements-missing"),
    resume: ["gather-edit-requirements", "notify-audit-question"],
  },
  {
    pause: "gather-edit-requirements",
    // The first wait and its answer are two visits. Interrupt the wait for the new source.
    visitNumber: 3,
    inputs: {
      ...editInputs("correct-source"),
      "prepare-edit-workflow": replacementSources,
      "gather-edit-requirements": [
        { recorded_tier: "standard", complexity_tier: "standard", audit_predecided: false },
        { recorded_tier: "complex", complexity_tier: "complex", audit_predecided: false },
      ],
      "review-workflow-design": [
        { design_review_outcome: "replan" },
        { design_review_outcome: "pass" },
      ],
      "reassess-design-contract": ({ variables }) => {
        expect(variables["ask-full-antipattern-audit"]).toMatchObject({
          full_antipattern_audit: "no",
        });
        return { ...NO_EXTRA_SCOPE, revision_base: "source" };
      },
      "audit-complete-workflow": ({ variables }) => {
        expect(variables).toMatchObject({
          local_workflow_path: CORRECT_TARGET,
          complexity_tier: "complex",
        });
        return NO_EXTRA_SCOPE;
      },
    },
    resume: ["gather-edit-requirements", "audit-complete-workflow", "create-edit-plan"],
  },
  {
    pause: "ask-full-antipattern-audit",
    inputs: editInputs("audit-undecided"),
    resume: ["notify-audit-question", "ask-full-antipattern-audit", "create-edit-plan"],
  },
  {
    pause: "ask-full-antipattern-audit",
    inputs: autonomous(editInputs("autonomous-undecided")),
    resume: ["ask-full-antipattern-audit", "notify-audit-skipped", "create-edit-plan"],
  },
  {
    pause: "ask-full-antipattern-audit",
    inputs: {
      ...editInputs("audit-predecided"),
      "gather-edit-requirements": {
        recorded_tier: "standard",
        complexity_tier: "standard",
        audit_predecided: true,
      },
    },
    resume: ["ask-full-antipattern-audit", "create-edit-plan"],
  },
  {
    pause: "audit-complete-workflow",
    inputs: {
      ...editInputs("audit-consented"),
      "ask-full-antipattern-audit": { full_antipattern_audit: "yes" },
    },
    resume: ["audit-complete-workflow", "create-edit-plan"],
  },
  {
    pause: "audit-complete-workflow",
    inputs: {
      ...editInputs("audit-mandatory"),
      "gather-edit-requirements": {
        recorded_tier: "complex",
        complexity_tier: "complex",
        audit_predecided: false,
      },
    },
    resume: ["audit-complete-workflow", "create-edit-plan"],
  },
];

const withdrawalRoutes = [
  "revise-edit-plan",
  "revise-edit-requirements",
  "reassess-design-contract",
  "teleport-revise-process",
];

function withdrawalScenario(owner: string): TestScenario {
  const kept = "Check the release date";
  const withdrawn = "Add the release notes";
  const both = {
    additional_edit_scope: `${kept}. ${withdrawn}`,
    planned_changes: [{ title: kept }, { title: withdrawn }],
  };
  const remaining = { additional_edit_scope: kept, planned_changes: [{ title: kept }] };
  const triggers: Record<string, Record<string, MockInput>> = {
    "revise-edit-plan": {
      "present-edit-plan": [
        { plan_approval: "no", user_feedback: "Drop the release notes" },
        { plan_approval: "yes" },
      ],
    },
    "revise-edit-requirements": {
      "user-final-review": ({ variables, visitCount }) => {
        expect(variables).toMatchObject(
          visitCount === 0 ? { ...both, planned_done: 2 } : { ...remaining, planned_done: 1 },
        );
        return visitCount === 0
          ? { work_approved: "no", final_feedback: "Drop the release notes" }
          : APPROVED;
      },
    },
    "reassess-design-contract": {
      "review-workflow-quality": [
        { quality_review_outcome: "replan" },
        { quality_review_outcome: "pass" },
      ],
    },
  };
  return scenario(
    `withdraw one audit item at ${owner}`,
    {
      ...editInputs(owner),
      "gather-edit-requirements": {
        recorded_tier: "standard",
        complexity_tier: "standard",
        audit_predecided: false,
        planned_changes: both.planned_changes,
      },
      "ask-full-antipattern-audit": { full_antipattern_audit: "yes" },
      "audit-complete-workflow": { additional_edit_scope: both.additional_edit_scope },
      "create-edit-plan": ({ variables, directive, visitCount }) => {
        const current = visitCount === 0 ? both : remaining;
        expect(variables).toMatchObject({ ...current, planned_done: 0 });
        expect(directive).toContain(current.additional_edit_scope);
        expect(directive?.includes(withdrawn)).toBe(visitCount === 0);
        return { planned_changes: current.planned_changes };
      },
      ...triggers[owner],
      [owner]: ({ variables }: MockInputContext) => {
        expect(variables).toMatchObject({
          ...both,
          planned_done:
            owner === "revise-edit-plan" || owner === "revise-edit-requirements" ? 0 : 2,
        });
        return remaining;
      },
      "apply-workflow-changes": ({ variables, visitCount }) => {
        const current = owner === "revise-edit-plan" || visitCount > 0 ? remaining : both;
        expect(variables).toMatchObject({ ...current, planned_done: 0 });
        return {};
      },
    },
    ["audit-complete-workflow", owner, "apply-workflow-changes", "end"],
    [],
    {
      teleportAfter:
        owner === "teleport-revise-process"
          ? { afterNode: "review-workflow-quality", teleportTo: owner }
          : undefined,
      contextContains: { ...remaining, planned_done: 1 },
    },
  );
}

const earlyScenarios = earlyRevisions.map(({ pause, visitNumber, inputs, resume }) =>
  scenario(
    `revise at ${pause} and resume via ${resume.join(" → ")}`,
    { ...inputs, "teleport-revise-process": NO_EXTRA_SCOPE },
    ["teleport-revise-process", ...resume, "end"],
    [],
    { teleportAfter: { afterNode: pause, visitNumber, teleportTo: "teleport-revise-process" } },
  ),
);

// These controlled answers exercise the route and the caller's terminal projection.
// No request is sent to a server and no repository file is written.
const deliveryCases = [
  {
    item: scenario(
      "knowing the project path authorizes neither operation",
      editInputs("checklist"),
      ["end"],
      ["save-workflow-to-target", "sync-local-file"],
    ),
    outcome: { ...NO_UPLOAD, ...NO_SYNC },
  },
  {
    item: scenario(
      "a predecided server refusal still permits the authorized project update",
      {
        ...editInputs("checklist"),
        "user-final-review": { work_approved: "yes", delivery_predecided: true },
        "ask-upload": { ...NO_UPLOAD, ...SYNC },
      },
      ["ask-upload", "sync-local-file", "end"],
      ["notify-upload-question", "save-workflow-to-target"],
    ),
    outcome: { ...NO_UPLOAD, sync_authorized: true, repository_result: "synced" },
  },
  ...[true, false].map((sync) => ({
    item: scenario(
      `cancel after a refusal with project authorization ${sync}`,
      {
        ...editInputs("checklist"),
        "ask-upload": { ...UPLOAD, ...(sync ? SYNC : NO_SYNC) },
        "save-workflow-to-target": { upload_success: "no", upload_error: "Unauthorized" },
        "handle-upload-error": { error_action: "cancel", repository_result: "cancelled" },
      },
      ["notify-cancelled", "end-cancelled"],
      ["notify-finished", "sync-local-file", "end"],
    ),
    outcome: {
      ...UPLOAD,
      upload_success: "no",
      sync_authorized: sync,
      repository_result: "cancelled",
    },
  })),
  ...["failed", "unknown", "withheld"].map((project) => ({
    item: scenario(
      `a confirmed upload survives project status ${project}`,
      {
        ...editInputs("checklist"),
        "ask-upload": { ...UPLOAD, ...SYNC },
        "sync-local-file": { repository_result: project },
      },
      ["save-workflow-to-target", "sync-local-file", "end"],
    ),
    outcome: {
      ...UPLOAD,
      upload_success: "yes",
      sync_authorized: true,
      repository_result: project,
    },
  })),
  ...["yes", "unknown"].map((confirmation) => ({
    item: scenario(
      `after losing the reply, reconciliation returns ${confirmation} without a second save`,
      {
        ...(confirmation === "unknown"
          ? autonomous(editInputs("checklist"))
          : editInputs("checklist")),
        "ask-upload": { ...UPLOAD, ...SYNC },
        "save-workflow-to-target": { upload_success: "unknown" },
        "reconcile-upload": { upload_success: confirmation },
      },
      ["reconcile-upload", "sync-local-file", "end"],
      ["notify-upload-error", "handle-upload-error"],
    ),
    outcome: {
      ...UPLOAD,
      upload_success: confirmation,
      sync_authorized: true,
      repository_result: "synced",
    },
  })),
];

const initialFailure = {
  upload_success: "no",
  upload_error: "HTTP 503 during maintenance",
  failure_summary: "The service is temporarily unavailable",
};
const confirmedFailure = {
  upload_success: "no",
  upload_error: "HTTP 409 for a newer revision",
  failure_summary: "Someone saved a newer revision",
};

const withdrawnSaves = ["withheld", "retry_withheld"].map((outcome) => {
  const retry = outcome === "retry_withheld";
  const withdrawal = { upload_confirmed: false, upload_success: outcome };
  const item = scenario(
    `server permission withdrawn before the ${retry ? "retry" : "first save"}`,
    {
      ...editInputs("checklist"),
      "ask-upload": { ...UPLOAD, ...(retry ? NO_SYNC : SYNC) },
      "save-workflow-to-target": retry ? [initialFailure, withdrawal] : withdrawal,
      "sync-local-file": ({ variables, directive }) => {
        expect(variables).toMatchObject({ ...withdrawal, ...SYNC });
        expect(directive).toContain(`server outcome (${outcome})`);
        return { repository_result: "synced" };
      },
    },
    ["save-workflow-to-target", "notify-finished", "end"],
    ["reconcile-upload", ...(retry ? ["sync-local-file"] : ["handle-upload-error"])],
  );
  return { item, retry, withdrawal };
});

function reconciledRefusal(mode: "interactive" | "autonomous") {
  const inputs = editInputs("checklist");
  return scenario(
    `${mode} recovery sees the fresh refusal after a lost reply`,
    {
      ...(mode === "autonomous" ? autonomous(inputs) : inputs),
      "ask-upload": { ...UPLOAD, ...NO_SYNC },
      "save-workflow-to-target": [initialFailure, { upload_success: "unknown" }],
      "reconcile-upload": confirmedFailure,
      "handle-upload-error": ({ variables, directive, visitCount }) => {
        const cause = [initialFailure, confirmedFailure][visitCount];
        expect(variables).toMatchObject(cause);
        expect(directive).toContain(cause.upload_error);
        return { error_action: visitCount === 0 ? "retry" : "skip" };
      },
    },
    ["reconcile-upload", "handle-upload-error", "end"],
    mode === "autonomous" ? ["notify-upload-error"] : [],
    { contextContains: confirmedFailure },
  );
}

const changedAuditChoices = [
  { before: "no", after: "yes" },
  { before: "yes", after: "no" },
].map(({ before, after }) =>
  scenario(
    `a standard edit changes its audit decision from ${before} to ${after}`,
    {
      ...editInputs("audit-choice"),
      "ask-full-antipattern-audit": [
        { full_antipattern_audit: before },
        { full_antipattern_audit: after },
      ],
      "audit-complete-workflow": { additional_edit_scope: "Verify the release window" },
      "teleport-revise-process": {
        ...NO_EXTRA_SCOPE,
        revision_base: "audit",
        audit_predecided: true,
      },
      "create-edit-plan": ({ variables, directive, visitCount }) => {
        const choice = [before, after][visitCount];
        expect(variables["ask-full-antipattern-audit"]).toMatchObject({
          full_antipattern_audit: choice,
        });
        expect(directive?.includes("Verify the release window")).toBe(choice === "yes");
        return {};
      },
    },
    ["teleport-revise-process", "audit-complete-workflow", "end"],
    [],
    {
      teleportAfter: {
        afterNode: "review-workflow-quality",
        teleportTo: "teleport-revise-process",
      },
    },
  ),
);

const lateAuditRequest = "Please audit the whole workflow before revising the release checklist.";
const lateAudit = scenario(
  "a full audit requested at final review reopens the level decision on the same source",
  {
    ...simpleEditInputs("late-audit"),
    "gather-edit-requirements": [
      { recorded_tier: "simple", complexity_tier: "simple", audit_predecided: false },
      { recorded_tier: "simple", complexity_tier: "standard", audit_predecided: true },
    ],
    "user-final-review": [{ work_approved: "no", final_feedback: lateAuditRequest }, APPROVED],
    "teleport-revise-process": ({ variables }) => {
      expect(variables["user-final-review"]).toMatchObject({ final_feedback: lateAuditRequest });
      expect(variables.complexity_tier).toBe("simple");
      return { ...NO_EXTRA_SCOPE, revision_base: "audit", audit_predecided: true };
    },
    "ask-full-antipattern-audit": ({ variables }) => {
      expect(variables).toMatchObject({ complexity_tier: "standard", audit_predecided: true });
      return { full_antipattern_audit: "yes", decision_summary: lateAuditRequest };
    },
    "audit-complete-workflow": ({ directive }) => {
      expect(directive).toContain(
        "./moira-ws/workflow-management-flow-late-audit-edit/workflow.json",
      );
      expect(directive).toContain("The selected full audit covers the whole workflow.");
      return NO_EXTRA_SCOPE;
    },
  },
  ["review-workflow-minimum", "teleport-revise-process", "review-workflow-quality", "end"],
  ["notify-audit-question", "notify-audit-chosen", "fix-light-review-findings"],
  {
    teleportAfter: { afterNode: "revise-edit-requirements", teleportTo: "teleport-revise-process" },
    contextContains: {
      complexity_tier: "standard",
      local_workflow_path: "workflows/late-audit.json",
    },
  },
);

const scenarios: TestScenario[] = [
  ...earlyScenarios,
  lateAudit,
  ...changedAuditChoices,
  ...withdrawalRoutes.map(withdrawalScenario),
  ...deliveryCases.map(({ item }) => item),
  ...withdrawnSaves.map(({ item }) => item),
  reconciledRefusal("interactive"),
  reconciledRefusal("autonomous"),
  scenario(
    "simple create, interactive: build, light review and final review without design",
    simpleInputs("simple-interactive"),
    [
      "gather-workflow-requirements",
      "create-workflow-json",
      "review-workflow-minimum",
      "user-final-review",
      "end",
    ],
    [...DESIGN_PATH, "review-workflow-quality"],
    { contextContains: { complexity_tier: "simple" } },
  ),
  scenario(
    "simple create, autonomous: the light review leads to the final report",
    {
      ...autonomous(simpleInputs("simple-autonomous")),
      "review-workflow-minimum": ({ directive, variables }) => {
        expect(directive).toContain(`${variables.workspace_path}/reference/review.md`);
        expect(directive).toContain("waiting.md");
        expect(directive).not.toMatch(/\b(?:state|handoffs|evidence)\.md\b/u);
        return { light_repair_pending: "", light_review_outcome: "pass" };
      },
      "report-final-result": ({ directive, variables }) => {
        expect(directive).toContain(`${variables.workspace_path}/reference/reporting.md`);
        expect(directive).toContain(variables.workflow_artifact_path);
        return {};
      },
    },
    ["create-workflow-json", "review-workflow-minimum", "report-final-result", "end"],
    [...DESIGN_PATH, "user-final-review", "review-workflow-quality"],
    { contextContains: { complexity_tier: "simple" } },
  ),
  scenario(
    "complex create runs structure design, design review and approval",
    {
      ...createInputs("complex-create"),
      "gather-workflow-requirements": { complexity_tier: "complex" },
    },
    [...DESIGN_PATH, "create-workflow-json", "review-workflow-quality", "end"],
    ["review-workflow-minimum"],
    { contextContains: { complexity_tier: "complex" } },
  ),
  scenario(
    "a simple run whose light review needs more is raised into design without new requirements",
    {
      ...simpleInputs("simple-escalation"),
      "review-workflow-minimum": {
        light_repair_pending: "",
        light_review_outcome: "escalate",
        complexity_tier: "standard",
        audit_predecided: false,
        escalation_reason:
          "The check must be redone until it passes, which is a review-and-redo loop",
      },
    },
    ["review-workflow-minimum", ...DESIGN_PATH, "review-workflow-quality", "end"],
    ["fix-light-review-findings"],
    {
      contextContains: {
        complexity_tier: "standard",
        escalation_reason:
          "The check must be redone until it passes, which is a review-and-redo loop",
      },
    },
  ),
  scenario(
    "a simple repair that shows the flow needs more raises the level from the repair",
    {
      ...simpleInputs("simple-repair-escalation"),
      "review-workflow-minimum": [
        { light_repair_pending: "", light_review_outcome: "repair" },
        { light_repair_pending: "", light_review_outcome: "repair" },
      ],
      "fix-light-review-findings": [
        { repair_outcome: "changed", light_repair_pending: "yes" },
        {
          light_repair_pending: "",
          repair_outcome: "escalate",
          complexity_tier: "complex",
          escalation_reason: "The flow has to call a sub-process",
        },
      ],
    },
    ["fix-light-review-findings", "design-workflow-structure", "review-workflow-quality", "end"],
    [],
    { contextContains: { complexity_tier: "complex", light_repair_pending: "" } },
  ),
  scenario(
    "a standard workflow the quality review finds needs the complex level is designed again",
    {
      ...createInputs("standard-escalation"),
      "review-workflow-design": ({ directive, visitCount }) => {
        expect(directive).toContain("state.md");
        expect(directive).toContain("handoffs.md");
        expect(directive?.includes("evidence.md")).toBe(visitCount === 1);
        return { design_review_outcome: "pass" };
      },
      "review-workflow-quality": [
        {
          quality_review_outcome: "escalate",
          complexity_tier: "complex",
          escalation_reason: "Two review loops now interact",
        },
        { quality_review_outcome: "pass" },
      ],
    },
    ["review-workflow-quality", "design-workflow-structure", "end"],
    ["review-workflow-minimum"],
    { contextContains: { complexity_tier: "complex" } },
  ),
  scenario(
    "a rejected simple result is revised and rebuilt without design",
    {
      ...simpleInputs("simple-revision"),
      "user-final-review": [
        { work_approved: "no", final_feedback: "Add a step that tells the teammate who to ask" },
        APPROVED,
      ],
    },
    ["revise-create-requirements", "create-workflow-json", "review-workflow-minimum", "end"],
    [...DESIGN_PATH, "review-workflow-quality"],
    { contextContains: { complexity_tier: "simple" } },
  ),
  scenario(
    "a process revision during a simple create rebuilds from the corrected requirements without design",
    { ...simpleInputs("simple-process-revision"), "teleport-revise-process": NO_EXTRA_SCOPE },
    [
      "create-workflow-json",
      "teleport-revise-process",
      "notify-create-started",
      "review-workflow-minimum",
      "end",
    ],
    [...DESIGN_PATH, "review-workflow-quality"],
    {
      teleportAfter: { afterNode: "create-workflow-json", teleportTo: "teleport-revise-process" },
      contextContains: { complexity_tier: "simple" },
    },
  ),
  scenario(
    "simple edit: the change goes straight to the light review without audit, plan or approval",
    simpleEditInputs("simple-edit"),
    [
      "gather-edit-requirements",
      "apply-workflow-changes",
      "review-workflow-minimum",
      "user-final-review",
      "end",
    ],
    [...EDIT_PLAN_PATH, "review-workflow-design", "review-workflow-quality"],
    { contextContains: { complexity_tier: "simple" } },
  ),
  scenario(
    "complex edit reaches the mandatory audit without asking about its scope",
    {
      ...editInputs("complex-edit"),
      "gather-edit-requirements": {
        recorded_tier: "complex",
        complexity_tier: "complex",
        audit_predecided: false,
      },
      "audit-complete-workflow": ({ directive }) => {
        expect(directive).toContain("For a bounded edit trace the affected paths");
        expect(directive).toContain("Honor a requested full audit.");
        expect(directive).not.toContain("The selected full audit covers the whole workflow.");
        return NO_EXTRA_SCOPE;
      },
    },
    [
      "audit-complete-workflow",
      "create-edit-plan",
      "review-workflow-design",
      "review-workflow-quality",
      "end",
    ],
    ["ask-full-antipattern-audit", "review-workflow-minimum"],
    { contextContains: { complexity_tier: "complex" } },
  ),
  scenario(
    "a simple edit the light review finds needs more is raised into the edit plan",
    {
      ...simpleEditInputs("simple-edit-escalation"),
      "review-workflow-minimum": {
        light_repair_pending: "",
        light_review_outcome: "escalate",
        complexity_tier: "standard",
        audit_predecided: false,
        escalation_reason: "The change adds a review-and-redo loop",
      },
    },
    [
      "review-workflow-minimum",
      "notify-audit-question",
      "ask-full-antipattern-audit",
      "create-edit-plan",
      "review-workflow-design",
      "present-edit-plan",
      "review-workflow-quality",
      "end",
    ],
    ["audit-complete-workflow", "fix-light-review-findings"],
    { contextContains: { complexity_tier: "standard" } },
  ),
  scenario(
    "an autonomous simple edit raised to standard decides the audit itself, without the question",
    {
      ...autonomous(simpleEditInputs("simple-edit-escalation-autonomous")),
      "review-workflow-minimum": {
        light_repair_pending: "",
        light_review_outcome: "escalate",
        complexity_tier: "standard",
        audit_predecided: false,
        escalation_reason: "The change adds a review-and-redo loop",
      },
    },
    [
      "review-workflow-minimum",
      "ask-full-antipattern-audit",
      "notify-audit-skipped",
      "create-edit-plan",
      "notify-edit-started",
      "end",
    ],
    ["notify-audit-question", "present-edit-plan"],
    { contextContains: { complexity_tier: "standard" } },
  ),
  scenario(
    "a process revision during a simple edit applies the corrected requirements without a plan",
    {
      ...simpleEditInputs("simple-edit-process-revision"),
      "teleport-revise-process": NO_EXTRA_SCOPE,
    },
    [
      "teleport-revise-process",
      "notify-edit-started",
      "apply-workflow-changes",
      "review-workflow-minimum",
      "end",
    ],
    [...EDIT_PLAN_PATH, "review-workflow-quality"],
    {
      teleportAfter: { afterNode: "apply-workflow-changes", teleportTo: "teleport-revise-process" },
      contextContains: { complexity_tier: "simple" },
    },
  ),
  scenario(
    "a person who asks for a simpler process at the final review gets a simple revision",
    {
      ...editInputs("lowered-at-final-review"),
      "user-final-review": [
        { work_approved: "no", final_feedback: "Drop the extra checks", ...LOWER_TO_SIMPLE },
        APPROVED,
      ],
      "review-workflow-minimum": { light_repair_pending: "", light_review_outcome: "pass" },
    },
    ["revise-edit-requirements", "review-workflow-minimum", "end"],
    [],
    { contextContains: { complexity_tier: "simple" } },
  ),
  scenario(
    "a new build after a process revision does not inherit the disputed finding",
    {
      ...simpleInputs("dispute-before-revision"),
      "review-workflow-minimum": ({ variables, directive, visitCount }) => {
        expect(variables.light_repair_pending).toBe("");
        expect(directive).not.toContain(DISPUTED_REASON);
        return {
          light_repair_pending: "",
          light_review_outcome: visitCount === 0 ? "repair" : "pass",
        };
      },
      "fix-light-review-findings": {
        light_repair_pending: "yes",
        repair_outcome: "not_reproduced",
        not_reproduced_reason: DISPUTED_REASON,
      },
      "teleport-revise-process": ({ variables }) => {
        expect(variables.light_repair_pending).toBe("yes");
        expect(variables["fix-light-review-findings"]).toMatchObject({
          not_reproduced_reason: DISPUTED_REASON,
        });
        return NO_EXTRA_SCOPE;
      },
    },
    ["fix-light-review-findings", "teleport-revise-process", "user-final-review", "end"],
    DESIGN_PATH,
    {
      // Jump after the repair has answered, while its follow-up review is still waiting.
      teleportAfter: {
        afterNode: "fix-light-review-findings",
        visitNumber: 2,
        teleportTo: "teleport-revise-process",
      },
    },
  ),
  scenario(
    "the light review receives fresh evidence on each return before withdrawing a finding",
    {
      ...simpleInputs("simple-disputed-finding"),
      // The fixture supplies the review judgments. The engine presents each reply and routes it.
      "review-workflow-minimum": ({ directive, visitCount }) => {
        const reasons = [DISPUTED_REASON, CURRENT_TRACE].filter((reason) =>
          directive?.includes(reason),
        );
        expect(reasons).toEqual([[], [DISPUTED_REASON], [CURRENT_TRACE]][visitCount]);
        if (reasons.includes(CURRENT_TRACE)) {
          return {
            light_repair_pending: "",
            light_review_outcome: "pass",
            progress_review_outcome: DISPUTE_RESOLUTION,
          };
        }
        return {
          light_repair_pending: "",
          light_review_outcome: "repair",
          progress_review_outcome: reasons.includes(DISPUTED_REASON) ? DECLINE_TRACE : FIRST_CLAIM,
        };
      },
      "fix-light-review-findings": ({ variables, visitCount }) => {
        expect(variables.progress_review_outcome).toBe([FIRST_CLAIM, DECLINE_TRACE][visitCount]);
        return {
          light_repair_pending: "yes",
          repair_outcome: "not_reproduced",
          not_reproduced_reason: [DISPUTED_REASON, CURRENT_TRACE][visitCount],
        };
      },
    },
    ["fix-light-review-findings", "review-workflow-minimum", "user-final-review", "end"],
    [...DESIGN_PATH, "review-workflow-quality"],
    {
      contextContains: {
        complexity_tier: "simple",
        light_repair_pending: "",
        progress_review_outcome: DISPUTE_RESOLUTION,
      },
    },
  ),
  scenario(
    "create without upload",
    createInputs("create-no-upload"),
    ["end"],
    ["save-workflow-to-target"],
  ),
  scenario(
    "unprovable proxy criterion replans before create mutation",
    {
      ...createInputs("create-proxy-replan"),
      "review-workflow-design": [
        { design_review_outcome: "replan" },
        { design_review_outcome: "pass" },
      ],
    },
    ["reassess-design-contract", "design-workflow-structure", "create-workflow-json", "end"],
    ["fix-create-design"],
  ),
  scenario(
    "repairable create design returns with changed knowledge",
    {
      ...createInputs("create-design-repair"),
      "review-workflow-design": [
        { design_review_outcome: "repair" },
        { design_review_outcome: "pass" },
      ],
    },
    ["fix-create-design", "review-workflow-design", "create-workflow-json", "end"],
    ["reassess-design-contract"],
  ),
  scenario(
    "scanner validation defect replans without artifact repair",
    {
      ...editInputs("edit-scanner-replan"),
      "review-workflow-quality": [
        { quality_review_outcome: "replan" },
        { quality_review_outcome: "pass" },
      ],
    },
    ["review-workflow-quality", "reassess-design-contract", "create-edit-plan", "end"],
    ["fix-quality-issues"],
  ),
  scenario(
    "same-root guard repair exits to reassessment instead of nesting validators",
    {
      ...createInputs("create-guard-reassess"),
      "review-workflow-design": [
        { design_review_outcome: "pass" },
        { design_review_outcome: "pass" },
      ],
      "review-workflow-quality": [
        { quality_review_outcome: "repair" },
        { quality_review_outcome: "pass" },
      ],
      "fix-quality-issues": {
        repair_outcome: "reassess",
        root_cause_class: "Repeated guard cannot establish approval",
        changed_knowledge:
          "Both guards accept the same stale answer. The design must bind approval to the edition.",
      },
    },
    ["fix-quality-issues", "reassess-design-contract", "end"],
  ),
  scenario(
    "edit server-only source without local synchronization",
    editInputs("edit-server-only", ""),
    ["ask-upload", "notify-finished", "end"],
    ["sync-local-file", "save-workflow-to-target"],
    { contextContains: { ...NO_UPLOAD, ...NO_SYNC } },
  ),
  scenario(
    "authorized upload and synchronization visit both delivery steps",
    {
      ...editInputs("upload-success"),
      "ask-upload": { ...UPLOAD, ...SYNC },
    },
    ["save-workflow-to-target", "sync-local-file", "end"],
    [],
    { contextContains: { upload_success: "yes", repository_result: "synced" } },
  ),
  scenario(
    "upload failure retries with an explicitly chosen method",
    {
      ...createInputs("upload-retry"),
      "ask-upload": { ...UPLOAD, ...NO_SYNC },
      "save-workflow-to-target": [
        { upload_success: "no", upload_error: "Conflict" },
        { upload_success: "yes" },
      ],
      "handle-upload-error": { error_action: "admin_override", upload_method: "admin_override" },
    },
    ["handle-upload-error", "save-workflow-to-target", "end"],
    [],
    { contextContains: { upload_method: "admin_override", upload_success: "yes" } },
  ),
  scenario(
    "upload failure can skip",
    {
      ...createInputs("upload-skip"),
      "ask-upload": { ...UPLOAD, ...NO_SYNC },
      "save-workflow-to-target": { upload_success: "no", upload_error: "Unavailable" },
      "handle-upload-error": { error_action: "skip" },
    },
    ["handle-upload-error", "notify-finished", "end"],
    ["sync-local-file"],
    { contextContains: { upload_success: "no", ...NO_SYNC } },
  ),
  scenario(
    "autonomous create reaches the final report without design or result approval",
    autonomous(createInputs("autonomous-create")),
    [
      "review-workflow-design",
      "notify-create-started",
      "create-workflow-json",
      "review-workflow-quality",
      "report-final-result",
      "end",
    ],
    ["approve-structure", "refine-structure", "user-final-review"],
  ),
  scenario(
    "a stale audit is repeated before the replacement plan is written",
    {
      ...editInputs("audit-revision"),
      "ask-full-antipattern-audit": { full_antipattern_audit: "yes" },
      "audit-complete-workflow": [
        { additional_edit_scope: "Check the release date" },
        { additional_edit_scope: "Check the new release window" },
      ],
      "create-edit-plan": ({ directive, visitCount }) => {
        expect(directive).toContain(
          ["Check the release date", "Check the new release window"][visitCount],
        );
        return {};
      },
      "review-workflow-design": [
        { design_review_outcome: "replan" },
        { design_review_outcome: "pass" },
      ],
      "reassess-design-contract": {
        ...NO_EXTRA_SCOPE,
        revision_base: "audit",
        audit_predecided: true,
      },
    },
    ["reassess-design-contract", "audit-complete-workflow", "create-edit-plan", "end"],
    [],
    { contextContains: { additional_edit_scope: "Check the new release window" } },
  ),
  scenario(
    "a replacement source reaches synchronization only at its newly confirmed target",
    {
      ...simpleEditInputs("correct-source"),
      "prepare-edit-workflow": replacementSources,
      "review-workflow-minimum": [
        {
          light_repair_pending: "",
          light_review_outcome: "escalate",
          complexity_tier: "standard",
          audit_predecided: false,
          escalation_reason: OLD_ESCALATION,
        },
        { light_repair_pending: "", light_review_outcome: "pass" },
      ],
      "user-final-review": ({ variables, directive, visitCount }) => {
        expect(variables.complexity_tier).toBe(["standard", "simple"][visitCount]);
        expect(directive?.includes(OLD_ESCALATION)).toBe(visitCount === 0);
        expect(variables.escalation_reason).toBe([OLD_ESCALATION, ""][visitCount]);
        return APPROVED;
      },
      "teleport-revise-process": ({ variables }) => {
        expect(variables.local_workflow_path).toBe(WRONG_TARGET);
        return { ...NO_EXTRA_SCOPE, revision_base: "source" };
      },
      "ask-upload": ({ variables }) => {
        expect(variables.local_workflow_path).toBe(CORRECT_TARGET);
        return { ...NO_UPLOAD, ...SYNC };
      },
      "sync-local-file": ({ variables, directive }) => {
        expect(variables.local_workflow_path).toBe(CORRECT_TARGET);
        expect(directive).toContain(CORRECT_TARGET);
        expect(directive).toContain(CORRECT_ARTIFACT);
        expect(directive).not.toContain(WRONG_TARGET);
        return { repository_result: "synced" };
      },
    },
    [
      "review-workflow-minimum",
      "create-edit-plan",
      "teleport-revise-process",
      "sync-local-file",
      "end",
    ],
    ["save-workflow-to-target"],
    { teleportAfter: { afterNode: "ask-upload", teleportTo: "teleport-revise-process" } },
  ),
  scenario(
    "process revision teleport re-enters the ordinary analysis and plan contract",
    {
      ...editInputs("revise-process"),
      "teleport-revise-process": NO_EXTRA_SCOPE,
    },
    [
      "teleport-revise-process",
      "create-edit-plan",
      "present-edit-plan",
      "apply-workflow-changes",
      "end",
    ],
    [],
    {
      teleportAfter: { afterNode: "apply-workflow-changes", teleportTo: "teleport-revise-process" },
    },
  ),
  scenario(
    "without a synchronization target, reconsider both decisions before either write",
    {
      ...editInputs("missing-target", ""),
      "ask-upload": [
        { ...UPLOAD, ...SYNC },
        { ...NO_UPLOAD, ...NO_SYNC },
      ],
    },
    ["ask-upload", "notify-finished", "end"],
    ["save-workflow-to-target", "sync-local-file"],
    { contextContains: { ...NO_UPLOAD, ...NO_SYNC } },
  ),
  scenario(
    "a retry preserves the explicit decision to save a separate copy",
    {
      ...editInputs("copy-retry"),
      "ask-upload": { ...UPLOAD, ...NO_SYNC },
      "save-workflow-to-target": ({ variables, directive, visitCount }) => {
        const method = ["standard", "copy_new", "copy_new"][visitCount];
        expect(variables.upload_method).toBe(method);
        // The list of supported flags mentions every method, even when the choice is stale.
        expect(directive).toContain(`using ${method}.`);
        return [
          { upload_success: "no", upload_error: "Access denied" },
          initialFailure,
          { upload_success: "yes" },
        ][visitCount];
      },
      "handle-upload-error": [
        { error_action: "copy_new", upload_method: "copy_new" },
        { error_action: "retry" },
      ],
    },
    ["handle-upload-error", "end"],
    ["sync-local-file"],
    { contextContains: { upload_method: "copy_new", upload_success: "yes" } },
  ),
];

describe("workflow-management-flow", () => {
  test("keeps shared gates and routes each local answer on its owning directive", () => {
    expect(workflow.metadata.version).toBe("8.3.0");
    // Several directives must share the same decision. Identify it by the work it dispatches.
    const gate = (yes: string, fallback: string) => {
      const matches = workflow.nodes.filter(
        (node) =>
          node.type === "condition" &&
          node.connections.true === yes &&
          node.connections.default === fallback,
      );
      expect(matches).toHaveLength(1);
      return matches[0];
    };
    const build = (notification: string) => {
      const matches = workflow.nodes.filter(
        (node) => node.type === "expression" && node.connections.default === notification,
      );
      expect(matches).toHaveLength(1);
      return matches[0].id;
    };
    const createBuild = build("notify-create-started");
    const editBuild = build("notify-edit-started");
    const action = gate("gather-workflow-requirements", "prepare-edit-workflow");
    const structure = gate("notify-create-started", "notify-structure-approval");
    const plan = gate("notify-edit-started", "notify-edit-plan-approval");
    const afterDesign = gate(structure.id, plan.id);
    const repair = gate("fix-create-design", "fix-edit-plan");
    const feedback = gate("revise-create-requirements", "revise-edit-requirements");
    const finalReview = gate("report-final-result", "notify-final-review");
    const sync = gate("sync-local-file", "notify-finished");
    const raise = gate("design-workflow-structure", "notify-audit-question");
    const reassess = gate("design-workflow-structure", "create-edit-plan");
    expect(
      workflow.nodes.find((node) => node.id === "materialize-workspace-bootstrap"),
    ).toMatchObject({ connections: { success: action.id } });
    for (const id of ["teleport-revise-process", "reassess-design-contract"]) {
      expect(workflow.nodes.find((node) => node.id === id)).toMatchObject({
        connections: { success: reassess.id },
      });
    }

    const eq = (path: string, right: string | boolean, output: string) => ({
      when: { operator: "eq", left: { contextPath: path }, right },
      output,
    });
    // An autonomous decision routes to its own "decided for you" message from the deciding node,
    // so the message is sent after the decision and before the route acts on it.
    const autonomous = eq("operating_mode", "autonomous", "autonomous").when;
    const skipAuditQuestion = {
      when: { operator: "or", conditions: [autonomous, eq("audit_predecided", true, "").when] },
      output: "autonomous",
    };
    const inAutonomous = (condition: { when: unknown; output: string }, output: string) => ({
      when: { operator: "and", conditions: [autonomous, condition.when] },
      output,
    });
    const retryCase = {
      when: {
        operator: "or",
        conditions: ["retry", "copy_new", "admin_override"].map((right) => ({
          operator: "eq",
          left: { contextPath: "handle-upload-error.error_action" },
          right,
        })),
      },
      output: "retry",
    };
    const routes: Array<[string, unknown[], Record<string, string>]> = [
      [
        "gather-workflow-requirements",
        [eq("gather-workflow-requirements.complexity_tier", "simple", "simple")],
        { success: "design-workflow-structure", simple: createBuild },
      ],
      [
        "create-workflow-json",
        [eq("complexity_tier", "simple", "simple")],
        { success: "review-workflow-quality", simple: "review-workflow-minimum" },
      ],
      [
        "revise-create-requirements",
        [eq("complexity_tier", "simple", "simple")],
        { success: "design-workflow-structure", simple: createBuild },
      ],
      [
        "review-workflow-minimum",
        [
          eq("review-workflow-minimum.light_review_outcome", "pass", "pass"),
          eq("review-workflow-minimum.light_review_outcome", "escalate", "escalate"),
        ],
        {
          success: "fix-light-review-findings",
          pass: finalReview.id,
          escalate: raise.id,
        },
      ],
      [
        "fix-light-review-findings",
        [eq("fix-light-review-findings.repair_outcome", "escalate", "escalate")],
        { success: "review-workflow-minimum", escalate: raise.id },
      ],
      [
        "gather-edit-requirements",
        [
          eq("gather-edit-requirements.complexity_tier", "simple", "simple"),
          eq("gather-edit-requirements.complexity_tier", "complex", "complex"),
          skipAuditQuestion,
        ],
        {
          success: "notify-audit-question",
          simple: editBuild,
          complex: "audit-complete-workflow",
          autonomous: "ask-full-antipattern-audit",
        },
      ],
      [
        "apply-workflow-changes",
        [eq("complexity_tier", "simple", "simple")],
        { success: "review-workflow-quality", simple: "review-workflow-minimum" },
      ],
      [
        "revise-edit-requirements",
        [eq("complexity_tier", "simple", "simple")],
        { success: "create-edit-plan", simple: editBuild },
      ],
      [
        "ask-full-antipattern-audit",
        [
          inAutonomous(
            eq("ask-full-antipattern-audit.full_antipattern_audit", "yes", ""),
            "autonomous-audit",
          ),
          { when: autonomous, output: "autonomous-skip" },
          eq("ask-full-antipattern-audit.full_antipattern_audit", "yes", "audit"),
        ],
        {
          success: "create-edit-plan",
          audit: "audit-complete-workflow",
          "autonomous-audit": "notify-audit-chosen",
          "autonomous-skip": "notify-audit-skipped",
        },
      ],
      [
        "review-workflow-design",
        [
          eq("review-workflow-design.design_review_outcome", "pass", "pass"),
          eq("review-workflow-design.design_review_outcome", "replan", "replan"),
        ],
        {
          success: repair.id,
          pass: afterDesign.id,
          replan: "reassess-design-contract",
        },
      ],
      [
        "fix-edit-plan",
        [eq("fix-edit-plan.repair_outcome", "changed", "changed")],
        { success: "reassess-design-contract", changed: "review-workflow-design" },
      ],
      [
        "fix-create-design",
        [eq("fix-create-design.repair_outcome", "changed", "changed")],
        { success: "reassess-design-contract", changed: "review-workflow-design" },
      ],
      [
        "approve-structure",
        [
          { output: "lower-rejected" },
          eq("complexity_tier", "simple", "simple"),
          eq("approve-structure.structure_approved", "yes", "approved"),
        ],
        {
          success: "refine-structure",
          "lower-rejected": "revise-create-requirements",
          simple: createBuild,
          approved: "create-workflow-json",
        },
      ],
      [
        "present-edit-plan",
        [
          { output: "lower-rejected" },
          eq("complexity_tier", "simple", "simple"),
          eq("present-edit-plan.plan_approval", "yes", "approved"),
        ],
        {
          success: "revise-edit-plan",
          "lower-rejected": "revise-edit-requirements",
          simple: editBuild,
          approved: "apply-workflow-changes",
        },
      ],
      [
        "review-workflow-quality",
        [
          eq("review-workflow-quality.quality_review_outcome", "pass", "pass"),
          eq("review-workflow-quality.quality_review_outcome", "replan", "replan"),
          eq("review-workflow-quality.quality_review_outcome", "escalate", "escalate"),
        ],
        {
          success: "fix-quality-issues",
          pass: finalReview.id,
          replan: "reassess-design-contract",
          escalate: raise.id,
        },
      ],
      [
        "fix-quality-issues",
        [eq("fix-quality-issues.repair_outcome", "changed", "changed")],
        { success: "reassess-design-contract", changed: "review-workflow-quality" },
      ],
      [
        "user-final-review",
        [{ output: "resolved" }, eq("user-final-review.work_approved", "yes", "approved")],
        {
          success: feedback.id,
          approved: "notify-upload-question",
          resolved: "ask-upload",
        },
      ],
      [
        "ask-upload",
        [
          { output: "no-target" },
          inAutonomous(eq("ask-upload.upload_confirmed", true, ""), "autonomous-save"),
          { when: autonomous, output: "autonomous-keep" },
          eq("ask-upload.upload_confirmed", true, "confirmed"),
        ],
        {
          success: sync.id,
          confirmed: "save-workflow-to-target",
          "no-target": "ask-upload",
          "autonomous-save": "notify-upload-saving",
          "autonomous-keep": "notify-upload-not-saving",
        },
      ],
      [
        "save-workflow-to-target",
        [
          {
            when: {
              operator: "or",
              conditions: [
                eq("upload_success", "withheld", "").when,
                eq("upload_success", "retry_withheld", "").when,
              ],
            },
            output: "withheld",
          },
          eq("upload_success", "unknown", "unknown"),
          eq("save-workflow-to-target.upload_success", "yes", "uploaded"),
          { when: autonomous, output: "autonomous" },
        ],
        {
          success: "notify-upload-error",
          withheld: sync.id,
          unknown: "reconcile-upload",
          uploaded: sync.id,
          autonomous: "handle-upload-error",
        },
      ],
      [
        "reconcile-upload",
        [{ output: "autonomous" }, { output: "failed" }],
        {
          success: sync.id,
          autonomous: "handle-upload-error",
          failed: "notify-upload-error",
        },
      ],
      [
        "handle-upload-error",
        [
          inAutonomous(retryCase, "autonomous-retry"),
          inAutonomous(eq("handle-upload-error.error_action", "skip", ""), "autonomous-skip"),
          retryCase,
          eq("handle-upload-error.error_action", "skip", "skip"),
        ],
        {
          success: "notify-cancelled",
          retry: "save-workflow-to-target",
          skip: sync.id,
          "autonomous-retry": "notify-upload-retrying",
          "autonomous-skip": "notify-upload-skipped",
        },
      ],
    ];
    for (const [id, cases, connections] of routes) {
      expect(workflow.nodes.find((node) => node.id === id)).toMatchObject({
        type: "agent-directive",
        cases,
        connections,
      });
    }
    // A raise continues by action and level: a new workflow is designed again, an edit raised to
    // complex requires an audit, and standard edits use the current audit decision.
    expect(raise).toMatchObject({
      type: "condition",
      cases: [
        eq("get-action-type.action_type", "create", "true"),
        eq("complexity_tier", "complex", "audit"),
        skipAuditQuestion,
      ],
      connections: {
        true: "design-workflow-structure",
        audit: "audit-complete-workflow",
        autonomous: "ask-full-antipattern-audit",
        default: "notify-audit-question",
      },
    });
    // The early revision scenarios exercise the prerequisites on each return path.
    expect(reassess).toMatchObject({
      type: "condition",
      connections: {
        source: "prepare-edit-workflow",
        "requirements-create": "gather-workflow-requirements",
        "requirements-edit": "gather-edit-requirements",
        audit: "audit-complete-workflow",
        choose: "ask-full-antipattern-audit",
        question: "notify-audit-question",
        true: "design-workflow-structure",
        simple: createBuild,
        "simple-edit": editBuild,
        default: "create-edit-plan",
      },
    });
  });

  test("preserves review, publication and recovery decisions across revisions", async () => {
    const results: ScenarioResult[] = [];
    for (const item of scenarios) {
      results.push(await runScenario(workflow, item, { engineSetup: useScenarioMaterializeGrant }));
    }
    const failed = results.filter((result) => !result.passed);
    if (failed.length > 0) {
      throw new Error(
        failed
          .map(
            (result) =>
              `${result.scenario}: ${result.error ?? result.failedExpectations?.join("; ")}`,
          )
          .join("\n\n"),
      );
    }
    const resultFor = (name: string) => results.find((result) => result.scenario === name)!;
    const raisedDesign = resultFor(
      "a standard workflow the quality review finds needs the complex level is designed again",
    );
    expect(raisedDesign.inputSubmissionCounts["review-workflow-design"]).toBe(2);
    const changedSource = resultFor(
      "a replacement source reaches synchronization only at its newly confirmed target",
    );
    expect(changedSource.inputSubmissionCounts).toMatchObject({
      "prepare-edit-workflow": 2,
      "gather-edit-requirements": 2,
      "user-final-review": 2,
      "sync-local-file": 1,
    });
    expect(changedSource.finalContext.end).toMatchObject({
      local_workflow_path: CORRECT_TARGET,
      workflow_artifact_path: CORRECT_ARTIFACT,
      complexity_tier: "simple",
      repository_result: "synced",
    });
    const revisedEdit = resultFor(lateAudit.name);
    expect(revisedEdit.inputSubmissionCounts).toMatchObject({
      "prepare-edit-workflow": 1,
      "gather-edit-requirements": 2,
      "apply-workflow-changes": 2,
      "user-final-review": 2,
    });
    expect(revisedEdit.inputSubmissionCounts["teleport-revise-process"]).toBe(1);
    const revisedPath = visibleRoute(revisedEdit);
    expect(
      revisedPath.slice(
        revisedPath.indexOf("teleport-revise-process") + 1,
        revisedPath.lastIndexOf("apply-workflow-changes") + 1,
      ),
    ).toEqual([
      "gather-edit-requirements",
      "ask-full-antipattern-audit",
      "audit-complete-workflow",
      "create-edit-plan",
      "review-workflow-design",
      "notify-edit-plan-approval",
      "present-edit-plan",
      "apply-workflow-changes",
    ]);
    const repeatedAudit = resultFor(
      "a stale audit is repeated before the replacement plan is written",
    );
    expect(repeatedAudit.inputSubmissionCounts).toMatchObject({
      "audit-complete-workflow": 2,
      "create-edit-plan": 2,
    });
    for (const result of [
      repeatedAudit,
      ...changedAuditChoices.map(({ name }) => resultFor(name)),
    ]) {
      expect(
        result.visits
          .filter(
            ({ nodeId, waited }) =>
              !waited && ["notify-audit-question", "ask-full-antipattern-audit"].includes(nodeId),
          )
          .map(({ nodeId }) => nodeId),
      ).toEqual([
        "notify-audit-question",
        "ask-full-antipattern-audit",
        "ask-full-antipattern-audit",
      ]);
    }
    for (const { name } of changedAuditChoices) {
      const result = resultFor(name);
      expect(result.inputSubmissionCounts).toMatchObject({
        "audit-complete-workflow": 1,
        "create-edit-plan": 2,
      });
    }
    const revisedDispute = resultFor(
      "a new build after a process revision does not inherit the disputed finding",
    );
    expect(revisedDispute.inputSubmissionCounts).toMatchObject({
      "create-workflow-json": 2,
      "review-workflow-minimum": 2,
      "fix-light-review-findings": 1,
    });
    for (const [index, { pause, resume }] of earlyRevisions.entries()) {
      const { visits } = resultFor(earlyScenarios[index].name);
      const jump = visits.findIndex(({ nodeId }) => nodeId === "teleport-revise-process");
      expect(visits[jump - 1]).toMatchObject({ nodeId: pause, waited: true });
      expect(
        visits
          .slice(jump)
          .filter(({ nodeId, waited }) => !waited && !internalNodes.has(nodeId))
          .slice(0, resume.length + 1)
          .map(({ nodeId }) => nodeId),
      ).toEqual(["teleport-revise-process", ...resume]);
    }

    for (const owner of withdrawalRoutes) {
      const result = resultFor(`withdraw one audit item at ${owner}`);
      expect(result.inputSubmissionCounts).toMatchObject({
        "audit-complete-workflow": 1,
        "ask-full-antipattern-audit": 1,
        "create-edit-plan": owner === "revise-edit-plan" ? 1 : 2,
        "apply-workflow-changes": owner === "revise-edit-plan" ? 1 : 2,
      });
    }
    const unchanged = resultFor(
      "process revision teleport re-enters the ordinary analysis and plan contract",
    );
    const revisedRoute = visibleRoute(unchanged);
    const resumedAt = revisedRoute.indexOf("teleport-revise-process") + 1;
    expect(unchanged.inputSubmissionCounts["ask-full-antipattern-audit"]).toBe(1);
    expect(revisedRoute[resumedAt]).toBe("create-edit-plan");

    for (const { item, outcome } of deliveryCases) {
      const result = resultFor(item.name);
      const end = outcome.repository_result === "cancelled" ? "end-cancelled" : "end";
      expect(result.finalContext[end]).toEqual({
        action_type: "edit",
        workflow_artifact_path: "./moira-ws/workflow-management-flow-checklist-edit/workflow.json",
        workflow_name: "Release checklist",
        workflow_version: "1.0.0",
        complexity_tier: "standard",
        delivery_ref: "delivery/decision.md",
        local_workflow_path: "workflows/checklist.json",
        ...outcome,
      });
      expect(result.inputSubmissionCounts["save-workflow-to-target"] ?? 0).toBe(
        outcome.upload_confirmed ? 1 : 0,
      );
    }
    for (const { item, retry, withdrawal } of withdrawnSaves) {
      const result = resultFor(item.name);
      expect(
        result.visits
          .filter(({ nodeId, waited }) => nodeId === "save-workflow-to-target" && !waited)
          .map(({ exitKey }) => exitKey),
      ).toEqual(retry ? ["success", "withheld"] : ["withheld"]);
      expect(result.finalContext.end).toMatchObject({
        ...withdrawal,
        sync_authorized: !retry,
        repository_result: retry ? "not_requested" : "synced",
      });
    }
    for (const mode of ["interactive", "autonomous"]) {
      const result = resultFor(`${mode} recovery sees the fresh refusal after a lost reply`);
      expect(result.inputSubmissionCounts).toMatchObject({
        "save-workflow-to-target": 2,
        "reconcile-upload": 1,
        "handle-upload-error": 2,
      });
      expect(result.visits.filter(({ nodeId }) => nodeId === "notify-upload-error")).toHaveLength(
        mode === "interactive" ? 2 : 0,
      );
      expect(result.finalContext.end).toMatchObject({
        upload_success: "no",
        repository_result: "not_requested",
      });
    }
    const missingTarget = resultFor(
      "without a synchronization target, reconsider both decisions before either write",
    );
    expect(
      missingTarget.visits
        .filter(({ nodeId, waited }) => nodeId === "ask-upload" && !waited)
        .map(({ exitKey }) => exitKey),
    ).toEqual(["no-target", "success"]);

    const directTransitions: Record<string, [string, string]> = {
      "repairable create design returns with changed knowledge": [
        "fix-create-design",
        "review-workflow-design",
      ],
      "scanner validation defect replans without artifact repair": [
        "review-workflow-quality",
        "reassess-design-contract",
      ],
      "same-root guard repair exits to reassessment instead of nesting validators": [
        "fix-quality-issues",
        "reassess-design-contract",
      ],
      "upload failure retries with an explicitly chosen method": [
        "handle-upload-error",
        "save-workflow-to-target",
      ],
      "upload failure can skip": ["handle-upload-error", "notify-finished"],
    };
    for (const [name, [from, to]] of Object.entries(directTransitions)) {
      const visits = visibleRoute(resultFor(name));
      expect(visits.some((node, index) => node === from && visits[index + 1] === to)).toBe(true);
    }
    const revised = visibleRoute(
      results.find(
        (result) =>
          result.scenario ===
          "a process revision during a simple create rebuilds from the corrected requirements without design",
      )!,
    );
    const resumedCreate = revised.indexOf("teleport-revise-process") + 1;
    expect(revised.slice(resumedCreate, resumedCreate + 3)).toEqual([
      "notify-create-started",
      "create-workflow-json",
      "review-workflow-minimum",
    ]);

    const after = (name: string, node: string) => {
      const visits = visibleRoute(resultFor(name));
      return visits.slice(visits.lastIndexOf(node) + 1);
    };
    // After a lowering, the run does not take the routes the higher level adds.
    expect(
      after(
        "a person who asks for a simpler process at the final review gets a simple revision",
        "revise-edit-requirements",
      ),
    ).not.toContain("create-edit-plan");
    expect(
      after(
        "a person who asks for a simpler process at the final review gets a simple revision",
        "revise-edit-requirements",
      ),
    ).not.toContain("review-workflow-quality");
    expect(
      after(
        "a process revision during a simple edit applies the corrected requirements without a plan",
        "teleport-revise-process",
      ).slice(0, 3),
    ).toEqual(["notify-edit-started", "apply-workflow-changes", "review-workflow-minimum"]);
    // An edit raise continues from the current edit requirements: their owner runs once.
    expect(
      routeVisits(
        results.find(
          (result) =>
            result.scenario ===
            "a simple edit the light review finds needs more is raised into the edit plan",
        )!,
      ).filter((node) => node === "gather-edit-requirements"),
    ).toHaveLength(1);
    // Lowering is accepted only where the person is present: the interactive gates and the
    // requirements owners. No autonomous run visits a gate that lowers.
    const lowering = workflow.nodes
      .filter(
        (node) =>
          (node as { inputSchema?: { properties?: Record<string, unknown> } }).inputSchema
            ?.properties?.lowering_request !== undefined,
      )
      .map((node) => node.id)
      .sort();
    expect(lowering).toEqual([
      "approve-structure",
      "gather-edit-requirements",
      "present-edit-plan",
      "user-final-review",
    ]);
    const autonomousRuns = scenarios
      .map((item, index) => ({ item, result: results[index] }))
      .filter(
        ({ item }) =>
          (item.mockInputs["get-action-type"] as Record<string, unknown>).operating_mode ===
          "autonomous",
      );
    expect(autonomousRuns.length).toBeGreaterThan(0);
    for (const { result } of autonomousRuns) {
      for (const gate of ["approve-structure", "present-edit-plan", "user-final-review"]) {
        expect({ scenario: result.scenario, visits: routeVisits(result).includes(gate) }).toEqual({
          scenario: result.scenario,
          visits: false,
        });
      }
    }

    const disputed = resultFor(
      "the light review receives fresh evidence on each return before withdrawing a finding",
    );
    expect(
      disputed.visits
        .filter(({ nodeId, waited }) => nodeId === "review-workflow-minimum" && !waited)
        .map(({ exitKey }) => exitKey),
    ).toEqual(["success", "success", "pass"]);
    expect(disputed.inputSubmissionCounts["fix-light-review-findings"]).toBe(2);

    // A raise continues from the current requirements: the requirements owner runs once.
    for (const name of [
      "a simple run whose light review needs more is raised into design without new requirements",
      "a simple repair that shows the flow needs more raises the level from the repair",
    ]) {
      const visits = routeVisits(results.find((result) => result.scenario === name)!);
      expect(visits.filter((node) => node === "gather-workflow-requirements")).toHaveLength(1);
    }

    // The process view stays truthful: on the simple path the design block reads skipped and the
    // light review is review work; once raised, the design block is visited.
    const statusesOf = (name: string) => {
      const result = results.find((candidate) => candidate.scenario === name)!;
      const visits: ExecutionVisit[] = routeVisits(result).map((nodeId, seq) => ({
        seq,
        nodeId,
        exitKey: "done",
        changes: {},
      }));
      return blockStatuses(
        deriveProcess(workflow)!,
        new Map(workflow.nodes.map((node) => [node.id, node.type])),
        { status: "completed", currentNodeId: "end", waitingForInputNodeId: null },
        visits,
      );
    };
    const simple = statusesOf(
      "simple create, interactive: build, light review and final review without design",
    );
    expect(simple.get("design")?.status).toBe("skipped");
    const simpleEdit = statusesOf(
      "simple edit: the change goes straight to the light review without audit, plan or approval",
    );
    expect(simpleEdit.get("design")?.status).toBe("skipped");
    expect(simpleEdit.get("build")?.status).toBe("done");
    expect(simpleEdit.get("review")?.status).toBe("done");
    expect(simple.get("review")?.status).toBe("done");
    const raised = statusesOf(
      "a simple run whose light review needs more is raised into design without new requirements",
    );
    expect(raised.get("design")?.status).not.toBe("skipped");
    expect(raised.get("design")?.visits).toBeGreaterThan(0);
  });
});
