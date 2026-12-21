/** Authored schema, text and process projection contracts for Software Development Flow. */

import {
  detectCycles,
  projectExecutionRun,
  type AgentDirectiveNode,
  type ExecutionVisit,
  type TeleportNode,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";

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

const PLAN_WRITERS = new Set([
  "create-plan",
  "repair-plan",
  "revise-plan-after-rejection",
  "revise-plan-for-replan",
  "revise-plan-for-teleport",
  "revise-plan-after-feedback",
]);
const allOutcomes = [
  "progress_intake_outcome",
  "progress_plan_outcome",
  "progress_implementation_outcome",
  "progress_tests_outcome",
  "progress_review_outcome",
  "progress_checkpoint_outcome",
  "progress_finalize_outcome",
];

describe("software-development-flow", () => {
  const workflow = loadWorkflow();

  test("has the minimal filesystem-first state and authority contract", () => {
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
    // A plan revision refreshes every stage, even when entered from approval or final review.
    const blockOutcomes: Record<string, string[]> = {
      intake: ["progress_intake_outcome"],
      health: ["progress_intake_outcome"],
      plan: ["progress_plan_outcome"],
      "plan-approval": allOutcomes,
      implement: ["progress_implementation_outcome"],
      "unit-validation": ["progress_tests_outcome", "progress_review_outcome"],
      "broad-validation": ["progress_review_outcome"],
      completeness: ["progress_review_outcome", "progress_checkpoint_outcome"],
      "user-review": ["progress_implementation_outcome", "progress_review_outcome"],
      checkpoint: ["progress_checkpoint_outcome"],
      "feature-validation": ["progress_finalize_outcome"],
      "final-review": allOutcomes,
      replan: allOutcomes,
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
    expect(completion.directive).toContain("later decisions and the whole current unit");
    expect(completion.directive).toContain(
      "Which promised outcomes are missing, partial or replaced by an easier claim?",
    );
    expect(completion.directive).toContain("Finish them without repeating the later reviews");
    expect(completion.directive).toContain("Keep unit-report.md current");
    expect(completion.directive).toContain("Do not mutate permanent project documentation");
    const implementation = presentingNode(workflow, "implement-plan-unit");
    expect(implementation.completionCondition).toContain(
      "permanent project documentation remains deferred to update-unit-documentation",
    );
    expect(implementation.completionCondition).not.toContain("tests and documentation");

    // The engine materializes standards once, and every reader receives the canonical path.
    const materializer = workflow.nodes.find(
      (node) => node.id === "materialize-development-standards",
    );
    if (materializer?.type !== "materialize") throw new Error("Missing standards materialization");
    const expectedStandards = [
      { path: "standards/planning.md", from: "planning_standards" },
      { path: "standards/engineering.md", from: "engineering_standards" },
      { path: "standards/tests.md", from: "test_standards" },
      { path: "standards/documentation.md", from: "documentation_standards" },
      { path: "standards/review.md", from: "review_standards" },
      { path: "standards/assignment.md", from: "assignment_standards" },
      { path: "standards/naming.md", from: "naming_standards" },
      { path: "standards/authority.md", from: "authority_standards" },
      { path: "standards/contracts.md", from: "contracts_standards" },
      { path: "standards/repair.md", from: "repair_standards" },
      { path: "standards/evidence.md", from: "evidence_standards" },
      { path: "standards/retry.md", from: "retry_standards" },
      { path: "standards/closure.md", from: "closure_standards" },
    ];
    expect(materializer.files).toHaveLength(expectedStandards.length);
    const nodeText = JSON.stringify(workflow.nodes);
    for (const file of expectedStandards) {
      expect(materializer.files).toContainEqual(file);
      expect(nodeText).not.toContain(`{{${file.from}}}`);
    }
    expect(implementation.directive).toContain("standards/contracts.md");
    expect(implementation.directive).not.toContain("standards/closure.md");
    expect(presentingNode(workflow, "repair-user-feedback").directive).toContain(
      "standards/repair.md",
    );
    for (const id of ["reconcile-completion", "reconcile-partial", "reconcile-stop"]) {
      const directive = presentingNode(workflow, id).directive;
      expect(directive).toContain("standards/closure.md");
      expect(directive).toContain("standards/authority.md");
    }
    for (const key of [
      "planning_standards",
      "engineering_standards",
      "test_standards",
      "documentation_standards",
      "review_standards",
    ]) {
      expect(String(workflow.variableRegistry?.[key]?.default)).toContain("*Why.*");
    }

    // A plan unit fixes the outcome and its acceptance, never the deliverable. The rule lives in the
    // planning standard, which is where every plan writer is pointed; the prose case is stated
    // explicitly because the file-and-symbol wording above only catches the code one.
    const planning = String(workflow.variableRegistry?.planning_standards?.default ?? "");
    expect(planning).toContain("## A unit does not carry the deliverable");
    expect(planning).toContain("work an intelligent executor still has to do remains");
    expect(planning).toContain("satisfy by copying text out of the plan");
    expect(planning).toContain("nothing has independently judged the work");
    for (const id of [...PLAN_WRITERS, "review-plan"]) {
      const directive = presentingNode(workflow, id).directive;
      expect(directive).toContain("standards/assignment.md");
      expect(directive).toContain("standards/planning.md");
      expect(directive).toContain("standards/retry.md");
    }

    const authority = String(workflow.variableRegistry?.authority_standards?.default);
    expect(authority).toContain(
      "Never include push, pull request, merge, publication, release or deployment as units",
    );
    expect(authority).toContain("A reminder preserves a request and cannot grant authority");
    const createPlan = presentingNode(workflow, "create-plan");
    expect(createPlan.directive).toContain(
      "plans/{{plan_revision}}/plan.md and a separate step-N/plan.md",
    );
    expect(createPlan.directive).toContain("standards/authority.md");
    expect(createPlan.directive).toContain("Reconcile this run’s affected reminders");
    expect(createPlan.completionCondition).toContain("evidence, visualMode and userApproval");
    expect(presentingNode(workflow, "repair-plan").directive).toContain(
      "affect closed work or require a material revision, leave the plan unchanged",
    );
    for (const id of [
      "revise-plan-after-rejection",
      "revise-plan-for-replan",
      "revise-plan-after-feedback",
      "revise-plan-for-teleport",
    ]) {
      const directive = presentingNode(workflow, id).directive;
      expect(directive).toContain("first {{completed_units}} closed positions unchanged");
      expect(directive).toContain("a complete set of step-N/plan.md files in that revision");
      expect(directive).toContain("Add targeted work after the prefix");
      expect(directive).toContain("standards/naming.md");
      expect(directive).toContain("standards/authority.md");
    }
    const owner = presentingNode(workflow, "capture-task-and-context");
    expect(owner.directive).toContain("./moira-ws/software-development-flow-{task-name}");
    expect(owner.directive).toContain(
      "Preserve authorized caller-owned follow-ups as execution reminders",
    );
    expect(owner.directive).toContain("without adding them to development units");
    expect(owner.completionCondition).toContain("active execution reminder");
    expect(workflow.runtimePolicy?.externalVariableWrites).toBeUndefined();

    // The reviewer contract has one home: the finding format no longer repeats across directives.
    expect(JSON.stringify(workflow)).not.toContain("do not stop after the first");
    for (const id of [
      "review-plan",
      "review-architecture",
      "review-final-semantics",
      "review-unit-completeness",
    ]) {
      expect(presentingNode(workflow, id).directive).toContain("standards/review.md");
    }
    const adequacy = presentingNode(workflow, "review-test-adequacy");
    expect(adequacy.directive).toContain(
      "On pass keep the distinguishing basis in the existing Deterministic section without a separate file",
    );
    expect(adequacy.directive).toContain("Only for repair or replan record the actual finding");
    expect(adequacy.directive).toContain("Judge the current unit's test adequacy locally");
    expect(adequacy.directive).toContain("later completeness review owns independent unit review");
    expect(adequacy.completionCondition).not.toContain("Independent");
    expect(`${adequacy.directive} ${adequacy.completionCondition}`).not.toContain("fallback");

    const architecture = presentingNode(workflow, "review-architecture");
    const review = String(workflow.variableRegistry?.review_standards?.default);
    expect(review).toContain("separate reviewer who did not produce or repair its subject");
    expect(review).toContain("An unavailable independent reviewer leaves the gate open");
    expect(review).toContain("Revisiting a changed result still requires an independent decision");
    expect(architecture.directive).toContain("Delegate independent architecture review");
    expect(architecture.completionCondition).toContain(
      "returned an architecture report and verdict for this round",
    );
    const completeness = presentingNode(workflow, "review-unit-completeness");
    // The two counters coincide on ordinary runs. The review belongs to the independent verdict.
    expect(completeness.directive).toContain(
      "iteration-{{product_review_iteration}}/architecture-review.md",
    );
    expect(completeness.directive).toContain("Delegate independent assessment of the entire unit");
    expect(completeness.directive).toContain("No review alone grants delivery authority");
    expect(completeness.directive).toContain("standards/evidence.md");
    const start = workflow.nodes.find((node) => node.id === "start");
    expect(start).not.toHaveProperty("initialData");
    expect(workflow.nodes.filter((node) => node.type === "lock")).toEqual([]);

    const checkpoint = presentingNode(workflow, "checkpoint-plan-unit");
    expect(checkpoint.directive).toContain("include only task-owned unit changes");
    expect(checkpoint.directive).toContain("complete without an empty commit");
    expect(checkpoint.directive).toContain("leave this node incomplete");
    expect(inputSchemaOf(checkpoint).properties).toEqual({});

    for (const [node, section] of [
      ["validate-cheap", "Deterministic"],
      ["validate-runtime", "Runtime"],
      ["validate-expensive", "Broad"],
    ]) {
      expect(presentingNode(workflow, node).directive).toContain(
        `${section} section of {{workspace_path}}/plans/{{plan_revision}}/step-{{current_step_index}}/unit-report.md for iteration {{current_iteration}}`,
      );
    }
    const runtime = presentingNode(workflow, "validate-runtime");
    expect(runtime.directive).toContain("unit's current `visual_mode`");
    expect(runtime.directive).toContain("pass requires one inspected set. Reuse it for HTML");
    expect(runtime.directive).toContain("Never return not_applicable while a capture is required");
    const unitReview = presentingNode(workflow, "review-plan-unit-with-user");
    expect(unitReview.directive).toContain("do not decide materiality again");
    expect(unitReview.directive).toContain("Do not create or upload reports");
    const reportProducer = presentingNode(workflow, "create-and-upload-step-report");
    expect(reportProducer.directive).toContain("agentic-report@latest");
    expect(reportProducer.directive).toContain("Reuse the exact screenshots already captured");
    expect(reportProducer.directive).toContain("Do not capture again");
    expect(reportProducer.directive).toContain(
      "Hold on failure without notification or local substitute",
    );
    const finalSemanticReview = presentingNode(workflow, "review-final-semantics");
    expect(finalSemanticReview.directive).toContain("applicable visual reports and decisions");
    expect(finalSemanticReview.directive).toContain(
      "Delegate independent final review of the whole assignment",
    );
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
    const finalReport = presentingNode(workflow, "create-final-report");
    expect(finalReport.directive).toContain("{{review-final-semantics.review_file}}");
    const closure = String(workflow.variableRegistry?.closure_standards?.default);
    expect(closure).toContain(
      "A technical pass cannot confer product acceptance or delivery authority",
    );
    expect(finalReport.directive).toContain("standards/closure.md");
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
      "proof_token",
      "pending_stage",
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
      ["prepare-plan-unit-implementation", "implement", "Design · 2/5"],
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
});
