/**
 * Observable scenarios for Software Development Flow.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  GraphExecutionEngine,
  GraphValidator,
  MaterializeHandler,
  detectCycles,
  projectExecutionRun,
  type AgentDirectiveNode,
  type ExecutionVisit,
  type TeleportNode,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { calculateCoverage, exportCoverageReport } from "../../helpers/coverage-calculator.js";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import {
  runScenario as runScenarioBase,
  type MockInput,
  type MockInputContext,
  type TestScenario,
} from "../../helpers/scenario-runner.js";

const COVERAGE_ARTIFACTS_DIR = path.join(process.cwd(), "test-results/artifacts/coverage");
const exclusiveResponseShape =
  /(?:^|[\n.!?]\s+)Return only\b|(?:^|[\n.!?]\s+)Return [^.\n]+ only\.(?:\s|$)/i;

/** The two node types this flow presents to an agent, and the only ones these assertions read. */
type PresentingNode = AgentDirectiveNode | TeleportNode;

/**
 * The presenting node with this id.
 *
 * Failing here rather than asserting against `undefined` is the point: when a node is renamed or
 * removed, the test should say which node the flow no longer has, not compare a missing directive
 * against an expected substring and leave the reader to work out why.
 */
function presentingNode(workflow: WorkflowGraph, id: string): PresentingNode {
  const node = workflow.nodes.find((candidate) => candidate.id === id);
  if (!node || (node.type !== "agent-directive" && node.type !== "teleport")) {
    throw new Error(`workflow has no agent-directive or teleport node "${id}"`);
  }
  return node;
}

/** The parts of a node's input schema these assertions read. */
interface ReadableInputSchema {
  globalInputs?: string[];
  required?: string[];
  properties?: Record<string, { type?: string; enum?: string[]; default?: unknown }>;
}

function inputSchemaOf(node: PresentingNode): ReadableInputSchema {
  return (node.inputSchema ?? {}) as ReadableInputSchema;
}

function loadWorkflow(): WorkflowGraph {
  return catalogGraph("software-development-flow", {
    baseDir: process.env.TASK_IDENTITY_CATALOG_DIR,
  });
}

function useScenarioMaterializeGrant(engine: GraphExecutionEngine): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, MaterializeHandler> })
    .nodeHandlers;
  handlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "software-development-scenario-token" },
      () => "https://moira.example",
    ),
  );
}

const goal = "Users can export their data";
const wholeChange = "tree:1c2a94b";
const handoff = {
  technical_status: "passed",
  local_closure: "settled",
  checked_scope: "Export and documentation",
  next_owner: "Caller",
  handoff_summary: "Export verified locally. Delivery needs separate approval.",
  result_ref: wholeChange,
};
const partialHandoff = {
  ...handoff,
  local_closure: "incomplete",
  handoff_summary: "Repository finalization is still blocked.",
};
const stoppedHandoff = {
  technical_status: "stopped",
  local_closure: "aborted",
  checked_scope: "No complete result verified",
  next_owner: "Task owner",
  handoff_summary: "The owner stopped work. The export remains unaccepted.",
  result_ref: "./moira-ws/example/stop.md",
};

function ordinaryInputs(): Record<string, MockInput> {
  return {
    "capture-task-and-context": {
      workspace_path: "./moira-ws/example",
      operating_mode: "interactive",
      visual_validation_preference: "disabled",
    },
    "confirm-requirements": { requirements_approval: "yes" },
    "revise-requirements": {},
    "assess-project-health": { health_outcome: "pass" },
    "wait-for-health-state-change": { blocker_decision: "retry" },
    "create-plan": {},
    "review-plan": { review_outcome: "pass" },
    "repair-plan": { repair_outcome: "changed" },
    "approve-plan": { plan_approval: "yes" },
    "activate-reviewed-plan": {
      current_step_index: 1,
      total_steps: 1,
      vcs_commits_authorized: false,
    },
    "revise-plan-after-rejection": {},
    "prepare-plan-unit-implementation": {
      preparation_outcome: "ready",
      visual_mode: "disabled",
      approval_required: true,
    },
    "implement-plan-unit": {},
    "complete-plan-unit": { completion_outcome: "ready" },
    "validate-cheap": { issues_count: 0 },
    "repair-cheap-validation": { repair_outcome: "changed", mutation_scope: "product" },
    "review-test-adequacy": { review_outcome: "pass" },
    "repair-test-adequacy": { repair_outcome: "changed", mutation_scope: "product" },
    "review-architecture": { review_outcome: "pass" },
    "review-unit-completeness": { review_outcome: "pass" },
    "repair-unit-completeness": { repair_outcome: "changed", mutation_scope: "product" },
    "repair-architecture": { repair_outcome: "changed", mutation_scope: "product" },
    "approve-current-unit-closure": { closure_decision: "approved" },
    "revise-plan-for-replan": {},
    "revise-plan-for-teleport": {},
    "validate-runtime": { validation_outcome: "not_applicable" },
    "repair-runtime": { repair_outcome: "changed", mutation_scope: "product" },
    "wait-for-runtime-state-change": { blocker_decision: "retry" },
    "validate-expensive": { validation_outcome: "not_applicable" },
    "repair-expensive": { repair_outcome: "changed", mutation_scope: "product" },
    "wait-for-expensive-state-change": { blocker_decision: "retry" },
    "review-plan-unit-with-user": { acceptance_decision: "accepted" },
    "create-and-upload-step-report": { report_url: "https://report.example/unit.html" },
    "checkpoint-plan-unit": {},
    "repair-user-feedback": { resolution: "in_plan" },
    "update-unit-documentation": { documentation_outcome: "ready" },
    "validate-feature-wide": { validation_outcome: "not_applicable" },
    "repair-feature-validation": { repair_outcome: "gate_local" },
    "wait-for-feature-state-change": { blocker_decision: "retry" },
    "review-final-semantics": {
      review_outcome: "pass",
      gaps_count: 0,
      review_file: "./moira-ws/example/final-reviews/001/review.md",
    },
    "repair-final-semantics": {
      repair_outcome: "gate_local",
      result_file: "./moira-ws/example/final-reviews/001/repair.md",
    },
    "create-final-report": {},
    "finalize-feature": { finalization_outcome: "pass" },
    "repair-finalization-repository": { repair_outcome: "gate_local" },
    "resolve-finalization-blocker": { blocker_decision: "retry" },
    "report-and-accept-feature": { feature_decision: "accepted" },
    "reconcile-completion": handoff,
    "reconcile-partial": partialHandoff,
    "reconcile-stop": stoppedHandoff,
    "revise-plan-after-feedback": {},
    "teleport-replan": {
      replan_rationale:
        "Repository facts invalidate the approved plan; preserve completed outcomes",
    },
  };
}

function progressOutputsFor(workflow: WorkflowGraph, nodeId: string): Record<string, string> {
  const node = presentingNode(workflow, nodeId);
  const globals = inputSchemaOf(node).globalInputs ?? [];
  return Object.fromEntries(
    globals
      .filter((name) => name.startsWith("progress_"))
      .map((name) => {
        if (nodeId === "activate-reviewed-plan" && name === "progress_plan_outcome") {
          return [name, "Plan r1: 1 executable unit — implement and verify the requested change"];
        }
        if (nodeId === "review-unit-completeness" && name === "progress_checkpoint_outcome") {
          return [name, "Checkpoint is not applicable without local commit authority"];
        }
        return [name, `${node.progressNodeId ?? "workflow"}: ${nodeId} completed`];
      }),
  );
}

/** The approved plan's units: one by default; a scenario that needs more gives its writer a list. */
const ONE_UNIT = [{ title: "Implement the requested change" }];
const TWO_UNITS = [{ title: "Implement the requested change" }, { title: "Document the change" }];
const PLAN_WRITERS = new Set([
  "create-plan",
  "repair-plan",
  "revise-plan-after-rejection",
  "revise-plan-for-replan",
  "revise-plan-for-teleport",
  "revise-plan-after-feedback",
]);
/** Each blocker source and the outcome that sends the run to a gate, where it must say why. */
const BLOCKER_OUTCOMES: Record<string, [string, string]> = {
  "assess-project-health": ["health_outcome", "external_blocker"],
  "validate-runtime": ["validation_outcome", "external_blocker"],
  "validate-expensive": ["validation_outcome", "external_blocker"],
  "validate-feature-wide": ["validation_outcome", "external_blocker"],
  "finalize-feature": ["finalization_outcome", "external_blocker"],
  "prepare-plan-unit-implementation": ["preparation_outcome", "replan"],
  "complete-plan-unit": ["completion_outcome", "replan"],
  "repair-cheap-validation": ["repair_outcome", "replan"],
  "review-test-adequacy": ["review_outcome", "replan"],
  "repair-test-adequacy": ["repair_outcome", "replan"],
  "review-architecture": ["review_outcome", "replan"],
  "repair-architecture": ["repair_outcome", "replan"],
  "repair-runtime": ["repair_outcome", "replan"],
  "update-unit-documentation": ["documentation_outcome", "replan"],
  "repair-expensive": ["repair_outcome", "replan"],
  "review-unit-completeness": ["review_outcome", "replan"],
  "repair-unit-completeness": ["repair_outcome", "replan"],
};

/** The fields a step writes for the person reading its notifications. */
function readerOutputsFor(nodeId: string, input: Record<string, unknown>): Record<string, unknown> {
  const blocker = BLOCKER_OUTCOMES[nodeId];
  return {
    ...(nodeId === "capture-task-and-context"
      ? { execution_note: "Add the export button", goal_summary: goal }
      : {}),
    ...(nodeId === "revise-requirements" || nodeId.startsWith("revise-plan-")
      ? { goal_summary: goal }
      : {}),
    ...(nodeId === "review-plan" && input.review_outcome === "pass"
      ? { goal_summary: goal, product_review: "standalone" }
      : {}),
    ...(input.blocker_decision === "retry"
      ? { retry_summary: "The required service is available again." }
      : {}),
    ...(input.closure_decision === "approved"
      ? { closure_summary: "The export needs a revised data contract." }
      : {}),
    ...(PLAN_WRITERS.has(nodeId) && input.repair_outcome !== "replan"
      ? { plan_units: ONE_UNIT }
      : {}),
    ...(blocker && input[blocker[0]] === blocker[1]
      ? { blocker_summary: "The service the change depends on is unavailable" }
      : {}),
    ...(nodeId === "review-unit-completeness" && input.review_outcome === "pass"
      ? {
          unit_result_summary: "The unit is implemented and verified",
          candidate_ref: "tree:c23d486",
        }
      : {}),
    ...(nodeId === "review-final-semantics" && input.review_outcome === "pass"
      ? { candidate_ref: wholeChange }
      : {}),
    ...(nodeId === "create-final-report"
      ? {
          final_report_url: "https://final.static.report.example/",
          outcome_summary: "The requested change is delivered",
          limitations_summary: "None",
        }
      : {}),
  };
}

function withOutputs(
  workflow: WorkflowGraph,
  nodeId: string,
  item: Record<string, unknown>,
): Record<string, unknown> {
  const answer: Record<string, unknown> = {
    ...progressOutputsFor(workflow, nodeId),
    ...readerOutputsFor(nodeId, item),
    ...item,
  };
  // The unit count now follows the plan's units; activation returns only the cursor.
  if (nodeId === "activate-reviewed-plan") delete answer.total_steps;
  return answer;
}

function addProgressOutputs(workflow: WorkflowGraph, nodeId: string, input: MockInput): MockInput {
  if (Array.isArray(input)) return input.map((item) => withOutputs(workflow, nodeId, item));
  if (typeof input === "function") {
    return (context: MockInputContext) => withOutputs(workflow, nodeId, input(context));
  }
  return withOutputs(workflow, nodeId, input);
}

async function runScenario(
  workflow: WorkflowGraph,
  scenario: TestScenario,
  options?: Parameters<typeof runScenarioBase>[2],
): ReturnType<typeof runScenarioBase> {
  return runScenarioBase(
    workflow,
    {
      ...scenario,
      mockInputs: Object.fromEntries(
        Object.entries(scenario.mockInputs).map(([nodeId, input]) => [
          nodeId,
          addProgressOutputs(workflow, nodeId, input),
        ]),
      ),
    },
    options,
  );
}

function flow(
  name: string,
  overrides: Record<string, MockInput>,
  reaches: string[],
  avoids: string[] = [],
  options: Pick<TestScenario, "teleportAfter"> = {},
): TestScenario {
  return {
    name,
    mockInputs: { ...ordinaryInputs(), ...overrides },
    expect: { status: "completed", reaches, avoids, maxSteps: 220 },
    ...options,
  };
}

/** Same run with the mode that routes around the requirements gate. */
function autonomousInputs(overrides: Record<string, MockInput> = {}): Record<string, MockInput> {
  return {
    "capture-task-and-context": {
      workspace_path: "./moira-ws/example",
      operating_mode: "autonomous",
      visual_validation_preference: "disabled",
    },
    "prepare-plan-unit-implementation": {
      preparation_outcome: "ready",
      visual_mode: "disabled",
      approval_required: false,
    },
    ...overrides,
  };
}

const approvedPlan: MockInput = {
  plan_approval: "yes",
};

const activatedPlan: MockInput = {
  current_step_index: 1,
  total_steps: 1,
  vcs_commits_authorized: false,
};

const samplePlan = { review_outcome: "pass", product_review: "sample_and_final" };
const sample = "tree:383c25c";
const correctedSample = "tree:d3345a2";
const acceptedSample = "tree:e83bec5";
const limitation = "Usability on touch screens still needs product review.";
const limitedHandoff = { ...handoff, next_owner: "Product lead", handoff_summary: limitation };

function decision(
  outcome: "accept" | "repair" | "evidence" | "replan" | "limited",
  ref: string,
  plan: number,
  unit: number,
) {
  return {
    decision: outcome,
    reviewed_ref: ref,
    reviewed_plan: plan,
    reviewed_unit: unit,
    decision_file: `./moira-ws/example/decisions/${plan}-${unit}-${ref.slice(5)}-${outcome}.md`,
  };
}

const firstApproval = decision("accept", sample, 1, 1);
const sampleRepair = decision("repair", correctedSample, 1, 1);
const sampleReplan = decision("replan", sample, 1, 1);
const finalReplan = decision("replan", wholeChange, 2, 1);
const limited = decision("limited", wholeChange, 1, 1);
const sampleRoute = "user feedback invalidates a sample approval and the lead returns the repair";
const acceptedRoute =
  "an accepted autonomous sample permits the next unit and still needs final review";
const replanRoute =
  "a change of concept at either product decision reopens planning in the same run";
const limitedRoute =
  "a final-only contract can deliver limited engineering work after stronger evidence";
const activationRoute = "an out-of-range activation must be corrected before any unit or VCS work";
const carriedRoute = "removing the only remaining unit preserves the completed work for validation";
const sampleRecoveryRoutes = [
  ["interactive", "notify-plan-approval"],
  ["autonomous", "notify-implementation-started"],
].map(([mode, announcement]) => ({
  name: `${mode} plan needs an open sample before announcement`,
  interactive: mode === "interactive",
  announcement,
}));

function withdrawSecondUnit(approvalRequired = true): Record<string, MockInput> {
  const ready = {
    preparation_outcome: "ready",
    visual_mode: "disabled",
    approval_required: approvalRequired,
  };
  return {
    "create-plan": { plan_units: TWO_UNITS },
    "prepare-plan-unit-implementation": [
      ready,
      { preparation_outcome: "replan", blocker_summary: "The owner withdrew the second unit" },
      ready,
    ],
    "revise-plan-for-replan": { plan_units: ONE_UNIT },
  };
}

const blockerRoute =
  "autonomous retries announce each changed state before resuming the blocked work";
const blockers = [
  ["health", "assess-project-health", "wait-for-health-state-change"],
  ["runtime", "validate-runtime", "wait-for-runtime-state-change"],
  ["expensive", "validate-expensive", "wait-for-expensive-state-change"],
  ["feature", "validate-feature-wide", "wait-for-feature-state-change"],
  ["finalization", "finalize-feature", "resolve-finalization-blocker"],
] as const;

const scenarios: TestScenario[] = [
  flow(
    activationRoute,
    {
      "create-plan": { plan_units: TWO_UNITS },
      "activate-reviewed-plan": ({ variables, visitCount }) => {
        expect(variables.completed_units).toBe(0);
        return [
          { current_step_index: 3, vcs_commits_authorized: true },
          { current_step_index: 2, vcs_commits_authorized: true },
          activatedPlan,
        ][visitCount];
      },
    },
    ["prepare-plan-unit-implementation", "advance-plan-unit", "end"],
    ["checkpoint-plan-unit", "finalize-feature"],
  ),
  flow(
    carriedRoute,
    {
      ...withdrawSecondUnit(),
      "activate-reviewed-plan": ({ variables, visitCount }) => {
        expect(variables.completed_units).toBe([0, 1, 1][visitCount]);
        return { ...activatedPlan, current_step_index: [1, 2, 1][visitCount] };
      },
    },
    ["revise-plan-for-replan", "validate-feature-wide", "review-final-semantics", "end"],
  ),
  flow(
    "a fully carried plan can still receive final product review",
    {
      ...withdrawSecondUnit(),
      "review-plan": { review_outcome: "pass", product_review: "final" },
      "decide-product": decision("accept", wholeChange, 2, 1),
    },
    ["revise-plan-for-replan", "validate-feature-wide", "decide-product", "end"],
    ["repair-plan", "decide-sample"],
  ),
  ...sampleRecoveryRoutes.map(({ name, interactive }) =>
    flow(
      name,
      {
        ...(interactive ? {} : autonomousInputs()),
        ...withdrawSecondUnit(interactive),
        "review-plan": [{ review_outcome: "pass" }, samplePlan, samplePlan],
        "repair-plan": {
          repair_outcome: "changed",
          plan_units: [...ONE_UNIT, { title: "Demonstrate the revised export on one dataset" }],
        },
        "activate-reviewed-plan": [activatedPlan, { ...activatedPlan, current_step_index: 2 }],
        "review-unit-completeness": [sample, acceptedSample].map((candidate_ref) => ({
          review_outcome: "pass",
          candidate_ref,
        })),
        "decide-sample": decision("accept", acceptedSample, 2, 2),
        "decide-product": decision("accept", wholeChange, 2, 2),
      },
      ["repair-plan", "decide-sample", "decide-product", "end"],
    ),
  ),
  flow(
    acceptedRoute,
    autonomousInputs({
      "create-plan": { plan_units: TWO_UNITS },
      "review-plan": samplePlan,
      "activate-reviewed-plan": { ...activatedPlan, vcs_commits_authorized: true },
      "review-unit-completeness": [sample, wholeChange].map((candidate_ref) => ({
        review_outcome: "pass",
        candidate_ref,
      })),
      "decide-sample": firstApproval,
      "decide-product": decision("accept", wholeChange, 1, 2),
    }),
    ["decide-sample", "advance-plan-unit", "decide-product", "finalize-feature", "end"],
    [
      "repair-user-feedback",
      "approve-plan",
      "review-plan-unit-with-user",
      "report-and-accept-feature",
    ],
  ),
  flow(
    sampleRoute,
    {
      "create-plan": { plan_units: TWO_UNITS },
      "review-plan": samplePlan,
      "review-unit-completeness": [sample, correctedSample, acceptedSample, wholeChange].map(
        (candidate_ref) => ({ review_outcome: "pass", candidate_ref }),
      ),
      "decide-sample": ({ directive, visitCount }) => {
        expect(directive).toContain(
          [sample, correctedSample, correctedSample, acceptedSample][visitCount],
        );
        return [
          firstApproval,
          firstApproval,
          sampleRepair,
          decision("accept", acceptedSample, 1, 1),
        ][visitCount];
      },
      "repair-user-feedback": ({ directive, visitCount }) => {
        expect(directive).toContain(["user-feedback.md", sampleRepair.decision_file][visitCount]);
        return { resolution: "in_plan" };
      },
      "review-plan-unit-with-user": [
        { acceptance_decision: "rejected", user_feedback: "Export only the selected rows" },
        { acceptance_decision: "accepted" },
        { acceptance_decision: "accepted" },
      ],
      "decide-product": decision("accept", wholeChange, 1, 2),
    },
    ["decide-sample", "repair-user-feedback", "advance-plan-unit", "decide-product", "end"],
  ),
  flow(
    replanRoute,
    autonomousInputs({
      "review-plan": samplePlan,
      "revise-plan-for-replan": ({ directive, visitCount }) => {
        expect(directive).toContain([sampleReplan, finalReplan][visitCount].decision_file);
        return { plan_units: [ONE_UNIT, TWO_UNITS][visitCount] };
      },
      "activate-reviewed-plan": ({ variables, visitCount }) => {
        expect(variables.completed_units).toBe([0, 0, 1, 1][visitCount]);
        return { ...activatedPlan, current_step_index: [1, 1, 1, 2][visitCount] };
      },
      "review-unit-completeness": [sample, sample, sample, acceptedSample].map((candidate_ref) => ({
        review_outcome: "pass",
        candidate_ref,
      })),
      "decide-sample": [
        sampleReplan,
        firstApproval,
        decision("evidence", sample, 2, 1),
        decision("accept", sample, 2, 1),
        decision("accept", acceptedSample, 3, 1),
        decision("accept", acceptedSample, 3, 2),
      ],
      "review-final-semantics": [wholeChange, acceptedSample].map((candidate_ref, index) => ({
        review_outcome: "pass",
        gaps_count: 0,
        review_file: `./moira-ws/example/final-reviews/00${index + 1}/review.md`,
        candidate_ref,
      })),
      "decide-product": ({ directive, visitCount }) => {
        expect(directive).toContain([wholeChange, acceptedSample][visitCount]);
        return [
          finalReplan,
          {
            ...decision("accept", acceptedSample, 3, 2),
            decision_file: "./moira-ws/example/decisions/final-3-2.md",
          },
        ][visitCount];
      },
      "reconcile-completion": { ...handoff, result_ref: acceptedSample },
    }),
    ["decide-sample", "decide-product", "revise-plan-for-replan", "end"],
    ["repair-user-feedback", "review-plan-unit-with-user", "report-and-accept-feature"],
  ),
  flow(
    limitedRoute,
    autonomousInputs({
      "review-plan": { review_outcome: "pass", product_review: "final" },
      "decide-product": [
        decision("accept", sample, 1, 1),
        decision("accept", wholeChange, 2, 1),
        decision("accept", wholeChange, 1, 2),
        decision("evidence", wholeChange, 1, 1),
        limited,
      ],
      "create-final-report": ({ directive }) => {
        expect(directive).toContain(limited.decision_file);
        return { limitations_summary: limitation };
      },
      "reconcile-completion": limitedHandoff,
    }),
    ["decide-product", "create-final-report", "reconcile-completion", "end"],
    ["decide-sample", "report-and-accept-feature", "checkpoint-plan-unit", "finalize-feature"],
  ),
  flow(
    blockerRoute,
    autonomousInputs({
      "activate-reviewed-plan": { ...activatedPlan, vcs_commits_authorized: true },
      ...Object.fromEntries(
        blockers.map(([, source]) => {
          const [field, blocked] = BLOCKER_OUTCOMES[source];
          return [source, [{ [field]: blocked }, { [field]: "pass" }]];
        }),
      ),
    }),
    [...blockers.map(([id]) => `notify-${id}-retry`), "end"],
    blockers.map(([id]) => `notify-${id}-blocker`),
  ),
  flow(
    "autonomous run reaches the final report without a requirements gate",
    autonomousInputs(),
    [
      "route-operating-mode-requirements",
      "assess-project-health",
      "route-plan-activation-mode",
      "activate-reviewed-plan",
      "create-final-report",
      "end",
    ],
    [
      "confirm-requirements",
      "revise-requirements",
      "approve-plan",
      "review-plan-unit-with-user",
      "report-and-accept-feature",
      "decide-sample",
      "decide-product",
    ],
  ),
  flow(
    "delegated completeness review sends an incomplete unit back through the cheap gate",
    {
      "review-unit-completeness": [
        { review_outcome: "repair" },
        { review_outcome: "pass" },
        { review_outcome: "pass" },
      ],
    },
    ["review-unit-completeness", "repair-unit-completeness", "validate-cheap", "end"],
  ),
  flow(
    "teleport replan rebuilds the plan and returns to implementation",
    {
      "activate-reviewed-plan": [activatedPlan, activatedPlan],
      "teleport-replan": {
        replan_rationale: "R".repeat(8000),
      },
    },
    [
      "teleport-replan",
      "advance-plan-revision-for-teleport",
      "revise-plan-for-teleport",
      "review-plan",
      "implement-plan-unit",
      "end",
    ],
    ["revise-plan-for-replan"],
    { teleportAfter: { afterNode: "implement-plan-unit", teleportTo: "teleport-replan" } },
  ),
  flow(
    "ordinary code task without VCS side effects",
    {},
    [
      "prepare-plan-unit-implementation",
      "implement-plan-unit",
      "complete-plan-unit",
      "validate-cheap",
      "review-test-adequacy",
      "review-architecture",
      "end",
    ],
    ["decide-sample", "decide-product", "finalize-feature", "end-aborted"],
  ),
  flow(
    "html report reuses visual evidence and notifies without unit approval",
    {
      "prepare-plan-unit-implementation": {
        preparation_outcome: "ready",
        visual_mode: "html_report",
        approval_required: false,
      },
    },
    [
      "validate-runtime",
      "route-unit-html-report",
      "create-and-upload-step-report",
      "notify-report-ready",
      "route-checkpoint-authority",
      "create-final-report",
      "end",
    ],
    ["route-unit-approval-required", "notify-unit-approval", "review-plan-unit-with-user"],
  ),
  flow(
    "an autonomous replan announces closure after the agent decides",
    autonomousInputs({
      "review-architecture": [{ review_outcome: "replan" }, { review_outcome: "pass" }],
    }),
    [
      "route-closure-mode",
      "approve-current-unit-closure",
      "notify-unit-closure-agent",
      "revise-plan-for-replan",
      "end",
    ],
    ["notify-unit-closure"],
  ),
  flow(
    "a unit with both a report and an approval sends one message with the report link",
    {
      "prepare-plan-unit-implementation": {
        preparation_outcome: "ready",
        visual_mode: "html_report",
        approval_required: true,
      },
    },
    [
      "create-and-upload-step-report",
      "notify-unit-approval-report",
      "review-plan-unit-with-user",
      "end",
    ],
    ["notify-report-ready", "route-unit-approval-required", "notify-unit-approval"],
  ),
  flow(
    "screenshot validation runs without an HTML report or unit approval",
    {
      "prepare-plan-unit-implementation": {
        preparation_outcome: "ready",
        visual_mode: "screenshots",
        approval_required: false,
      },
    },
    [
      "validate-runtime",
      "route-unit-html-report",
      "route-unit-approval-required",
      "create-final-report",
      "end",
    ],
    [
      "create-and-upload-step-report",
      "notify-report-ready",
      "notify-unit-approval",
      "review-plan-unit-with-user",
    ],
  ),
  flow(
    "preparation replans before implementation or validation",
    {
      "prepare-plan-unit-implementation": [
        { preparation_outcome: "replan" },
        {
          preparation_outcome: "ready",
          visual_mode: "disabled",
          approval_required: true,
        },
      ],
      "approve-plan": [approvedPlan, approvedPlan],
    },
    ["prepare-plan-unit-implementation", "approve-current-unit-closure", "review-plan", "end"],
  ),
  flow(
    "producer completion can replan before cheap validation",
    {
      "complete-plan-unit": [{ completion_outcome: "replan" }, { completion_outcome: "ready" }],
      "approve-plan": [approvedPlan, approvedPlan],
    },
    ["complete-plan-unit", "approve-current-unit-closure", "review-plan", "end"],
  ),
  flow("producer completion creates a correction opportunity before cheap validation", {}, [
    "implement-plan-unit",
    "complete-plan-unit",
    "validate-cheap",
    "end",
  ]),
  flow(
    "requirements rejection and plan repair remain durable",
    {
      "confirm-requirements": [
        { requirements_approval: "no", user_feedback: "Keep the API stable" },
        { requirements_approval: "yes" },
      ],
      "review-plan": [
        { review_outcome: "repair" },
        { review_outcome: "pass" },
        { review_outcome: "pass" },
      ],
      "approve-plan": [
        { plan_approval: "no", user_feedback: "Split the risky outcome" },
        approvedPlan,
      ],
    },
    ["revise-requirements", "repair-plan", "revise-plan-after-rejection", "end"],
  ),
  flow(
    "repository baseline failure enters approved planning without pre-plan repair",
    { "assess-project-health": { health_outcome: "repository_failure" } },
    ["assess-project-health", "create-plan", "end"],
  ),
  flow(
    "external baseline blocker retries only after a decision",
    {
      "assess-project-health": [{ health_outcome: "external_blocker" }, { health_outcome: "pass" }],
    },
    ["wait-for-health-state-change", "create-plan", "end"],
  ),
  flow(
    "external baseline blocker can end the workflow truthfully",
    {
      "assess-project-health": { health_outcome: "external_blocker" },
      "wait-for-health-state-change": { blocker_decision: "end_workflow" },
    },
    ["wait-for-health-state-change", "end-aborted"],
    ["create-plan", "review-final-semantics"],
  ),
  flow(
    "cheap test and architecture repairs invalidate all later evidence",
    {
      "validate-cheap": [
        { issues_count: 1 },
        { issues_count: 0 },
        { issues_count: 0 },
        { issues_count: 0 },
      ],
      "repair-cheap-validation": { repair_outcome: "changed", mutation_scope: "product" },
      "review-test-adequacy": [
        { review_outcome: "repair" },
        { review_outcome: "pass" },
        { review_outcome: "pass" },
      ],
      "repair-test-adequacy": { repair_outcome: "changed", mutation_scope: "product" },
      "review-architecture": [{ review_outcome: "repair" }, { review_outcome: "pass" }],
      "repair-architecture": { repair_outcome: "changed", mutation_scope: "product" },
    },
    ["repair-cheap-validation", "repair-test-adequacy", "repair-architecture", "end"],
  ),
  flow(
    "a contained test repair goes back to the gate that raised it",
    {
      "review-test-adequacy": [
        { review_outcome: "repair" },
        { review_outcome: "pass" },
        { review_outcome: "pass" },
      ],
      "repair-test-adequacy": { repair_outcome: "changed", mutation_scope: "verification_only" },
    },
    ["repair-test-adequacy", "review-test-adequacy", "end"],
  ),
  flow(
    "a contained architecture repair goes back to the architecture gate",
    {
      "review-architecture": [{ review_outcome: "repair" }, { review_outcome: "pass" }],
      "repair-architecture": { repair_outcome: "changed", mutation_scope: "gate_local" },
    },
    ["repair-architecture", "review-architecture", "end"],
  ),
  flow(
    "a contained completeness repair goes back to the same reviewer",
    {
      "review-unit-completeness": [
        { review_outcome: "repair" },
        { review_outcome: "pass" },
        { review_outcome: "pass" },
      ],
      "repair-unit-completeness": { repair_outcome: "changed", mutation_scope: "gate_local" },
    },
    [
      "repair-unit-completeness",
      "mark-current-evidence-iteration",
      "review-unit-completeness",
      "end",
    ],
  ),
  flow(
    "architecture replan requires approved closure and a new reviewed plan",
    {
      "review-architecture": [
        { review_outcome: "replan" },
        { review_outcome: "pass" },
        { review_outcome: "pass" },
      ],
      "revise-plan-for-replan": { plan_units: TWO_UNITS },
    },
    [
      "approve-current-unit-closure",
      "revise-plan-for-replan",
      "review-plan",
      "advance-plan-unit",
      "end",
    ],
  ),
  flow(
    "closure end_workflow cannot advance the approved cursor",
    {
      "review-architecture": [{ review_outcome: "replan" }, { review_outcome: "pass" }],
      "approve-current-unit-closure": { closure_decision: "end_workflow" },
    },
    ["approve-current-unit-closure", "end-aborted"],
    ["revise-plan-for-replan"],
  ),
  flow(
    "runtime repository failure repairs and runtime external blocker retries",
    {
      "validate-runtime": [
        { validation_outcome: "repository_failure" },
        { validation_outcome: "external_blocker" },
        { validation_outcome: "pass" },
      ],
      "repair-runtime": { repair_outcome: "changed", mutation_scope: "product" },
    },
    ["repair-runtime", "wait-for-runtime-state-change", "end"],
  ),
  flow(
    "runtime external blocker can end the workflow",
    {
      "validate-runtime": { validation_outcome: "external_blocker" },
      "wait-for-runtime-state-change": { blocker_decision: "end_workflow" },
    },
    ["wait-for-runtime-state-change", "end-aborted"],
    ["validate-expensive"],
  ),
  flow(
    "expensive repository failure repairs and external blocker retries",
    {
      "validate-expensive": [
        { validation_outcome: "repository_failure" },
        { validation_outcome: "external_blocker" },
        { validation_outcome: "pass" },
      ],
      "repair-expensive": { repair_outcome: "changed", mutation_scope: "product" },
    },
    ["repair-expensive", "wait-for-expensive-state-change", "end"],
  ),
  flow(
    "expensive external blocker can end the workflow",
    {
      "validate-expensive": { validation_outcome: "external_blocker" },
      "wait-for-expensive-state-change": { blocker_decision: "end_workflow" },
    },
    ["wait-for-expensive-state-change", "end-aborted"],
    ["review-plan-unit-with-user"],
  ),
  flow(
    "per-unit rejection can repair within the approved plan",
    {
      "review-plan-unit-with-user": [
        { acceptance_decision: "rejected", user_feedback: "The result is incorrect" },
        { acceptance_decision: "accepted" },
      ],
      "repair-user-feedback": { resolution: "in_plan" },
    },
    ["repair-user-feedback", "advance-evidence-iteration", "end"],
  ),
  flow(
    "material per-unit feedback creates a reviewed plan revision",
    {
      "review-plan-unit-with-user": [
        { acceptance_decision: "rejected", user_feedback: "Add a new public contract" },
        { acceptance_decision: "accepted" },
        { acceptance_decision: "accepted" },
      ],
      "repair-user-feedback": { resolution: "replan" },
      "revise-plan-for-replan": { plan_units: TWO_UNITS },
    },
    ["repair-user-feedback", "advance-plan-revision-for-replan", "review-plan", "end"],
  ),
  flow(
    "multiple approved units advance without a report-only turn",
    {
      "create-plan": { plan_units: TWO_UNITS },
    },
    ["advance-plan-unit", "update-unit-documentation", "end"],
  ),
  flow(
    "documentation discovery of a product defect restarts product evidence",
    {
      "update-unit-documentation": [
        { documentation_outcome: "product_repair" },
        { documentation_outcome: "ready" },
      ],
    },
    ["update-unit-documentation", "advance-evidence-iteration", "validate-cheap", "end"],
  ),
  flow(
    "documentation discovery of an invalid plan returns through approved replanning",
    {
      "update-unit-documentation": [
        { documentation_outcome: "replan" },
        { documentation_outcome: "ready" },
      ],
      "approve-plan": [approvedPlan, approvedPlan],
    },
    [
      "update-unit-documentation",
      "approve-current-unit-closure",
      "advance-plan-revision-for-replan",
      "revise-plan-for-replan",
      "end",
    ],
  ),
  flow(
    "feature-wide and final semantic defects repair through stale gates",
    {
      "revise-plan-for-replan": [
        { plan_units: TWO_UNITS },
        { plan_units: [...TWO_UNITS, { title: "Handle the missing export format" }] },
      ],
      "activate-reviewed-plan": [1, 2, 3].map((current_step_index) => ({
        ...activatedPlan,
        current_step_index,
      })),
      "validate-feature-wide": [
        { validation_outcome: "repository_failure" },
        { validation_outcome: "pass" },
        { validation_outcome: "pass" },
      ],
      "review-final-semantics": [
        {
          review_outcome: "repair",
          gaps_count: 1,
          review_file: "./moira-ws/example/final-reviews/001/review.md",
        },
        {
          review_outcome: "pass",
          gaps_count: 0,
          review_file: "./moira-ws/example/final-reviews/002/review.md",
        },
      ],
      "repair-feature-validation": { repair_outcome: "replan" },
      "repair-final-semantics": {
        repair_outcome: "replan",
        result_file: "./moira-ws/example/final-reviews/001/reassessment.md",
      },
    },
    ["repair-feature-validation", "repair-final-semantics", "end"],
  ),
  flow(
    "feature-wide external blocker retries or aborts without repository repair",
    {
      "validate-feature-wide": [
        { validation_outcome: "external_blocker" },
        { validation_outcome: "pass" },
      ],
    },
    ["wait-for-feature-state-change", "review-final-semantics", "end"],
  ),
  flow(
    "feature-wide external blocker can end the workflow",
    {
      "validate-feature-wide": { validation_outcome: "external_blocker" },
      "wait-for-feature-state-change": { blocker_decision: "end_workflow" },
    },
    ["wait-for-feature-state-change", "end-aborted"],
    ["review-final-semantics"],
  ),
  flow(
    "authorized finalization repairs repository failure before retry",
    {
      "activate-reviewed-plan": { ...activatedPlan, vcs_commits_authorized: true },
      "finalize-feature": [
        { finalization_outcome: "repository_failure" },
        { finalization_outcome: "pass" },
      ],
    },
    ["repair-finalization-repository", "validate-cheap", "finalize-feature", "end"],
  ),
  flow(
    "authorized finalization external blocker can finish without finalization",
    {
      "activate-reviewed-plan": { ...activatedPlan, vcs_commits_authorized: true },
      "finalize-feature": { finalization_outcome: "external_blocker" },
      "resolve-finalization-blocker": { blocker_decision: "finish_without_finalization" },
    },
    ["resolve-finalization-blocker", "notify-workflow-finished-without-finalization", "end"],
  ),
  flow(
    "authorized finalization external blocker retries after changed state",
    {
      "activate-reviewed-plan": { ...activatedPlan, vcs_commits_authorized: true },
      "finalize-feature": [
        { finalization_outcome: "external_blocker" },
        { finalization_outcome: "pass" },
      ],
      "resolve-finalization-blocker": { blocker_decision: "retry" },
    },
    ["resolve-finalization-blocker", "finalize-feature", "end"],
  ),
  flow(
    "authorized finalization external blocker can end the workflow",
    {
      "activate-reviewed-plan": { ...activatedPlan, vcs_commits_authorized: true },
      "finalize-feature": { finalization_outcome: "external_blocker" },
      "resolve-finalization-blocker": { blocker_decision: "end_workflow" },
    },
    ["resolve-finalization-blocker", "end-aborted"],
    ["end"],
  ),
  flow(
    "final user rejection returns to reviewed planning",
    {
      "report-and-accept-feature": [
        { feature_decision: "rejected", user_feedback: "One requirement remains" },
        { feature_decision: "accepted" },
      ],
      "revise-plan-after-feedback": { plan_units: TWO_UNITS },
      "activate-reviewed-plan": [activatedPlan, { ...activatedPlan, current_step_index: 2 }],
    },
    ["revise-plan-after-feedback", "review-plan", "end"],
  ),
  flow(
    "a contained finalization repair returns to reconciliation instead of the whole chain",
    {
      "activate-reviewed-plan": { ...activatedPlan, vcs_commits_authorized: true },
      "finalize-feature": [
        { finalization_outcome: "repository_failure" },
        { finalization_outcome: "pass" },
      ],
      "repair-finalization-repository": { repair_outcome: "gate_local" },
    },
    ["repair-finalization-repository", "finalize-feature", "end"],
    ["advance-evidence-iteration"],
  ),
  flow(
    "contained feature-wide and final-semantic repairs return to their own gates",
    {
      "validate-feature-wide": [
        { validation_outcome: "repository_failure" },
        { validation_outcome: "pass" },
      ],
      "review-final-semantics": [
        {
          review_outcome: "repair",
          gaps_count: 1,
          review_file: "./moira-ws/example/final-reviews/001/review.md",
        },
        {
          review_outcome: "pass",
          gaps_count: 0,
          review_file: "./moira-ws/example/final-reviews/001/review.md",
        },
      ],
      "repair-feature-validation": { repair_outcome: "gate_local" },
      "repair-final-semantics": {
        repair_outcome: "gate_local",
        result_file: "./moira-ws/example/final-reviews/001/repair.md",
      },
    },
    [
      "repair-feature-validation",
      "validate-feature-wide",
      "repair-final-semantics",
      "review-final-semantics",
      "end",
    ],
    ["advance-evidence-iteration"],
  ),
  flow(
    "plan reviewer can reject an invalid criterion before implementation",
    {
      "review-plan": [{ review_outcome: "replan" }, { review_outcome: "pass" }],
      "approve-plan": [approvedPlan, approvedPlan],
    },
    ["review-plan", "advance-plan-revision-for-replan", "end"],
  ),
  flow(
    "plan repair can discover that replanning is required",
    {
      "review-plan": [{ review_outcome: "repair" }, { review_outcome: "pass" }],
      "repair-plan": { repair_outcome: "replan" },
      "approve-plan": [approvedPlan, approvedPlan],
    },
    ["repair-plan", "advance-plan-revision-for-replan", "end"],
  ),
  flow(
    "cheap verification-only repair restarts verification without a new product iteration",
    {
      "validate-cheap": [{ issues_count: 1 }, { issues_count: 0 }, { issues_count: 0 }],
      "repair-cheap-validation": {
        repair_outcome: "changed",
        mutation_scope: "verification_only",
      },
    },
    ["repair-cheap-validation", "mark-verification-only-iteration", "review-architecture", "end"],
  ),
  flow(
    "cheap repair can require replanning",
    {
      "validate-cheap": [{ issues_count: 1 }, { issues_count: 0 }],
      "repair-cheap-validation": { repair_outcome: "replan" },
      "approve-plan": [approvedPlan, approvedPlan],
    },
    ["repair-cheap-validation", "approve-current-unit-closure", "end"],
  ),
  flow(
    "test reviewer can reject an undecidable criterion",
    {
      "review-test-adequacy": [{ review_outcome: "replan" }, { review_outcome: "pass" }],
      "approve-plan": [approvedPlan, approvedPlan],
    },
    ["review-test-adequacy", "approve-current-unit-closure", "end"],
  ),
  flow(
    "test repair can require replanning instead of adding a meta-validator",
    {
      "review-test-adequacy": [{ review_outcome: "repair" }, { review_outcome: "pass" }],
      "repair-test-adequacy": { repair_outcome: "replan" },
      "approve-plan": [approvedPlan, approvedPlan],
    },
    ["repair-test-adequacy", "approve-current-unit-closure", "end"],
  ),
  flow(
    "architecture repair can require replanning",
    {
      "review-architecture": [{ review_outcome: "repair" }, { review_outcome: "pass" }],
      "repair-architecture": { repair_outcome: "replan" },
      "approve-plan": [approvedPlan, approvedPlan],
    },
    ["repair-architecture", "approve-current-unit-closure", "end"],
  ),
  flow(
    "runtime verification-only repair reruns downstream gates without architecture",
    {
      "validate-runtime": [
        { validation_outcome: "repository_failure" },
        { validation_outcome: "pass" },
        { validation_outcome: "pass" },
      ],
      "repair-runtime": { repair_outcome: "changed", mutation_scope: "verification_only" },
    },
    ["repair-runtime", "mark-verification-only-iteration", "validate-expensive", "end"],
  ),
  flow(
    "runtime repair can require replanning",
    {
      "validate-runtime": [
        { validation_outcome: "repository_failure" },
        { validation_outcome: "pass" },
      ],
      "repair-runtime": { repair_outcome: "replan" },
      "approve-plan": [approvedPlan, approvedPlan],
    },
    ["repair-runtime", "approve-current-unit-closure", "end"],
  ),
  flow(
    "expensive verification-only repair reruns runtime and expensive validation",
    {
      "validate-expensive": [
        { validation_outcome: "repository_failure" },
        { validation_outcome: "pass" },
        { validation_outcome: "pass" },
      ],
      "repair-expensive": { repair_outcome: "changed", mutation_scope: "verification_only" },
    },
    ["repair-expensive", "mark-verification-only-iteration", "validate-runtime", "end"],
  ),
  flow(
    "expensive repair can require replanning",
    {
      "validate-expensive": [
        { validation_outcome: "repository_failure" },
        { validation_outcome: "pass" },
      ],
      "repair-expensive": { repair_outcome: "replan" },
      "approve-plan": [approvedPlan, approvedPlan],
    },
    ["repair-expensive", "approve-current-unit-closure", "end"],
  ),
  flow(
    "completeness reviewer can require replanning",
    {
      "review-unit-completeness": [{ review_outcome: "replan" }, { review_outcome: "pass" }],
      "approve-plan": [approvedPlan, approvedPlan],
    },
    ["review-unit-completeness", "approve-current-unit-closure", "end"],
  ),
  flow(
    "completeness verification repair reruns the validation chain",
    {
      "review-unit-completeness": [
        { review_outcome: "repair" },
        { review_outcome: "pass" },
        { review_outcome: "pass" },
      ],
      "repair-unit-completeness": {
        repair_outcome: "changed",
        mutation_scope: "verification_only",
      },
    },
    ["repair-unit-completeness", "mark-verification-only-iteration", "validate-runtime", "end"],
  ),
  flow(
    "completeness repair can require replanning",
    {
      "review-unit-completeness": [{ review_outcome: "repair" }, { review_outcome: "pass" }],
      "repair-unit-completeness": { repair_outcome: "replan" },
      "approve-plan": [approvedPlan, approvedPlan],
    },
    ["repair-unit-completeness", "approve-current-unit-closure", "end"],
  ),
  flow(
    "final semantic reviewer can require replanning",
    {
      "revise-plan-for-replan": { plan_units: TWO_UNITS },
      "activate-reviewed-plan": [activatedPlan, { ...activatedPlan, current_step_index: 2 }],
      "review-final-semantics": [
        {
          review_outcome: "replan",
          gaps_count: 1,
          review_file: "./moira-ws/example/final-reviews/001/review.md",
        },
        {
          review_outcome: "pass",
          gaps_count: 0,
          review_file: "./moira-ws/example/final-reviews/002/review.md",
        },
      ],
      "approve-plan": [approvedPlan, approvedPlan],
    },
    ["review-final-semantics", "advance-plan-revision-for-replan", "end"],
  ),
  flow(
    "finalization repair can require replanning",
    {
      "revise-plan-for-replan": { plan_units: TWO_UNITS },
      "activate-reviewed-plan": [
        { ...activatedPlan, vcs_commits_authorized: true },
        { ...activatedPlan, current_step_index: 2, vcs_commits_authorized: true },
      ],
      "finalize-feature": [
        { finalization_outcome: "repository_failure" },
        { finalization_outcome: "pass" },
      ],
      "repair-finalization-repository": { repair_outcome: "replan" },
    },
    ["repair-finalization-repository", "advance-plan-revision-for-replan", "end"],
  ),
];

describe("software-development-flow", () => {
  let workflow: WorkflowGraph;

  beforeAll(() => {
    workflow = loadWorkflow();
  });

  test.each<[string, Record<string, MockInput>, Pick<TestScenario, "teleportAfter">]>([
    ["revise-plan-for-replan", withdrawSecondUnit(), {}],
    [
      "repair-plan",
      {
        ...withdrawSecondUnit(),
        "review-plan": [{ review_outcome: "pass" }, { review_outcome: "repair" }],
      },
      {},
    ],
    [
      "revise-plan-after-rejection",
      {
        ...withdrawSecondUnit(),
        "approve-plan": [approvedPlan, { plan_approval: "no", user_feedback: "Keep the guide" }],
      },
      {},
    ],
    [
      "revise-plan-for-teleport",
      { "create-plan": { plan_units: TWO_UNITS } },
      { teleportAfter: { afterNode: "advance-plan-unit", teleportTo: "teleport-replan" } },
    ],
    [
      "revise-plan-after-feedback",
      {
        "report-and-accept-feature": { feature_decision: "rejected", user_feedback: "Add a guide" },
      },
      {},
    ],
  ])("%s rejects replacing a completed unit before review", async (writer, inputs, options) => {
    const result = await runScenario(
      workflow,
      flow(
        "credit the unimplemented documentation as the completed first unit",
        {
          ...inputs,
          [writer]: {
            ...(writer === "repair-plan" ? { repair_outcome: "changed" } : {}),
            plan_units: [TWO_UNITS[1]],
          },
        },
        [writer],
        [],
        options,
      ),
      { engineSetup: useScenarioMaterializeGrant },
    );
    expect(result.error).toContain(`Input validation failed for node '${writer}'`);
    expect(result.error).toContain("protected plan prefix item 0 differs from current context");
    const revision = result.visitedNodes.indexOf(writer);
    expect(revision).toBeGreaterThan(0);
    expect(result.visitedNodes.slice(revision)).not.toContain("review-plan");
  });

  test("a reviewed sample must stop for a decision before the next unit", async () => {
    const result = await runScenario(
      workflow,
      flow(
        "first unit is a sample",
        autonomousInputs({
          "create-plan": { plan_units: TWO_UNITS },
          "review-plan": samplePlan,
          "review-unit-completeness": { review_outcome: "pass", candidate_ref: sample },
          "decide-sample": { ...firstApproval, decision_file: "" },
        }),
        ["decide-sample"],
      ),
      { engineSetup: useScenarioMaterializeGrant },
    );
    expect(result.error).toContain("Input validation failed for node 'decide-sample'");
    expect(result.visitedNodes).not.toContain("route-unit-html-report");
    expect(result.visitedNodes).not.toContain("advance-plan-unit");
  });

  test.each([
    ["reconcile-completion", partialHandoff, {}, "notify-workflow-complete"],
    [
      "reconcile-partial",
      handoff,
      {
        "activate-reviewed-plan": { ...activatedPlan, vcs_commits_authorized: true },
        "finalize-feature": { finalization_outcome: "external_blocker" },
        "resolve-finalization-blocker": { blocker_decision: "finish_without_finalization" },
      },
      "notify-workflow-finished-without-finalization",
    ],
    [
      "reconcile-stop",
      { ...stoppedHandoff, technical_status: "passed" },
      {
        "assess-project-health": { health_outcome: "external_blocker" },
        "wait-for-health-state-change": { blocker_decision: "end_workflow" },
      },
      "notify-workflow-stopped",
    ],
  ] as const)(
    "%s refuses a contradictory outcome before notifying",
    async (nodeId, answer, inputs, notification) => {
      const result = await runScenario(
        workflow,
        flow("contradictory handoff", { ...inputs, [nodeId]: answer }, [nodeId]),
        { engineSetup: useScenarioMaterializeGrant },
      );
      expect(result.error).toContain(`Input validation failed for node '${nodeId}'`);
      expect(result.visitedNodes).not.toContain(notification);
    },
  );

  test("has the minimal filesystem-first state and authority contract", async () => {
    const validation = await new GraphValidator().validateWorkflow(workflow);
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
    expect(detectCycles(workflow).length).toBeGreaterThan(0);
    expect(workflow.variableRegistry?.operating_mode?.enum).toEqual(["autonomous", "interactive"]);
    expect(workflow.variableRegistry?.visual_validation_preference?.enum).toEqual([
      "disabled",
      "screenshots",
      "html_report",
    ]);
    const visibleWaitingTypes = new Set([
      "agent-directive",
      "teleport",
      "lock",
      "materialize",
      "subgraph",
    ]);
    const visibleWaitingNodes = workflow.nodes.filter((node) => visibleWaitingTypes.has(node.type));
    expect(visibleWaitingNodes.filter((node) => !node.progressNodeId)).toEqual([]);
    expect(visibleWaitingNodes.filter((node) => !node.progressActiveContent)).toEqual([]);
    // Every waiting node writes at least one progress outcome variable, and each block's nodes
    // write exactly the variables the block view reports for it.
    const blockOutcomes: Record<string, string[]> = {
      intake: ["progress_intake_outcome"],
      health: ["progress_intake_outcome"],
      plan: ["progress_plan_outcome"],
      "plan-approval": ["progress_plan_outcome"],
      implement: ["progress_implementation_outcome"],
      "unit-validation": ["progress_tests_outcome", "progress_review_outcome"],
      "broad-validation": ["progress_review_outcome"],
      completeness: ["progress_review_outcome", "progress_checkpoint_outcome"],
      "user-review": ["progress_implementation_outcome", "progress_review_outcome"],
      checkpoint: ["progress_checkpoint_outcome"],
      "feature-validation": ["progress_finalize_outcome"],
      "final-review": ["progress_plan_outcome", "progress_finalize_outcome"],
      replan: ["progress_plan_outcome"],
      finalize: ["progress_finalize_outcome"],
      stopped: ["progress_finalize_outcome"],
    };
    const written = new Map<string, Set<string>>();
    for (const node of visibleWaitingNodes.filter(
      (candidate) => candidate.type === "agent-directive" || candidate.type === "teleport",
    )) {
      const schema = inputSchemaOf(node as PresentingNode);
      const outcomes = (schema.globalInputs ?? []).filter((name) =>
        /^progress_\w+_outcome$/.test(name),
      );
      expect(outcomes.length).toBeGreaterThan(0);
      for (const name of outcomes) expect(schema.required).toContain(name);
      const set = written.get(node.progressNodeId!) ?? new Set<string>();
      outcomes.forEach((name) => set.add(name));
      written.set(node.progressNodeId!, set);
    }
    expect(
      Object.fromEntries([...written].map(([block, set]) => [block, [...set].sort()])),
    ).toEqual(
      Object.fromEntries(Object.entries(blockOutcomes).map(([b, v]) => [b, [...v].sort()])),
    );
    expect(
      inputSchemaOf(presentingNode(workflow, "review-unit-completeness")).globalInputs,
    ).toContain("progress_checkpoint_outcome");

    const approval = inputSchemaOf(presentingNode(workflow, "approve-plan"));
    expect(approval.globalInputs).toEqual(["progress_plan_outcome"]);
    expect(Object.keys(approval.properties ?? {})).toEqual(["plan_approval", "user_feedback"]);
    const activation = inputSchemaOf(presentingNode(workflow, "activate-reviewed-plan"));
    expect(activation.globalInputs).toEqual([
      "current_step_index",
      "vcs_commits_authorized",
      "progress_plan_outcome",
    ]);
    expect(presentingNode(workflow, "activate-reviewed-plan").directive).toContain(
      "exact executable unit count ({{total_steps}})",
    );
    expect(
      workflow.nodes.find((node) => node.id === "route-plan-activation-mode")?.connections,
    ).toEqual({
      true: "notify-plan-approval",
      default: "notify-implementation-started",
    });

    const preparation = inputSchemaOf(presentingNode(workflow, "prepare-plan-unit-implementation"));
    expect(preparation.properties?.visual_mode.enum).toEqual([
      "disabled",
      "screenshots",
      "html_report",
    ]);
    expect(preparation.properties?.approval_required.type).toBe("boolean");

    const sharedReplan = presentingNode(workflow, "revise-plan-for-replan");
    const teleportReplan = presentingNode(workflow, "revise-plan-for-teleport");
    expect(sharedReplan.directive).not.toContain("{{teleport-replan.replan_rationale}}");
    expect(teleportReplan.directive).toContain("{{teleport-replan.replan_rationale}}");
    expect(workflow.nodes.find((node) => node.id === "teleport-replan")?.connections).toEqual({
      success: "advance-plan-revision-for-teleport",
    });
    const teleportSchema = presentingNode(workflow, "teleport-replan").inputSchema as {
      additionalProperties: boolean;
      required: string[];
      properties: { replan_rationale: { type: string; minLength: number; maxLength: number } };
    };
    expect(teleportSchema.additionalProperties).toBe(false);
    expect(teleportSchema.required).toEqual(["replan_rationale", "progress_plan_outcome"]);
    expect(teleportSchema.properties.replan_rationale).toEqual({
      type: "string",
      minLength: 1,
      maxLength: 8000,
    });

    const completion = presentingNode(workflow, "complete-plan-unit");
    expect(completion.directive).toContain(
      "Finish every reproducible producer-owned executable omission",
    );
    expect(completion.directive).toContain("Do not mutate permanent project documentation");
    const implementation = presentingNode(workflow, "implement-plan-unit");
    expect(implementation.completionCondition).toContain(
      "permanent project documentation remains deferred to update-unit-documentation",
    );
    expect(implementation.completionCondition).not.toContain("tests and documentation");

    // The engine materializes standards once, and every reader receives the canonical path.
    const standardsVars = [
      "planning_standards",
      "engineering_standards",
      "test_standards",
      "documentation_standards",
      "review_standards",
    ];
    for (const name of standardsVars) {
      expect(String(workflow.variableRegistry?.[name]?.default ?? "")).toContain("*Why.*");
      expect(JSON.stringify(workflow.nodes)).not.toContain(`{{${name}}}`);
    }
    const materializer = workflow.nodes.find(
      (node) => node.id === "materialize-development-standards",
    ) as {
      files: Array<{ path: string; from: string }>;
    };
    expect(materializer.files.map(({ path, from }) => ({ path, from }))).toEqual([
      { path: "standards/planning.md", from: "planning_standards" },
      { path: "standards/engineering.md", from: "engineering_standards" },
      { path: "standards/tests.md", from: "test_standards" },
      { path: "standards/documentation.md", from: "documentation_standards" },
      { path: "standards/review.md", from: "review_standards" },
    ]);

    // A plan unit fixes the outcome and its acceptance, never the deliverable. The rule lives in the
    // planning standard, which is where every plan writer is pointed; the prose case is stated
    // explicitly because the file-and-symbol wording above only catches the code one.
    const planning = String(workflow.variableRegistry?.planning_standards?.default ?? "");
    expect(planning).toContain("## A unit does not carry the deliverable");
    expect(planning).toContain("work an intelligent executor still has to do remains");
    expect(planning).toContain("satisfy by copying text out of the plan");
    // The reason is its own obligation: the pre-existing "*Why.* appears somewhere" check cannot
    // fail here, because the standard already carries nine of them.
    expect(planning).toContain("nothing has independently judged the work");
    // Each gate carries it too, bound to what that node may write. Only create-plan owns the whole
    // revision: a breadth-first walk from the three execution nodes never reaches it. The other
    // five do — repair-plan among them, despite its single incoming edge, because any revision goes
    // back through review-plan and a blocking finding routes into it — so they answer only for the
    // units they shape, since closed units stay as executed.
    const gate = (nodeId: string) => presentingNode(workflow, nodeId).completionCondition;
    // Closed work stays closed, and stays where it was closed: the unit account lives at
    // step-<index>/, addressed by index and outside plan revisions, so a revision that keeps a
    // closed unit's text but shifts its index makes the executor overwrite someone else's account.
    // repair-plan carries it in both halves because it edits the revision in place; the four
    // revise-* nodes already say it in their directives, so only their gates were missing it.
    const repairPlan = presentingNode(workflow, "repair-plan");
    expect(repairPlan.directive).toContain(
      "completed units at their originating revision and index",
    );
    // Forbidding the repair of a closed unit would loop forever without a way out: this flow has no
    // review-round limit at all, so the exit is the node's own, and it must cover a finding that
    // reproduces but may no longer be fixed.
    expect(repairPlan.directive).toContain(
      "requires a material revision or touching a closed unit",
    );
    for (const [nodeId, directiveClause] of [
      ["revise-plan-after-rejection", "carry forward unaffected requirements and completed work"],
      ["revise-plan-for-replan", "closed-unit indices"],
      ["revise-plan-after-feedback", "Preserve prior revisions and completed work"],
    ] as const) {
      expect(presentingNode(workflow, nodeId).directive).toContain(directiveClause);
    }
    // One wording for one obligation: the gates differ in what else they carry, but the closed-work
    // clause reads the same everywhere, so a gate that drifts is visible.
    for (const [nodeId, gateClause] of [
      ["repair-plan", "the index they were closed at"],
      ["revise-plan-after-rejection", "the index they were closed at"],
      ["revise-plan-for-replan", "the index they were closed at"],
      ["revise-plan-after-feedback", "the index they were closed at"],
    ] as const) {
      expect(gate(nodeId)).toContain(gateClause);
    }
    // Upstream owns the rest of each gate; the new clause is appended to it rather than replacing
    // it, so the gate still states the outcome it was written for.
    expect(gate("revise-plan-after-rejection")).toContain("rejection feedback");
    expect(gate("revise-plan-after-feedback")).toContain("final rejection feedback");

    expect(gate("create-plan")).toContain("every unit has valid visualMode and userApproval");
    expect(gate("create-plan")).toContain(
      "push, PR, publication, release, and deployment are excluded from units",
    );
    for (const nodeId of [
      "repair-plan",
      "revise-plan-after-rejection",
      "revise-plan-for-replan",
      "revise-plan-after-feedback",
    ]) {
      expect(gate(nodeId)).toContain(
        "every unit it shapes fixes what must become true, the evidence that would accept it, and what it depends on rather than carrying the deliverable",
      );
    }
    const owner = presentingNode(workflow, "capture-task-and-context");
    expect(owner.directive).toContain("./moira-ws/software-development-flow-{task-name}");
    expect(owner.directive).toContain(
      "Preserve authorized caller-owned follow-ups as execution reminders",
    );
    expect(owner.directive).toContain("without adding them to development units");
    expect(owner.completionCondition).toContain("active execution reminder");
    expect(owner.connections).toEqual({ success: "materialize-development-standards" });
    expect(gate("create-plan")).toContain("active execution reminder");
    expect(presentingNode(workflow, "create-plan").directive).toContain(
      "caller-owned reminders rather than plan units",
    );
    expect(workflow.runtimePolicy?.externalVariableWrites).toBeUndefined();

    // The reviewer contract has one home: the finding format no longer repeats across directives.
    expect(JSON.stringify(workflow)).not.toContain("do not stop after the first");
    for (const id of [
      "review-plan",
      "review-architecture",
      "review-test-adequacy",
      "review-final-semantics",
      "review-unit-completeness",
    ]) {
      expect(presentingNode(workflow, id).directive).toContain("standards/review.md");
    }
    const adequacy = presentingNode(workflow, "review-test-adequacy");
    expect(adequacy.directive).toContain("Judge the current unit's test adequacy locally");
    expect(adequacy.directive).toContain("later completeness review owns independent unit review");
    expect(adequacy.completionCondition).not.toContain("Independent");
    expect(`${adequacy.directive} ${adequacy.completionCondition}`).not.toContain("fallback");

    const architecture = presentingNode(workflow, "review-architecture");
    expect(architecture.directive).toContain("including each repeat after repair");
    expect(architecture.directive).toContain("a separate context who did not implement or repair");
    expect(architecture.directive).toContain("keep this step pending and request one");
    expect(architecture.completionCondition).toContain(
      "returned an architecture report and verdict for this round",
    );
    const completeness = presentingNode(workflow, "review-unit-completeness");
    expect(completeness.directive).toContain(
      "a genuinely independent reviewer who did not produce or repair the result",
    );
    expect(completeness.directive).toContain(
      "If no such reviewer is available, leave the step open",
    );

    const start = workflow.nodes.find((node) => node.id === "start");
    expect(start).not.toHaveProperty("initialData");
    expect(workflow.nodes.find((node) => node.id === "route-vcs-authority")?.connections).toEqual({
      true: "finalize-feature",
      default: "reconcile-completion",
    });
    expect(presentingNode(workflow, "review-plan-unit-with-user")).toMatchObject({
      connections: {
        success: "route-checkpoint-authority",
        "repair-user-feedback": "repair-user-feedback",
      },
      cases: [
        {
          when: {
            operator: "eq",
            left: { contextPath: "review-plan-unit-with-user.acceptance_decision" },
            right: "rejected",
          },
          output: "repair-user-feedback",
        },
      ],
    });
    expect(
      workflow.nodes.find((node) => node.id === "route-unit-html-report")?.connections,
    ).toEqual({
      true: "create-and-upload-step-report",
      default: "route-unit-approval-required",
    });
    expect(
      workflow.nodes.find((node) => node.id === "route-unit-approval-required")?.connections,
    ).toEqual({ true: "notify-unit-approval", default: "route-checkpoint-authority" });
    expect(
      workflow.nodes.find((node) => node.id === "route-checkpoint-authority")?.connections,
    ).toEqual({
      true: "checkpoint-plan-unit",
      default: "route-plan-complete",
    });
    expect(presentingNode(workflow, "validate-expensive")).toMatchObject({
      connections: {
        success: "update-unit-documentation",
        "repair-expensive": "repair-expensive",
      },
      cases: expect.arrayContaining([
        {
          when: {
            operator: "eq",
            left: { contextPath: "validate-expensive.validation_outcome" },
            right: "repository_failure",
          },
          output: "repair-expensive",
        },
      ]),
    });
    expect(presentingNode(workflow, "update-unit-documentation")).toMatchObject({
      connections: {
        success: "review-unit-completeness",
        "approve-current-unit-closure": "route-closure-mode",
        "advance-evidence-iteration": "advance-evidence-iteration",
      },
      cases: [
        {
          when: {
            operator: "eq",
            left: { contextPath: "update-unit-documentation.documentation_outcome" },
            right: "replan",
          },
          output: "approve-current-unit-closure",
        },
        {
          when: {
            operator: "eq",
            left: { contextPath: "update-unit-documentation.documentation_outcome" },
            right: "product_repair",
          },
          output: "advance-evidence-iteration",
        },
      ],
    });
    expect(workflow.nodes.find((node) => node.id === "route-plan-complete")?.connections).toEqual({
      true: "validate-feature-wide",
      default: "advance-plan-unit",
    });
    expect(presentingNode(workflow, "report-and-accept-feature")).toMatchObject({
      connections: {
        success: "advance-plan-revision-after-feedback",
        "route-vcs-authority": "route-vcs-authority",
      },
      cases: [
        {
          when: {
            operator: "eq",
            left: { contextPath: "report-and-accept-feature.feature_decision" },
            right: "accepted",
          },
          output: "route-vcs-authority",
        },
      ],
    });
    expect(
      workflow.nodes.find((node) => node.id === "notify-workflow-complete")?.connections,
    ).toEqual({
      default: "end",
    });
    expect(
      workflow.nodes.find((node) => node.id === "notify-workflow-stopped")?.connections,
    ).toEqual({
      default: "end-aborted",
    });
    expect(workflow.nodes.filter((node) => node.type === "lock")).toEqual([]);

    const checkpoint = presentingNode(workflow, "checkpoint-plan-unit");
    expect(checkpoint.directive).toContain("include only task-owned unit changes");
    expect(checkpoint.directive).toContain("complete without an empty commit");
    expect(checkpoint.directive).toContain("leave this node incomplete");
    expect(inputSchemaOf(checkpoint).properties).toEqual({});
    expect(checkpoint.connections).toEqual({ success: "route-plan-complete" });

    const runtime = presentingNode(workflow, "validate-runtime");
    expect(runtime.directive).toContain("unit's current `visual_mode`");
    expect(runtime.directive).toContain("create and inspect one set");
    expect(runtime.directive).toContain("HTML reporting reuses that exact set");
    const unitReview = presentingNode(workflow, "review-plan-unit-with-user");
    expect(unitReview.directive).toContain("do not decide materiality again");
    expect(unitReview.directive).toContain("Do not create or upload reports");
    const reportProducer = presentingNode(workflow, "create-and-upload-step-report");
    expect(reportProducer.directive).toContain("agentic-report@latest");
    expect(reportProducer.directive).toContain("Reuse the exact screenshots already captured");
    expect(reportProducer.directive).toContain("Do not capture again");
    expect(reportProducer.directive).toContain("leave the node incomplete");
    const finalSemanticReview = presentingNode(workflow, "review-final-semantics");
    expect(finalSemanticReview.directive).toContain("applicable visual-report or acceptance fact");
    expect(finalSemanticReview.directive).toContain("permanent document");
    expect(finalSemanticReview.directive).toContain("final-reviews/NNN/review.md");
    expect(inputSchemaOf(finalSemanticReview).required).toEqual([
      "review_outcome",
      "gaps_count",
      "review_file",
      "progress_finalize_outcome",
    ]);
    expect(
      (
        finalSemanticReview.inputSchema as {
          properties: { review_file: { pattern: string }; gaps_count: { minimum: number } };
        }
      ).properties,
    ).toMatchObject({
      review_file: { pattern: "final-reviews/[0-9]{3}/review\\.md$" },
      gaps_count: { minimum: 0 },
    });
    const finalSemanticRepair = presentingNode(workflow, "repair-final-semantics");
    expect(finalSemanticRepair.directive).toContain("{{review-final-semantics.review_file}}");
    expect(inputSchemaOf(finalSemanticRepair).required).toEqual([
      "repair_outcome",
      "result_file",
      "progress_finalize_outcome",
    ]);
    expect(finalSemanticReview).toMatchObject({
      connections: {
        success: "create-final-report",
        "advance-plan-revision-for-replan": "advance-plan-revision-for-replan",
        "repair-final-semantics": "repair-final-semantics",
      },
      cases: expect.arrayContaining([
        {
          when: {
            operator: "eq",
            left: { contextPath: "review-final-semantics.review_outcome" },
            right: "replan",
          },
          output: "advance-plan-revision-for-replan",
        },
        {
          when: {
            operator: "eq",
            left: { contextPath: "review-final-semantics.review_outcome" },
            right: "repair",
          },
          output: "repair-final-semantics",
        },
      ]),
    });
    expect(finalSemanticRepair).toMatchObject({
      connections: {
        success: "validate-feature-wide",
        "advance-plan-revision-for-replan": "advance-plan-revision-for-replan",
      },
      cases: [
        {
          when: {
            operator: "eq",
            left: { contextPath: "repair-final-semantics.repair_outcome" },
            right: "replan",
          },
          output: "advance-plan-revision-for-replan",
        },
      ],
    });
    const finalReport = presentingNode(workflow, "create-final-report");
    expect(finalReport.directive).toContain("the exact numeric final review");
    expect(`${finalSemanticReview.directive} ${finalReport.directive}`).not.toContain(
      "accepted visual report",
    );
    // Both answers route somewhere observable, so a unit is never concluded with a value that means
    // nothing to the engine.
    expect(
      (unitReview.inputSchema as { properties: { acceptance_decision: { enum: string[] } } })
        .properties.acceptance_decision.enum,
    ).toEqual(["accepted", "rejected"]);

    const serialized = JSON.stringify(workflow);
    for (const removed of [
      "approval.md",
      "acceptance.md",
      "updated implementation report",
      "maxRetries",
      "retryMessage",
      "validation_attempt_count",
      "requirements_gaps_count",
      "coverage_report_path",
      "todo-list",
      "result_code",
      "issue_history",
      "findings_history",
      "repair_reach",
      "verification_resume_stage",
      "record-executable-documentation-change",
      "proof_token",
      "pending_stage",
      "reconcile-documentation",
      "validate-documentation",
      "repair-documentation",
      "validate-requirements-coverage",
      "revise-plan-for-coverage",
      "repair-checkpoint-repository",
      "checkpoint.md",
      "final-semantic-review.md",
      "behavior inventory",
    ]) {
      expect(serialized).not.toContain(removed);
    }
  });

  test("projects truthful progress across unit loops, replan, finalization and completion", () => {
    /**
     * The shortest authored route to `target`, left open there: from the start node, or — for a
     * node reachable only after a jump — through the implementation step, a teleport exit and the
     * teleport node's own connections.
     */
    const byId = new Map(workflow.nodes.map((node) => [node.id, node]));
    const pathFrom = (source: string, target: string) => {
      const previous = new Map<string, { from: string; key: string }>();
      const queue = [source];
      const seen = new Set([source]);
      while (queue.length) {
        const id = queue.shift()!;
        if (id === target) break;
        const connections = (byId.get(id)?.connections ?? {}) as Record<string, string>;
        for (const [key, next] of Object.entries(connections)) {
          if (seen.has(next)) continue;
          seen.add(next);
          previous.set(next, { from: id, key });
          queue.push(next);
        }
      }
      if (source !== target && !previous.has(target)) return null;
      const path: Array<{ nodeId: string; exitKey: string | null; waited?: boolean }> = [
        { nodeId: target, exitKey: null, waited: true },
      ];
      for (let cursor = target; cursor !== source;) {
        const step = previous.get(cursor)!;
        path.unshift({ nodeId: step.from, exitKey: step.key });
        cursor = step.from;
      }
      return path;
    };
    const routeTo = (target: string): ExecutionVisit[] => {
      const start = workflow.nodes.find((node) => node.type === "start")!;
      const direct = pathFrom(start.id, target);
      if (direct) return direct.map((entry, seq) => ({ seq, changes: {}, ...entry }));
      for (const teleport of workflow.nodes.filter((node) => node.type === "teleport")) {
        const tail = pathFrom(teleport.id, target);
        if (!tail) continue;
        const head = pathFrom(start.id, "implement-plan-unit")!;
        head[head.length - 1] = { nodeId: "implement-plan-unit", exitKey: "teleport" };
        return [...head, ...tail].map((entry, seq) => ({ seq, changes: {}, ...entry }));
      }
      throw new Error(`${target} is unreachable`);
    };
    const projectionAt = (
      currentNodeId: string | null,
      status: "running" | "completed" = "running",
      variables: Record<string, unknown> = {},
      waitingForInputNodeId: string | null = currentNodeId,
    ) =>
      projectExecutionRun(workflow, {
        id: "progress-scenario",
        visits: currentNodeId ? routeTo(currentNodeId) : [],
        workflowId: workflow.id ?? "software-development-flow",
        userId: "scenario-user",
        status,
        currentNodeId,
        waitingForInputNodeId,
        revision: 7,
        globalContext: {
          variables: {
            plan_revision: 3,
            current_step_index: 2,
            total_steps: 5,
            current_iteration: 4,
            progress_intake_outcome: "Task and repository context accepted",
            progress_plan_outcome:
              "Plan r3: 5 executable units — API, UI, integration, documentation, release checks",
            progress_implementation_outcome: "Unit 2 implementation complete",
            progress_tests_outcome: "Unit 2 focused checks and test review passed",
            progress_review_outcome: "Unit 2 independent review passed",
            progress_checkpoint_outcome: "Checkpoint is not applicable without local authority",
            progress_finalize_outcome: "Final reconciliation pending",
            ...variables,
          },
          nodeStates: {},
          executionId: "progress-scenario",
          workflowId: workflow.id ?? "software-development-flow",
          currentNodeId,
        },
      } as unknown as Parameters<typeof projectExecutionRun>[1]);

    const cases = [
      ["capture-task-and-context", "intake", "Capture task and repository context"],
      ["materialize-development-standards", "intake", "Prepare development standards"],
      ["confirm-requirements", "intake", "Confirm requirements"],
      ["revise-requirements", "intake", "Revise requirements"],
      ["assess-project-health", "health", "Assess project health"],
      ["wait-for-health-state-change", "health", "Resolve project-health blocker"],
      ["create-plan", "plan", "Plan r3"],
      ["review-plan", "plan", "Review plan r3"],
      ["repair-plan", "plan", "Repair plan r3"],
      ["approve-plan", "plan-approval", "Plan approval"],
      ["revise-plan-after-rejection", "plan-approval", "Revise plan r3"],
      ["activate-reviewed-plan", "plan-approval", "Plan activation"],
      ["prepare-plan-unit-implementation", "implement", "Prepare · 2/5"],
      ["implement-plan-unit", "implement", "Implement · 2/5"],
      ["complete-plan-unit", "implement", "Complete unit · 2/5"],
      ["validate-cheap", "unit-validation", "2/5 i4 · Checks"],
      ["repair-cheap-validation", "unit-validation", "Repair validation · 2/5 · i4"],
      ["review-test-adequacy", "unit-validation", "Review tests · 2/5 · i4"],
      ["repair-test-adequacy", "unit-validation", "Repair tests · 2/5 · i4"],
      ["review-architecture", "unit-validation", "2/5 i4 · Arch review"],
      ["repair-architecture", "unit-validation", "Repair architecture · 2/5 · i4"],
      ["validate-runtime", "unit-validation", "Runtime validation · 2/5 · i4"],
      ["wait-for-runtime-state-change", "unit-validation", "Runtime blocker · 2/5"],
      ["repair-runtime", "unit-validation", "Repair runtime · 2/5 · i4"],
      ["validate-expensive", "broad-validation", "Broad validation · 2/5 · i4"],
      ["wait-for-expensive-state-change", "broad-validation", "Validation blocker · 2/5"],
      ["repair-expensive", "broad-validation", "Repair broad checks · 2/5 · i4"],
      ["review-unit-completeness", "completeness", "Independent review · 2/5 · i4"],
      ["decide-sample", "completeness", "Product sample decision"],
      ["repair-unit-completeness", "completeness", "Repair completeness · 2/5 · i4"],
      ["checkpoint-plan-unit", "checkpoint", "Checkpoint · 2/5"],
      ["approve-current-unit-closure", "replan", "Replan decision"],
      ["revise-plan-for-replan", "replan", "Replan r3"],
      ["teleport-replan", "replan", "Replan · r3"],
      ["revise-plan-for-teleport", "replan", "Replan · r3"],
      ["review-plan-unit-with-user", "user-review", "Unit review · 2/5"],
      ["create-and-upload-step-report", "user-review", "Visual report · 2/5"],
      ["update-unit-documentation", "broad-validation", "Documentation · 2/5 · i4"],
      ["resolve-finalization-blocker", "finalize", "Finalization blocker"],
      ["validate-feature-wide", "feature-validation", "Feature validation"],
      ["repair-feature-validation", "feature-validation", "Repair feature validation"],
      ["wait-for-feature-state-change", "feature-validation", "Feature blocker"],
      ["review-final-semantics", "final-review", "Independent final review"],
      ["decide-product", "final-review", "Final product decision"],
      ["repair-final-semantics", "final-review", "Repair final evidence"],
      ["report-and-accept-feature", "final-review", "Final result review"],
      ["revise-plan-after-feedback", "final-review", "Feedback replan · r3"],
      ["finalize-feature", "finalize", "Finalize repository"],
      ["create-final-report", "final-review", "Create final report"],
      ["repair-finalization-repository", "finalize", "Repair finalization"],
      ["reconcile-completion", "finalize", "Check completed work"],
      ["reconcile-partial", "finalize", "Check partial closure"],
      ["reconcile-stop", "stopped", "Check stopped work"],
      ["repair-user-feedback", "user-review", "2/5 i4 · Feedback fix"],
    ] as const;
    expect(cases.map(([nodeId]) => nodeId).sort()).toEqual(
      workflow.nodes
        .filter((node) => node.progressActiveLabel)
        .map((node) => node.id)
        .sort(),
    );
    for (const [primaryNodeId, activeNodeId, activeLabel] of cases) {
      expect(workflow.nodes.find((node) => node.id === primaryNodeId)?.progressNodeId).toBe(
        activeNodeId,
      );
      const projected = projectionAt(primaryNodeId);
      expect(projected?.activeNodeId).toBe(activeNodeId);
      expect(projected?.title).toBe("Software Development · plan r3");
      expect(projected?.goal).toContain("one complete repository change");
      expect(projected?.facts).toEqual([{ label: "Plan", value: "r3", tone: "neutral" }]);
      expect(projected?.nodes.find((node) => node.id === activeNodeId)?.label).toBe(activeLabel);
      // The active block projects an outcome exactly when its block content or the waiting node's
      // active content carries an outcome template.
      const activeBlock = workflow.progress!.nodes.find((node) => node.id === activeNodeId)!;
      const primaryNode = workflow.nodes.find((node) => node.id === primaryNodeId)!;
      expect(
        Boolean(projected?.nodes.find((node) => node.id === activeNodeId)?.content.outcome),
      ).toBe(Boolean(activeBlock.content?.outcome || primaryNode.progressActiveContent?.outcome));
      expect(
        projected?.nodes.filter((node) => node.id !== activeNodeId).map((node) => node.label),
      ).toEqual(
        workflow
          .progress!.nodes.filter((node) => node.id !== activeNodeId)
          .map((node) => node.label),
      );
      expect(projected?.nodes.find((node) => node.id === activeNodeId)?.focusNodeId).toBe(
        primaryNodeId,
      );
    }

    expect(
      projectionAt("checkpoint-plan-unit")?.nodes.find((node) => node.id === "checkpoint")
        ?.connections,
    ).toEqual({ default: "feature-validation" });
    expect(projectionAt("update-unit-documentation")?.activeNodeId).toBe("broad-validation");
    const nextUnit = projectionAt("validate-cheap", "running", {
      current_step_index: 3,
      current_iteration: 1,
    });
    expect(nextUnit?.nodes.find((node) => node.id === "unit-validation")?.label).toBe(
      "3/5 i1 · Checks",
    );
    expect(nextUnit?.nodes.find((node) => node.id === "implement")?.label).toBe("Implement a unit");
    expect(nextUnit?.nodes.find((node) => node.id === "completeness")?.content.outcome).toBeNull();
    expect(
      projectionAt("prepare-plan-unit-implementation")?.nodes.find((node) => node.id === "plan")
        ?.content.outcome,
    ).toContain("5 executable units");

    // A completed execution without a route log infers nothing from block order: no block is
    // done and the projection says so.
    const blockCount = workflow.progress!.nodes.length;
    expect(blockCount).toBe(15);
    for (const waitingNode of [null, "create-final-report", "review-architecture"]) {
      const completed = projectionAt(null, "completed", {}, waitingNode);
      expect(completed?.routeRecorded).toBe(false);
      expect(completed?.nodes.map((node) => node.status)).toEqual(
        Array(blockCount).fill("pending"),
      );
    }
  });

  test.each([
    ["missing", {}],
    ["empty", { replan_rationale: "" }],
    ["over maximum", { replan_rationale: "R".repeat(8001) }],
  ])("rejects %s teleport replan rationale at the actual input boundary", async (_, input) => {
    const result = await runScenario(
      workflow,
      {
        name: "invalid teleport rationale",
        mockInputs: { ...ordinaryInputs(), "teleport-replan": input },
        expect: { status: "completed", maxSteps: 220 },
        teleportAfter: { afterNode: "implement-plan-unit", teleportTo: "teleport-replan" },
      },
      { engineSetup: useScenarioMaterializeGrant },
    );
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Input validation failed for node 'teleport-replan'");
    expect(result.visitedNodes).not.toContain("revise-plan-for-teleport");
  });

  test.each([
    ["commit", "Committed accepted unit as abc1234"],
    ["true no-op", "Verified accepted unit is a true no-op; no empty commit created"],
  ])("records an authorized checkpoint %s as a distinct successful state", async (_, outcome) => {
    const result = await runScenario(
      workflow,
      flow(
        `authorized checkpoint ${outcome}`,
        {
          "activate-reviewed-plan": { ...activatedPlan, vcs_commits_authorized: true },
          "checkpoint-plan-unit": { progress_checkpoint_outcome: outcome },
        },
        ["checkpoint-plan-unit", "route-plan-complete", "end"],
      ),
      { engineSetup: useScenarioMaterializeGrant },
    );
    expect(result.passed).toBe(true);
    expect(result.finalContext.progress_checkpoint_outcome).toBe(outcome);
  });

  test("a required checkpoint failure stays incomplete and cannot advance", async () => {
    const result = await runScenario(
      workflow,
      flow(
        "required checkpoint failure",
        {
          "activate-reviewed-plan": { ...activatedPlan, vcs_commits_authorized: true },
          "checkpoint-plan-unit": () => {
            throw new Error("required commit failed");
          },
        },
        ["checkpoint-plan-unit"],
      ),
      { engineSetup: useScenarioMaterializeGrant },
    );
    expect(result.status).toBe("failed");
    expect(result.error).toContain("required commit failed");
    expect(result.visitedNodes).not.toContain("route-plan-complete");
  });

  test("rejects a passing final review with a positive gap count", async () => {
    const result = await runScenario(
      workflow,
      flow(
        "invalid passing final review",
        {
          "review-final-semantics": {
            review_outcome: "pass",
            gaps_count: 1,
            review_file: "./moira-ws/example/final-reviews/001/review.md",
          },
        },
        ["review-final-semantics"],
      ),
      { engineSetup: useScenarioMaterializeGrant },
    );
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Input validation failed for node 'review-final-semantics'");
    expect(result.visitedNodes).not.toContain("advance-plan-revision-for-replan");
  });

  test("a verification-only repair after architecture reruns downstream gates but skips architecture", async () => {
    const result = await runScenario(
      workflow,
      {
        name: "runtime verification repair keeps current architecture evidence",
        mockInputs: {
          ...ordinaryInputs(),
          "validate-runtime": [
            { validation_outcome: "repository_failure" },
            { validation_outcome: "pass" },
            { validation_outcome: "pass" },
          ],
          "repair-runtime": { repair_outcome: "changed", mutation_scope: "verification_only" },
        },
        expect: { status: "completed", maxSteps: 220 },
      },
      { engineSetup: useScenarioMaterializeGrant },
    );
    expect(result.passed).toBe(true);
    const route = result.visitedNodes.filter((id, index, all) => id !== all[index - 1]);
    const suffix = route.slice(route.indexOf("repair-runtime"));
    expect(suffix).toContain("validate-cheap");
    expect(suffix).toContain("review-test-adequacy");
    expect(suffix).not.toContain("review-architecture");
    expect(suffix).toContain("validate-runtime");
    expect(suffix).toContain("validate-expensive");
  });

  test("a product repair advances the iteration and makes architecture stale", async () => {
    const result = await runScenario(
      workflow,
      {
        name: "runtime product repair invalidates architecture evidence",
        mockInputs: {
          ...ordinaryInputs(),
          "validate-runtime": [
            { validation_outcome: "repository_failure" },
            { validation_outcome: "pass" },
          ],
          "repair-runtime": { repair_outcome: "changed", mutation_scope: "product" },
        },
        expect: { status: "completed", maxSteps: 220 },
      },
      { engineSetup: useScenarioMaterializeGrant },
    );
    expect(result.passed).toBe(true);
    expect(result.finalContext.current_iteration).toBe(2);
    const route = result.visitedNodes.filter((id, index, all) => id !== all[index - 1]);
    expect(route.slice(route.indexOf("repair-runtime"))).toContain("review-architecture");
  });

  test("a new plan unit cannot inherit architecture currency from the previous unit", async () => {
    const result = await runScenario(
      workflow,
      {
        name: "second unit gets a fresh architecture review",
        mockInputs: {
          ...ordinaryInputs(),
          "create-plan": { plan_units: TWO_UNITS },
        },
        expect: { status: "completed", maxSteps: 220 },
      },
      { engineSetup: useScenarioMaterializeGrant },
    );
    expect(result.passed).toBe(true);
    const route = result.visitedNodes.filter((id, index, all) => id !== all[index - 1]);
    expect(route.filter((id) => id === "review-architecture")).toHaveLength(2);
    expect(result.finalContext).toMatchObject({
      current_step_index: 2,
      product_review_iteration: 1,
    });
  });

  test("all representative routes complete and cover every node and branch", async () => {
    const results = await Promise.all(
      scenarios.map((item) =>
        runScenario(workflow, item, { engineSetup: useScenarioMaterializeGrant }),
      ),
    );
    const failed = results.filter((result) => !result.passed);
    if (failed.length > 0) {
      throw new Error(
        JSON.stringify(
          failed.map((result) => ({
            scenario: result.scenario,
            error: result.error,
            failedExpectations: result.failedExpectations,
            visitedNodes: result.visitedNodes,
            loopDiagnostics: result.loopDiagnostics,
          })),
          null,
          2,
        ),
      );
    }

    const resultFor = (scenarioName: string) => {
      const result = results.find((candidate) => candidate.scenario === scenarioName);
      if (!result) throw new Error(`Missing scenario: ${scenarioName}`);
      return result;
    };
    // Drop open waits while retaining each actual self-loop, including a rejected stale decision.
    const routeFor = (scenarioName: string): string[] =>
      resultFor(scenarioName)
        .visits.filter((visit) => !visit.waited)
        .map((visit) => visit.nodeId);
    const expectOrdered = (route: string[], nodes: readonly string[], after = -1): number => {
      let cursor = after;
      for (const nodeId of nodes) {
        const next = route.indexOf(nodeId, cursor + 1);
        expect(next).toBeGreaterThan(cursor);
        cursor = next;
      }
      return cursor;
    };
    const positions = (route: string[], nodeId: string): number[] =>
      route.flatMap((candidate, index) => (candidate === nodeId ? [index] : []));

    const activation = routeFor(activationRoute);
    const firstActivation = activation.indexOf("activate-reviewed-plan");
    expect(activation.slice(firstActivation, firstActivation + 4)).toEqual([
      "activate-reviewed-plan",
      "activate-reviewed-plan",
      "activate-reviewed-plan",
      "prepare-plan-unit-implementation",
    ]);
    expect(resultFor(activationRoute).finalContext).toMatchObject({
      current_step_index: 2,
      completed_units: 2,
      vcs_commits_authorized: false,
    });

    const carried = routeFor(carriedRoute);
    const revision = carried.indexOf("revise-plan-for-replan");
    const retry = carried.indexOf("activate-reviewed-plan", revision);
    expect(carried.slice(retry, retry + 4)).toEqual([
      "activate-reviewed-plan",
      "activate-reviewed-plan",
      "validate-feature-wide",
      "review-final-semantics",
    ]);
    expect(positions(carried, "implement-plan-unit")).toHaveLength(1);
    expect(resultFor(carriedRoute).finalContext).toMatchObject({
      plan_revision: 2,
      completed_units: 1,
      current_step_index: 1,
      total_steps: 1,
    });

    for (const { name, announcement } of sampleRecoveryRoutes) {
      const restored = routeFor(name);
      const replan = restored.indexOf("revise-plan-for-replan");
      expect(restored.slice(replan, replan + 6)).toEqual([
        "revise-plan-for-replan",
        "review-plan",
        "repair-plan",
        "review-plan",
        "route-plan-activation-mode",
        announcement,
      ]);
      expectOrdered(
        restored,
        [
          "activate-reviewed-plan",
          "implement-plan-unit",
          "review-unit-completeness",
          "decide-sample",
          "validate-feature-wide",
          "decide-product",
        ],
        replan,
      );
    }

    const accepted = routeFor(acceptedRoute);
    expect(positions(accepted, "decide-sample")).toHaveLength(1);
    expectOrdered(accepted, [
      "review-unit-completeness",
      "decide-sample",
      "checkpoint-plan-unit",
      "advance-plan-unit",
      "implement-plan-unit",
      "review-unit-completeness",
      "checkpoint-plan-unit",
      "review-final-semantics",
      "decide-product",
      "create-final-report",
      "finalize-feature",
    ]);

    // The second sample answer replays the first approval against the user's corrected result.
    // Neither that answer nor the subsequent repair decision can expose it for approval or reuse.
    const sampleWork = routeFor(sampleRoute);
    const destinations = (route: string[], source: string) =>
      positions(route, source).map((position) => route[position + 1]);
    expect(destinations(sampleWork, "review-unit-completeness")).toEqual([
      "decide-sample",
      "decide-sample",
      "decide-sample",
      "route-unit-html-report",
    ]);
    expect(destinations(sampleWork, "decide-sample")).toEqual([
      "route-unit-html-report",
      "decide-sample",
      "repair-user-feedback",
      "route-unit-html-report",
    ]);
    expectOrdered(sampleWork, [
      "review-plan-unit-with-user",
      "repair-user-feedback",
      "complete-plan-unit",
      "repair-user-feedback",
      "complete-plan-unit",
      "review-plan-unit-with-user",
      "advance-plan-unit",
      "review-final-semantics",
      "decide-product",
      "create-final-report",
      "report-and-accept-feature",
    ]);

    const replans = routeFor(replanRoute);
    expect(destinations(replans, "activate-reviewed-plan")).toEqual([
      "prepare-plan-unit-implementation",
      "prepare-plan-unit-implementation",
      "activate-reviewed-plan",
      "prepare-plan-unit-implementation",
    ]);
    expect(destinations(replans, "decide-sample")).toEqual([
      "advance-plan-revision-for-replan",
      "decide-sample",
      "review-unit-completeness",
      "route-unit-html-report",
      "decide-sample",
      "route-unit-html-report",
    ]);
    expect(destinations(replans, "decide-product")).toEqual([
      "advance-plan-revision-for-replan",
      "create-final-report",
    ]);
    expect(positions(replans, "implement-plan-unit")).toHaveLength(3);
    expect(resultFor(replanRoute).finalContext).toMatchObject({
      plan_revision: 3,
      current_step_index: 2,
      result_ref: acceptedSample,
    });

    const limitedWork = routeFor(limitedRoute);
    expect(
      limitedWork.slice(
        limitedWork.indexOf("review-final-semantics"),
        limitedWork.indexOf("create-final-report"),
      ),
    ).toEqual([
      "review-final-semantics",
      "decide-product",
      "decide-product",
      "decide-product",
      "decide-product",
      "review-final-semantics",
      "decide-product",
    ]);
    expect(resultFor(limitedRoute).finalContext.end).toEqual({
      workspace_path: "./moira-ws/example",
      ...limitedHandoff,
    });
    expect(resultFor(limitedRoute).finalContext).toMatchObject({
      "create-final-report": { limitations_summary: limitation },
      "decide-product": limited,
    });

    const retries = routeFor(blockerRoute);
    for (const [id, source, wait] of blockers) {
      const start = retries.indexOf(source);
      expect(retries.slice(start, start + 4)).toEqual([source, wait, `notify-${id}-retry`, source]);
    }
    expectOrdered(routeFor("an autonomous replan announces closure after the agent decides"), [
      "approve-current-unit-closure",
      "notify-unit-closure-agent",
      "advance-plan-revision-for-replan",
    ]);
    expectOrdered(routeFor("expensive repository failure repairs and external blocker retries"), [
      "validate-expensive",
      "repair-expensive",
      "validate-expensive",
      "notify-expensive-blocker",
      "wait-for-expensive-state-change",
      "validate-expensive",
    ]);

    for (const [reason, scenario] of [
      ["wait-for-health-state-change", "external baseline blocker can end the workflow truthfully"],
      ["approve-current-unit-closure", "closure end_workflow cannot advance the approved cursor"],
      ["wait-for-runtime-state-change", "runtime external blocker can end the workflow"],
      ["wait-for-expensive-state-change", "expensive external blocker can end the workflow"],
      ["wait-for-feature-state-change", "feature-wide external blocker can end the workflow"],
      [
        "resolve-finalization-blocker",
        "authorized finalization external blocker can end the workflow",
      ],
    ]) {
      expect(routeFor(scenario).slice(-4)).toEqual([
        reason,
        "reconcile-stop",
        "notify-workflow-stopped",
        "end-aborted",
      ]);
      expect(resultFor(scenario).finalContext["end-aborted"]).toEqual({
        workspace_path: "./moira-ws/example",
        ...stoppedHandoff,
      });
    }
    const partial = "authorized finalization external blocker can finish without finalization";
    expect(routeFor(partial).slice(-4)).toEqual([
      "resolve-finalization-blocker",
      "reconcile-partial",
      "notify-workflow-finished-without-finalization",
      "end",
    ]);
    expect(resultFor(partial).finalContext.end).toEqual({
      workspace_path: "./moira-ws/example",
      ...partialHandoff,
    });
    for (const scenario of [blockerRoute, "ordinary code task without VCS side effects"]) {
      expect(routeFor(scenario).slice(-3)).toEqual([
        "reconcile-completion",
        "notify-workflow-complete",
        "end",
      ]);
      expect(resultFor(scenario).finalContext.end).toEqual({
        workspace_path: "./moira-ws/example",
        ...handoff,
      });
    }

    const ordinary = routeFor("ordinary code task without VCS side effects");
    expectOrdered(ordinary, [
      "prepare-plan-unit-implementation",
      "implement-plan-unit",
      "complete-plan-unit",
      "validate-cheap",
      "validate-runtime",
      "validate-expensive",
      "update-unit-documentation",
      "review-unit-completeness",
    ]);

    const multipleUnits = routeFor("multiple approved units advance without a report-only turn");
    const unitPreparation = positions(multipleUnits, "prepare-plan-unit-implementation");
    const unitImplementation = positions(multipleUnits, "implement-plan-unit");
    const unitCompletion = positions(multipleUnits, "complete-plan-unit");
    const unitCheapValidation = positions(multipleUnits, "validate-cheap");
    const unitDocumentation = positions(multipleUnits, "update-unit-documentation");
    for (const occurrences of [
      unitPreparation,
      unitImplementation,
      unitCompletion,
      unitCheapValidation,
      unitDocumentation,
    ]) {
      expect(occurrences).toHaveLength(2);
    }
    for (let unit = 0; unit < 2; unit++) {
      expect(unitPreparation[unit]).toBeLessThan(unitImplementation[unit]);
      expect(unitImplementation[unit]).toBeLessThan(unitCompletion[unit]);
      expect(unitCompletion[unit]).toBeLessThan(unitCheapValidation[unit]);
      expect(unitCheapValidation[unit]).toBeLessThan(unitDocumentation[unit]);
    }
    expect(unitCheapValidation[0]).toBeLessThan(unitPreparation[1]);

    const preparationReplan = routeFor("preparation replans before implementation or validation");
    const firstPreparation = preparationReplan.indexOf("prepare-plan-unit-implementation");
    const preparationClosure = preparationReplan.indexOf("approve-current-unit-closure");
    expect(firstPreparation).toBeGreaterThanOrEqual(0);
    expect(preparationClosure).toBeGreaterThan(firstPreparation);
    const prematurePreparationSuffix = preparationReplan.slice(
      firstPreparation,
      preparationClosure,
    );
    for (const forbiddenNode of ["implement-plan-unit", "complete-plan-unit", "validate-cheap"]) {
      expect(prematurePreparationSuffix).not.toContain(forbiddenNode);
    }
    const preparationReview = preparationReplan.indexOf("review-plan", preparationClosure + 1);
    expectOrdered(
      preparationReplan,
      [
        "prepare-plan-unit-implementation",
        "implement-plan-unit",
        "complete-plan-unit",
        "validate-cheap",
      ],
      preparationReview,
    );

    const completionReplan = routeFor("producer completion can replan before cheap validation");
    const firstCompletion = completionReplan.indexOf("complete-plan-unit");
    const completionClosure = completionReplan.indexOf("approve-current-unit-closure");
    expect(firstCompletion).toBeGreaterThanOrEqual(0);
    expect(completionClosure).toBeGreaterThan(firstCompletion);
    expect(completionReplan.slice(firstCompletion, completionClosure)).not.toContain(
      "validate-cheap",
    );
    const completionReview = completionReplan.indexOf("review-plan", completionClosure + 1);
    expectOrdered(
      completionReplan,
      [
        "prepare-plan-unit-implementation",
        "implement-plan-unit",
        "complete-plan-unit",
        "validate-cheap",
      ],
      completionReview,
    );

    const productRepairOrigins = [
      [
        "cheap test and architecture repairs invalidate all later evidence",
        "repair-cheap-validation",
      ],
      ["cheap test and architecture repairs invalidate all later evidence", "repair-test-adequacy"],
      ["cheap test and architecture repairs invalidate all later evidence", "repair-architecture"],
      [
        "delegated completeness review sends an incomplete unit back through the cheap gate",
        "repair-unit-completeness",
      ],
      ["runtime repository failure repairs and runtime external blocker retries", "repair-runtime"],
      ["expensive repository failure repairs and external blocker retries", "repair-expensive"],
      ["per-unit rejection can repair within the approved plan", "repair-user-feedback"],
    ] as const;
    for (const [scenarioName, repairNode] of productRepairOrigins) {
      const route = routeFor(scenarioName);
      const repairIndex = route.indexOf(repairNode);
      const completionIndex = route.indexOf("complete-plan-unit", repairIndex + 1);
      const cheapValidationIndex = route.indexOf("validate-cheap", repairIndex + 1);
      expect(repairIndex).toBeGreaterThanOrEqual(0);
      expect(completionIndex).toBeGreaterThan(repairIndex);
      expect(cheapValidationIndex).toBeGreaterThan(completionIndex);
    }

    const verificationTailWithArchitecture = [
      "mark-verification-only-iteration",
      "validate-cheap",
      "review-test-adequacy",
      "route-current-verification-only",
      "review-architecture",
      "mark-product-review-current",
      "validate-runtime",
      "validate-expensive",
      "update-unit-documentation",
      "review-unit-completeness",
    ] as const;
    const verificationTailWithoutArchitecture = [
      "mark-verification-only-iteration",
      "validate-cheap",
      "review-test-adequacy",
      "route-current-verification-only",
      "validate-runtime",
      "validate-expensive",
      "update-unit-documentation",
      "review-unit-completeness",
    ] as const;
    const boundedRepairSegments = [
      [
        "a contained test repair goes back to the gate that raised it",
        ["repair-test-adequacy", ...verificationTailWithArchitecture],
      ],
      [
        "a contained architecture repair goes back to the architecture gate",
        ["repair-architecture", "review-architecture"],
      ],
      [
        "a contained completeness repair goes back to the same reviewer",
        ["repair-unit-completeness", "mark-current-evidence-iteration", "review-unit-completeness"],
      ],
      [
        "cheap verification-only repair restarts verification without a new product iteration",
        ["repair-cheap-validation", ...verificationTailWithArchitecture],
      ],
      [
        "runtime verification-only repair reruns downstream gates without architecture",
        ["repair-runtime", ...verificationTailWithoutArchitecture],
      ],
      [
        "expensive verification-only repair reruns runtime and expensive validation",
        ["repair-expensive", ...verificationTailWithoutArchitecture],
      ],
      [
        "completeness verification repair reruns the validation chain",
        ["repair-unit-completeness", ...verificationTailWithoutArchitecture],
      ],
    ] as const;
    for (const [scenarioName, expectedCone] of boundedRepairSegments) {
      const route = routeFor(scenarioName);
      const repairIndex = route.indexOf(expectedCone[0]);
      expect(repairIndex).toBeGreaterThanOrEqual(0);
      const boundaryIndex = route.indexOf(expectedCone[expectedCone.length - 1], repairIndex + 1);
      expect(boundaryIndex).toBeGreaterThan(repairIndex);
      expect(route.slice(repairIndex, boundaryIndex + 1)).toEqual(expectedCone);
    }

    const coverage = calculateCoverage(workflow, results, { includeGapAnalysis: true });
    fs.mkdirSync(COVERAGE_ARTIFACTS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(COVERAGE_ARTIFACTS_DIR, "software-development-flow.md"),
      exportCoverageReport(coverage, "markdown"),
    );
    fs.writeFileSync(
      path.join(COVERAGE_ARTIFACTS_DIR, "software-development-flow.json"),
      exportCoverageReport(coverage, "json"),
    );

    expect(coverage.unvisitedNodes).toEqual([]);
    expect(coverage.uncoveredBranches).toEqual([]);
  });
});
