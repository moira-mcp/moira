/** Authored schema, text and process projection contracts for Software Development Flow. */

import {
  detectCycles,
  inlineGlobalInputs,
  selectOutput,
  validateSchema,
  projectExecutionRun,
  type AgentDirectiveNode,
  type TeleportNode,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { sdfRouteTo } from "../../helpers/sdf-progress-fixture.js";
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

const PLAN_WRITERS = new Set(["create-plan", "repair-plan", "assemble-revised-plan"]);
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
      plan: allOutcomes,
      "plan-approval": ["progress_plan_outcome"],
      implement: ["progress_implementation_outcome"],
      "unit-validation": [
        "progress_tests_outcome",
        "progress_review_outcome",
        "progress_checkpoint_outcome",
      ],
      completeness: ["progress_review_outcome"],
      "user-review": ["progress_implementation_outcome", "progress_review_outcome"],
      checkpoint: ["progress_checkpoint_outcome"],
      "feature-validation": ["progress_finalize_outcome"],
      "final-review": ["progress_finalize_outcome", "progress_plan_outcome"],
      replan: ["progress_plan_outcome"],
      finalize: ["progress_finalize_outcome"],
      stopped: ["progress_finalize_outcome"],
    };
    const written = new Map<string, Set<string>>();
    // These steps prepare an existing workspace record. No duplicate summary or receipt.
    const workspaceOnly = new Set([
      "inspect-project",
      "map-plan-scope",
      "design-solution",
      "design-plan-unit",
      "diagnose-unit-feedback",
    ]);
    for (const node of visibleWaitingNodes.filter(
      (candidate) => candidate.type === "agent-directive" || candidate.type === "teleport",
    )) {
      const schema = inputSchemaOf(node as PresentingNode);
      if (workspaceOnly.has(node.id)) {
        expect(schema).toEqual({ type: "object", properties: {}, additionalProperties: false });
        continue;
      }
      const outcomes = (schema.globalInputs ?? []).filter((name) =>
        /^progress_\w+_outcome$/.test(name),
      );
      // The design challenge has its own active label and records the actual assessment.
      // It must not ask the author to repeat it in the implementation summary.
      if (node.id === "critique-plan-unit") {
        expect(schema.globalInputs ?? []).toEqual([]);
        continue;
      }
      expect(outcomes.length).toBeGreaterThan(0);
      // A corrected explanation replaces the review outcome only on delegated acceptance.
      const requiredOutcomes = outcomes.filter(
        (name) => node.id !== "repair-user-feedback" || name !== "progress_review_outcome",
      );
      for (const name of requiredOutcomes) expect(schema.required).toContain(name);
      const set = written.get(node.progressNodeId!) ?? new Set<string>();
      outcomes.forEach((name) => set.add(name));
      written.set(node.progressNodeId!, set);
    }
    expect(
      Object.fromEntries([...written].map(([block, set]) => [block, [...set].sort()])),
    ).toEqual(
      Object.fromEntries(Object.entries(blockOutcomes).map(([b, v]) => [b, [...v].sort()])),
    );
    expect(inputSchemaOf(presentingNode(workflow, "update-unit-documentation")).required).toContain(
      "progress_checkpoint_outcome",
    );

    const planReview = presentingNode(workflow, "review-plan");
    expect(inputSchemaOf(planReview).properties?.owner_review_required.type).toBe("boolean");
    expect(planReview.connections).toMatchObject({
      owner: "notify-plan-approval",
      success: "notify-implementation-started",
    });
    const approval = inputSchemaOf(presentingNode(workflow, "approve-plan"));
    expect(approval.globalInputs).toEqual(["progress_plan_outcome"]);
    expect(Object.keys(approval.properties ?? {})).toEqual(["plan_approval", "user_feedback"]);
    const activation = inputSchemaOf(presentingNode(workflow, "activate-reviewed-plan"));
    expect(activation.globalInputs).toEqual(["current_step_index", "progress_plan_outcome"]);
    expect(presentingNode(workflow, "activate-reviewed-plan").directive).toContain(
      "{{total_steps}} units and intended outcomes in progress_plan_outcome",
    );

    const preparation = inputSchemaOf(presentingNode(workflow, "prepare-plan-unit-implementation"));
    expect(preparation.properties?.visual_mode.enum).toEqual([
      "disabled",
      "screenshots",
      "html_report",
    ]);
    expect(preparation.properties).not.toHaveProperty("approval_required");
    const critique = presentingNode(workflow, "critique-plan-unit");
    expect(critique.inputSchema).toMatchObject({
      additionalProperties: false,
      required: ["decision", "assessment"],
      properties: {
        decision: { type: "string", enum: ["ready", "replan"] },
        assessment: { type: "string", minLength: 1, maxLength: 300, pattern: "\\S" },
      },
    });
    expect(Object.keys(inputSchemaOf(critique).properties ?? {})).toEqual([
      "decision",
      "assessment",
    ]);
    expect(critique.connections).toEqual({
      success: "implement-plan-unit",
      replan: "approve-current-unit-closure",
    });
    expect(presentingNode(workflow, "approve-current-unit-closure")).not.toHaveProperty(
      "humanGate",
    );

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
    expect(completion.directive).toContain("without project edits or early validation");
    expect(completion.directive).toContain(
      "Compare actual use with each original obligation, pre-code expectation and shared effect",
    );
    expect(completion.directive).toContain("Credit only what the observation distinguishes");
    expect(completion.directive).toContain("without running it early");
    expect(completion.directive).toContain("Update unit-report.md in place. Preserve sources");
    expect(completion.directive).toContain("primary address before any commit decision");
    expect(inputSchemaOf(completion).properties?.completion_outcome.enum).toEqual([
      "ready",
      "repair",
      "replan",
      "systemic_repair",
    ]);
    expect(inputSchemaOf(completion).properties).not.toHaveProperty("mutation_scope");
    expect(completion.connections).toEqual({
      "validate-cheap": "validate-cheap",
      repair: "implement-plan-unit",
      success: "approve-current-unit-closure",
      systemic_repair: "diagnose-systemic-defect",
    });
    const implementation = presentingNode(workflow, "implement-plan-unit");
    expect(implementation.directive).toContain("Defer later checks and permanent documentation");
    expect(implementation.directive).toContain(
      "After an older pause recover any missing design challenge",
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
      { path: "standards/authority.md", from: "authority_standards" },
      { path: "standards/contracts.md", from: "contracts_standards" },
      { path: "standards/repair.md", from: "repair_standards" },
      { path: "standards/evidence.md", from: "evidence_standards" },
      { path: "standards/retry.md", from: "retry_standards" },
      { path: "standards/closure.md", from: "closure_standards" },
      { path: "standards/plan-layout.md", from: "plan_layout_standards" },
      { path: "standards/prototype.md", from: "prototype_standards" },
      { path: "standards/architecture.md", from: "architecture_standards" },
      { path: "standards/first-use.md", from: "first_use_standards" },
    ];
    expect(materializer.files).toHaveLength(expectedStandards.length);
    const nodeText = JSON.stringify(workflow.nodes);
    for (const file of expectedStandards) {
      expect(materializer.files).toContainEqual(file);
      expect(nodeText).not.toContain(`{{${file.from}}}`);
      expect(nodeText).toContain(`{{workspace_path}}/${file.path}`);
    }
    expect([...new Set(nodeText.match(/standards\/[\w-]+\.md/g))].sort()).toEqual(
      expectedStandards.map(({ path }) => path).sort(),
    );
    expect(implementation.directive).toContain("standards/contracts.md");
    expect(implementation.directive).not.toContain("standards/closure.md");
    const feedback = presentingNode(workflow, "repair-user-feedback");
    expect(feedback.directive).toContain("standards/repair.md");
    expect(inputSchemaOf(feedback).globalInputs).toContain("progress_review_outcome");
    expect(inputSchemaOf(feedback).required).not.toContain("progress_review_outcome");
    expect(feedback.inputSchema).toMatchObject({
      allOf: expect.arrayContaining([
        {
          if: { properties: { resolution: { const: "delegated" } }, required: ["resolution"] },
          then: { required: ["progress_review_outcome"] },
          else: { not: { required: ["progress_review_outcome"] } },
        },
      ]),
    });
    expect(feedback.connections).toMatchObject({
      delegated: "route-plan-complete",
      presentation: "review-plan-unit-with-user",
      replace: "create-and-upload-step-report",
    });
    for (const id of ["reconcile-completion", "reconcile-partial", "reconcile-stop"]) {
      const directive = presentingNode(workflow, id).directive;
      expect(directive).toContain("standards/closure.md");
      expect(directive).toContain("standards/authority.md");
    }

    // A plan unit fixes the outcome and its acceptance, never the deliverable. The rule lives in the
    // planning standard, which is where every plan writer is pointed; the prose case is stated
    // explicitly because the file-and-symbol wording above only catches the code one.
    const planning = String(workflow.variableRegistry?.planning_standards?.default ?? "");
    expect(planning).toContain("## A unit does not carry the deliverable");
    expect(planning).toContain("Leave architecture and tactics open where the agreement permits");
    expect(planning).toContain(
      "If copying the plan would finish the task, even prose can pass two reviews on the same untested assumptions",
    );
    expect(planning).toContain(
      "State `visualMode` as exactly `disabled`, `screenshots` or `html_report`, and `userApproval` as `true` or `false`",
    );
    for (const id of [...PLAN_WRITERS, "review-plan"]) {
      const directive = presentingNode(workflow, id).directive;
      expect(directive).toContain("standards/assignment.md");
      expect(directive).toContain("standards/planning.md");
      expect(directive).toContain("standards/plan-layout.md");
      expect(directive).toContain("standards/prototype.md");
      expect(directive).toContain("standards/first-use.md");
    }
    for (const id of [...PLAN_WRITERS, "review-plan"].filter((id) => id !== "create-plan")) {
      expect(presentingNode(workflow, id).directive).toContain("standards/retry.md");
    }

    const authority = String(workflow.variableRegistry?.authority_standards?.default);
    expect(authority).toContain(
      "Keep push, pull requests, merge, publication, release and deployment outside the plan",
    );
    expect(authority).toContain("A reminder preserves a request without granting permission");
    const createPlan = presentingNode(workflow, "create-plan");
    expect(createPlan.directive).toContain(
      "plans/{{plan_revision}}/plan.md and every step-N/plan.md there",
    );
    expect(createPlan.directive).toContain("standards/authority.md");
    expect(createPlan.directive).toContain(
      "Delivery and follow-ups for local limits and affected reminders",
    );
    expect(presentingNode(workflow, "repair-plan").directive).toContain(
      "If scope, material decisions or accepted conclusions must change, leave the plan unchanged",
    );
    for (const id of [
      "revise-plan-after-rejection",
      "revise-plan-for-replan",
      "revise-plan-after-feedback",
      "revise-plan-for-teleport",
    ]) {
      const entry = presentingNode(workflow, id);
      expect(inputSchemaOf(entry).globalInputs).toEqual(["progress_plan_outcome"]);
      expect(entry.directive).toContain("standards/assignment.md → Change of scope");
      expect(entry.directive).toContain("standards/authority.md");
    }
    const assignment = String(workflow.variableRegistry?.assignment_standards?.default);
    expect(assignment).toContain("When the agreed task scope changes, update the run's name");
    expect(assignment).toContain(
      "Keep the name when only order, implementation approach or stage changes",
    );
    const assembly = presentingNode(workflow, "assemble-revised-plan");
    expect(assembly.inputSchema).toMatchObject({
      xPreservePlanPrefix: {
        planProperty: "plan_units",
        boundaryContextProperty: "completed_units",
      },
      required: expect.arrayContaining(["goal_summary", "plan_units", ...allOutcomes]),
    });
    expect(assembly.directive).toContain(
      "{{completed_units}} closed positions with direct original acceptance and evidence links",
    );
    expect(assembly.directive).toContain(
      "every step-N/plan.md there. Copy unchanged assignments programmatically",
    );
    const owner = presentingNode(workflow, "capture-task-and-context");
    expect(owner.directive).toContain("./moira-ws/software-development-flow-{task-name}");
    expect(owner.directive).toContain(
      "Save authorized follow-ups once with add-reminder, conditional on current acceptance and authority",
    );
    expect(owner.directive).toContain("Keep external delivery with the caller");
    expect(workflow.runtimePolicy?.externalVariableWrites).toBeUndefined();

    // The reviewer contract has one home: the finding format no longer repeats across directives.
    expect(JSON.stringify(workflow)).not.toContain("do not stop after the first");
    for (const id of [
      "review-solution",
      "review-plan",
      "review-final-semantics",
      "review-unit-completeness",
    ]) {
      expect(presentingNode(workflow, id).directive).toContain("standards/review.md");
    }
    const adequacy = presentingNode(workflow, "review-test-adequacy");
    expect(adequacy.directive).toContain(
      "on pass preserve the run result and update its basis in Deterministic",
    );
    expect(adequacy.directive).toContain(
      "Only for a blocking finding keep the cause, scope, reproducer and owner",
    );
    expect(adequacy.directive).toContain("Judge tests locally");
    expect(adequacy.connections.success).toBe("validate-runtime");
    expect(adequacy.directive).toContain("iteration-{{current_iteration}}/test-adequacy-review.md");
    expect(`${adequacy.directive} ${adequacy.completionCondition}`).not.toContain("fallback");

    const review = String(workflow.variableRegistry?.review_standards?.default);
    expect(review).toContain("separate reviewer who neither produced nor repaired the subject");
    expect(review).toContain("Missing independence or essential evidence keeps the decision open");
    expect(review).toContain("Decide independently on the complete current subject");
    expect(review).toContain("Only independent judgment can withdraw an independent objection");
    expect(review).toContain("Technical review grants no delivery authority");
    const completeness = presentingNode(workflow, "review-unit-completeness");
    expect(completeness.directive).toContain(
      "Delegate independent review of the whole documented unit",
    );
    expect(completeness.directive).toContain(
      "iteration-{{current_iteration}}/completeness-review.md",
    );
    expect(completeness.directive).toContain("Use null pending the HTML decision");
    expect(completeness.directive).toContain("Use true for personal approval in either mode");
    expect(completeness.directive).toContain("verify the checkpoint, including hook effects");
    const unified = review.split("## Unified review")[1].split("\n## ")[0];
    expect(unified).toContain("evidence.md");
    const firstUse = String(workflow.variableRegistry?.first_use_standards?.default);
    expect(firstUse).toContain("prefer a lighter available model");
    expect(firstUse).toContain("A visual trial needs image input and interface control");
    const start = workflow.nodes.find((node) => node.id === "start");
    expect(start).not.toHaveProperty("initialData");
    expect(workflow.nodes.filter((node) => node.type === "lock")).toEqual([]);

    const checkpoint = presentingNode(workflow, "checkpoint-plan-unit");
    expect(checkpoint.directive).toContain("Resolve interrupted operations first");
    expect(checkpoint.directive).toContain(
      "With current permission commit this implementation with its documentation or each fix separately",
    );
    expect(checkpoint.directive).toContain(
      "preserve the reproducible base and delta without a VCS write",
    );
    expect(checkpoint.directive).toContain("Hold unresolved operations");
    expect(checkpoint.directive).toContain(
      "a verified empty delta or a verified uncommitted edition without authority",
    );
    expect(checkpoint.directive).toContain("Give no acceptance or unit credit");
    expect(inputSchemaOf(checkpoint).required).toContain("checkpoint_outcome");
    expect(inputSchemaOf(checkpoint).properties?.checkpoint_outcome.enum).toEqual([
      "completed",
      "repair",
      "revalidate",
      "replan",
      "correction",
      "systemic_repair",
    ]);
    expect(checkpoint.connections).toEqual({
      success: "review-unit-completeness",
      repair: "advance-implementation-iteration",
      revalidate: "advance-evidence-iteration",
      replan: "approve-current-unit-closure",
      correction: "mark-unit-correction",
      systemic_repair: "diagnose-systemic-defect",
    });

    for (const [node, section] of [
      ["validate-cheap", "Deterministic"],
      ["validate-runtime", "Runtime"],
    ]) {
      const directive = presentingNode(workflow, node).directive;
      expect(directive).toContain(
        "{{workspace_path}}/plans/{{plan_revision}}/step-{{current_step_index}}/unit-report.md",
      );
      expect(directive).toContain(`In ${section} update each rechecked property in place`);
      expect(directive).toContain("iteration {{current_iteration}}");
    }
    for (const node of ["validate-runtime", "validate-feature-wide"]) {
      expect(presentingNode(workflow, node).directive).toContain("Choose the environment");
    }
    const runtime = presentingNode(workflow, "validate-runtime");
    expect(runtime.directive).toContain("{{prepare-plan-unit-implementation.visual_mode}}");
    expect(runtime.directive).toContain(
      "Inspect one set against expectations and preserve those images for reuse",
    );
    expect(runtime.directive).toContain("A required capture rules out not_applicable");
    const unitReview = presentingNode(workflow, "review-plan-unit-with-user");
    expect(unitReview.directive).toContain("{{create-and-upload-step-report.report_url}}");
    expect(unitReview.directive).toContain(
      "Do not repeat alerts, capture, produce reports, repair, change policy or modify version control",
    );
    const reportProducer = presentingNode(workflow, "create-and-upload-step-report");
    expect(reportProducer.connections).toEqual({
      approval: "notify-unit-approval-report",
      success: "notify-report-ready",
      recheck: "advance-evidence-iteration",
    });
    expect(reportProducer.directive).toContain("agentic-report@latest");
    expect(reportProducer.directive).toContain(
      "Reuse the exact inspected Runtime screenshots without recapturing",
    );
    expect(reportProducer.directive).toContain(
      "Hold failures without notification or local substitute",
    );
    const finalSemanticReview = presentingNode(workflow, "review-final-semantics");
    expect(finalSemanticReview.directive).toContain(
      "all unit assignments, revisions, accepted origins and deferred joins",
    );
    expect(finalSemanticReview.directive).toContain(
      "Keep binding decisions and safety limits visible",
    );
    expect(finalSemanticReview.directive).toContain("Require the full run after code changes");
    expect(finalSemanticReview.directive).toContain(
      "Recover the exact author and edition through linked history",
    );
    expect(finalSemanticReview.directive).toContain(
      "Record separate functionality and architecture conclusions",
    );
    expect(unified).toContain("documentation.md");
    expect(finalSemanticReview.directive).toContain("final-reviews/NNN/review.md");
    expect(inputSchemaOf(finalSemanticReview).required).toEqual([
      "review_outcome",
      "gaps_count",
      "review_file",
      "progress_finalize_outcome",
      "review_reason",
      "coverage",
      "architecture",
      "verification",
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
    expect(finalReport.directive).toContain(
      "Check original observations and report links against the accepted iteration",
    );
    expect(finalReport.connections).toEqual({
      owner: "notify-final-approval",
      success: "finalize-feature",
      retained: "finalize-feature",
      recheck: "validate-feature-wide",
    });
    const closure = String(workflow.variableRegistry?.closure_standards?.default);
    expect(closure).toContain(
      "Technical readiness grants neither product acceptance nor permission to deliver",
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
      "architecture-review.md",
      "architecture_basis_iteration",
      "product_review_iteration",
      "vcs_commits_authorized",
      "route-checkpoint-authority",
      "route-current-verification-only",
      "mark-product-review-current",
      "review-local-fix",
      "review-architecture",
      "repair-architecture",
      "validate-expensive",
      "repair-expensive",
      "notify-expensive-blocker",
      "wait-for-expensive-state-change",
      "broad-validation",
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

  function next(id: string, variables: Record<string, unknown>) {
    const node = workflow.nodes.find((candidate) => candidate.id === id);
    if (node?.type !== "condition" && node?.type !== "agent-directive") throw new Error(id);
    const { output } = selectOutput(node.cases, node.type === "condition" ? "default" : "success", {
      executionId: "review",
      workflowId: "software-development-flow",
      variables,
    });
    return node.connections[output];
  }

  test.each(["review-unit-completeness", "review-final-semantics"])(
    "%s requires three complete checklists consistent with the verdict",
    (id) => {
      const final = id === "review-final-semantics";
      const node = inlineGlobalInputs(presentingNode(workflow, id), workflow.variableRegistry);
      if (node.type !== "agent-directive") throw new Error(id);
      const schema = node.inputSchema as Record<string, unknown>;
      const valid = (answer: Record<string, unknown>) => validateSchema(answer, schema);
      const dod = final ? "overall_dod" : "unit_dod";
      const criteria = {
        coverage: [
          dod,
          "obligations_and_exceptions",
          "use_and_failures",
          "joins_and_returns",
          "interface_and_first_use",
        ],
        architecture: [
          "ownership_and_boundaries",
          "dependencies_and_cycles",
          "contracts_and_consumers",
          "complexity_and_evolution",
          "compatibility_data_and_recovery",
          "permissions_and_risks",
        ],
        verification: [
          "tests_and_regressions",
          "current_evidence_and_limits",
          "documentation",
          "consent_and_decisions",
        ],
      };
      const observed = {
        status: "pass",
        basis: "Checked the consumer against the current edition",
      };
      const groups: Record<string, Record<string, typeof observed>> = {};
      for (const [name, keys] of Object.entries(criteria)) {
        groups[name] = Object.fromEntries(keys.map((key) => [key, observed]));
      }
      const progress = final
        ? {
            review_file: "final-reviews/002/review.md",
            progress_finalize_outcome: "Reviewed the combined result",
          }
        : { progress_review_outcome: "Reviewed this unit" };
      const pass = {
        ...groups,
        ...progress,
        review_outcome: "pass",
        review_reason: "none",
        ...(final
          ? { gaps_count: 0 }
          : { unit_result_summary: "The client receives the result", approval_required: false }),
      };
      expect(valid(pass)).toBe(true);
      expect(next(id, { [id]: pass })).toBe(
        final ? "create-final-report" : "route-unit-html-report",
      );
      expect(valid({ ...pass, review_reason: undefined })).toBe(false);
      expect(valid({ ...pass, review_reason: "local" })).toBe(false);

      for (const [name, group] of Object.entries(groups)) {
        expect(valid({ ...pass, [name]: undefined })).toBe(false);
        for (const key of Object.keys(group)) {
          const withItem = (item: unknown) => ({ ...pass, [name]: { ...group, [key]: item } });
          const invalid = [
            undefined,
            { basis: observed.basis },
            { status: "pass" },
            { ...observed, basis: "  " },
            { ...observed, status: "fail" },
          ];
          for (const item of invalid) {
            expect({ name, key, item, accepted: valid(withItem(item)) }).toMatchObject({
              accepted: false,
            });
          }
          expect(
            valid(withItem({ status: "not_applicable", basis: "Outside this assignment" })),
          ).toBe(key !== dod);
        }
      }
      const failed = {
        ...groups,
        verification: {
          ...groups.verification,
          documentation: { status: "fail", basis: "The published example fails" },
        },
      };
      for (const [outcome, reason, unitTarget, finalTarget] of [
        ["repair", "local", "repair-unit-completeness", "repair-final-semantics"],
        ["repair", "evidence", "recover-review-evidence", "validate-feature-wide"],
        ["repair", "systemic_repair", "diagnose-systemic-defect", "diagnose-systemic-defect"],
        ["revise", "redesign", "mark-unit-redesign", "mark-final-redesign"],
        ["revise", "correction", "mark-unit-correction", "mark-final-correction"],
        ["revise", "replan", "approve-current-unit-closure", "advance-plan-revision-for-replan"],
      ]) {
        const returned = {
          ...failed,
          ...progress,
          review_outcome: outcome,
          review_reason: reason,
          ...(final
            ? { gaps_count: 1 }
            : outcome === "revise"
              ? { blocker_summary: "The contract needs revision" }
              : {}),
        };
        expect(valid(returned)).toBe(true);
        expect(valid({ ...returned, review_reason: "none" })).toBe(false);
        if (!final) {
          expect(
            valid({
              ...returned,
              blocker_summary: outcome === "revise" ? undefined : "Stale blocker",
            }),
          ).toBe(false);
          expect(valid({ ...returned, unit_result_summary: "Stale acceptance" })).toBe(false);
        }
        expect(next(id, { [id]: returned })).toBe(final ? finalTarget : unitTarget);
        expect(valid({ ...returned, ...groups })).toBe(false);
        expect(
          valid({ ...returned, review_reason: outcome === "repair" ? "replan" : "local" }),
        ).toBe(false);
        expect(
          valid({ ...returned, ...(final ? { gaps_count: 0 } : { approval_required: true }) }),
        ).toBe(false);
      }
      if (final) {
        expect(valid({ ...pass, gaps_count: 1 })).toBe(false);
      } else {
        expect(valid({ ...pass, approval_required: "false" })).toBe(false);
        expect(valid({ ...pass, approval_required: null })).toBe(true);
        expect(valid({ ...pass, approval_required: true })).toBe(true);
        expect(valid({ ...pass, approval_required: undefined })).toBe(false);
        expect(valid({ ...pass, unit_result_summary: undefined })).toBe(false);
      }
    },
  );

  test("reviews corrections against the original verdict and checks current obligations before each pass", () => {
    for (const id of PLAN_WRITERS) {
      const { directive } = presentingNode(workflow, id);
      expect(directive).toContain("whole task and each unit a testable definition of done");
      expect(directive).toContain("each deferred interaction to its first observable check");
    }
    expect(presentingNode(workflow, "review-plan").directive).toContain(
      "Compare both levels of DoD with each original obligation",
    );
    const activation = presentingNode(workflow, "activate-reviewed-plan");
    expect(activation.directive).toContain("Never transfer consent to changed work");
    expect(activation.connections).toMatchObject({ carried: "validate-feature-wide" });
    for (const id of ["review-unit-completeness", "review-final-semantics"]) {
      const { directive } = presentingNode(workflow, id);
      expect(directive).toContain("Start fresh for each unit and separately for the whole");
      expect(directive).toContain("own assessment before disclosing reports or prior conclusions");
      expect(directive).toContain("Reviewer continuity");
      expect(directive).toContain("Unified review");
    }
    expect(presentingNode(workflow, "repair-feature-validation").directive).toContain(
      "Unified review",
    );
    const standards = String(workflow.variableRegistry?.review_standards?.default);
    for (const rule of [
      "the full delta since the critic's edition",
      "Give the author of each open finding that delta",
      "New contrary evidence on unchanged work",
      "architecture changed, reach is uncertain or earlier conclusions lost support",
      "If the author is unavailable go straight to fresh full review",
      "including returns, restored judgments and carried work",
      "Check omissions, substitutions, duplicates, stale lists and unjustified exclusions",
      "An abstraction pays for itself in the current problem",
      "what legitimate use it could block",
      "both prohibited and permitted cases",
    ]) {
      expect(standards).toContain(rule);
    }
    const repair = presentingNode(workflow, "repair-unit-completeness");
    expect(repair.directive).toContain(
      "gate_local for a corrected workspace account with no project delta",
    );
    expect(repair.directive).toContain("including permanent documentation");
    for (const [mutation_scope, marker, target] of [
      ["gate_local", "mark-current-evidence-iteration", "review-unit-completeness"],
      ["verification_only", "mark-verification-only-iteration", "validate-cheap"],
      ["product", "advance-evidence-iteration", "complete-plan-unit"],
    ]) {
      expect(next(repair.id, { [repair.id]: { repair_outcome: "changed", mutation_scope } })).toBe(
        marker,
      );
      expect(workflow.nodes.find((n) => n.id === marker)?.connections).toEqual({ default: target });
    }
    expect(presentingNode(workflow, "recover-review-evidence").connections.success).toBe(
      "review-unit-completeness",
    );
  });

  test("checks current authority before review and closes only after the applicable decision", () => {
    expect(presentingNode(workflow, "validate-runtime").connections.success).toBe(
      "update-unit-documentation",
    );
    expect(presentingNode(workflow, "update-unit-documentation").connections.success).toBe(
      "checkpoint-plan-unit",
    );
    expect(workflow.nodes.map((n) => n.id)).not.toContain("route-vcs-authority");
    const checkpoint = "checkpoint-plan-unit";
    expect(next(checkpoint, { [checkpoint]: { checkpoint_outcome: "revalidate" } })).toBe(
      "advance-evidence-iteration",
    );
    expect(next(checkpoint, { [checkpoint]: { checkpoint_outcome: "repair" } })).toBe(
      "advance-implementation-iteration",
    );
    for (const [visual_mode, approval_required, target] of [
      ["html_report", null, "create-and-upload-step-report"],
      ["disabled", true, "notify-unit-approval"],
      ["screenshots", false, "route-plan-complete"],
    ] as const) {
      expect(
        next("route-unit-html-report", {
          operating_mode: "autonomous",
          "prepare-plan-unit-implementation": { visual_mode },
          "review-unit-completeness": { approval_required },
        }),
      ).toBe(target);
    }
    const decision = "review-plan-unit-with-user";
    expect(next(decision, { [decision]: { acceptance_decision: "rejected" } })).toBe(
      "diagnose-unit-feedback",
    );
    expect(next(decision, { [decision]: { acceptance_decision: "accepted" } })).toBe(
      "route-plan-complete",
    );
    expect(workflow.nodes.find((n) => n.id === "notify-report-ready")?.connections).toEqual({
      default: "route-plan-complete",
    });
    expect(workflow.nodes.find((n) => n.id === "route-plan-complete")).toMatchObject({
      expressions: ["completed_units = current_step_index"],
    });
    expect(
      next("create-and-upload-step-report", {
        "create-and-upload-step-report": { report_disposition: "owner" },
      }),
    ).toBe("notify-unit-approval-report");
    for (const notice of ["notify-unit-approval", "notify-unit-approval-report"]) {
      expect(workflow.nodes.find((n) => n.id === notice)?.connections).toEqual({
        default: decision,
      });
    }
  });

  test("runs combined validation again after repair or recovery and checks authority at handoff", () => {
    const combined = presentingNode(workflow, "validate-feature-wide");
    expect(combined.directive).toContain("after unit checks converge and again after code changes");
    expect(combined.directive).toContain("overall DoD, shared obligations and deferred joins");
    expect(combined.connections.success).toBe("review-final-semantics");
    for (const validation_outcome of ["evidence_gap", "repository_failure"]) {
      expect(next(combined.id, { [combined.id]: { validation_outcome } })).toBe(
        "repair-feature-validation",
      );
    }
    const wait = "wait-for-feature-state-change";
    for (const [operating_mode, blocked, retry] of [
      ["interactive", "notify-feature-blocker", combined.id],
      ["autonomous", wait, "notify-feature-retry"],
    ]) {
      expect(
        next(combined.id, {
          operating_mode,
          [combined.id]: { validation_outcome: "external_blocker" },
        }),
      ).toBe(blocked);
      expect(next(wait, { operating_mode, [wait]: { blocker_decision: "retry" } })).toBe(retry);
    }
    expect(workflow.nodes.find((n) => n.id === "notify-feature-blocker")?.connections).toEqual({
      default: wait,
    });
    expect(workflow.nodes.find((n) => n.id === "notify-feature-retry")?.connections).toEqual({
      default: combined.id,
    });
    expect(presentingNode(workflow, "repair-feature-validation").directive).toContain(
      "fresh full independent review",
    );
    for (const id of [
      "repair-feature-validation",
      "repair-final-semantics",
      "repair-finalization-repository",
    ]) {
      const repair = presentingNode(workflow, id);
      expect(repair.directive).toContain("formatter and static checks");
      expect(repair.directive).toContain("preserve reproducible base and delta");
      expect(repair.directive).toMatch(/verify hooks/i);
      expect(Object.values(repair.connections)).toContain("validate-feature-wide");
    }
    const finalize = presentingNode(workflow, "finalize-feature");
    expect(finalize.directive).toContain("Resolve prior operations first");
    expect(finalize.directive).toContain("Check current authority again");
    expect(finalize.directive).toContain("Commit only the permitted remainder");
    expect(finalize.directive).toContain(
      "Without commit rights preserve the base and delta without a VCS write",
    );
    expect(next(finalize.id, { [finalize.id]: { finalization_outcome: "pass" } })).toBe(
      "reconcile-completion",
    );
  });

  test("projects truthful progress across unit loops, replan, finalization and completion", () => {
    const projectionAt = (
      currentNodeId: string | null,
      status: "running" | "completed" = "running",
      variables: Record<string, unknown> = {},
      waitingForInputNodeId: string | null = currentNodeId,
    ) =>
      projectExecutionRun(workflow, {
        id: "progress-scenario",
        visits: currentNodeId ? sdfRouteTo(workflow, currentNodeId) : [],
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
            progress_checkpoint_outcome: "Base and delta preserved without commit permission",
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
      ["capture-task-and-context", "intake", "Capture the assignment"],
      ["materialize-development-standards", "intake", "Prepare development standards"],
      ["confirm-requirements", "intake", "Confirm requirements"],
      ["revise-requirements", "intake", "Revise requirements"],
      ["inspect-project", "health", "Inspect project and baseline"],
      ["assess-project-health", "health", "Assess project health"],
      ["wait-for-health-state-change", "health", "Resolve project-health blocker"],
      ["map-plan-scope", "plan", "Map outcomes and dependencies"],
      ["design-solution", "plan", "Design the solution · r3"],
      ["review-solution", "plan", "Review the solution · r3"],
      ["assemble-revised-plan", "plan", "Rebuild remaining work · r3"],
      ["create-plan", "plan", "Plan r3"],
      ["review-plan", "plan", "Review plan r3"],
      ["repair-plan", "plan", "Repair plan r3"],
      ["approve-plan", "plan-approval", "Plan approval"],
      ["revise-plan-after-rejection", "plan-approval", "Revise plan r3"],
      ["activate-reviewed-plan", "plan-approval", "Plan activation"],
      ["prepare-plan-unit-implementation", "implement", "Define success · 2/5"],
      ["design-plan-unit", "implement", "Design · 2/5"],
      ["critique-plan-unit", "implement", "Challenge the proposed solution"],
      ["implement-plan-unit", "implement", "Implement · 2/5"],
      ["complete-plan-unit", "implement", "Complete unit · 2/5"],
      ["validate-cheap", "unit-validation", "2/5 i4 · Checks"],
      ["repair-cheap-validation", "unit-validation", "Repair validation · 2/5 · i4"],
      ["review-test-adequacy", "unit-validation", "Review tests · 2/5 · i4"],
      ["repair-test-adequacy", "unit-validation", "Repair tests · 2/5 · i4"],
      ["validate-runtime", "unit-validation", "Runtime validation · 2/5 · i4"],
      ["wait-for-runtime-state-change", "unit-validation", "Runtime blocker · 2/5"],
      ["repair-runtime", "unit-validation", "Repair runtime · 2/5 · i4"],
      ["recover-review-evidence", "completeness", "Restore review evidence"],
      ["diagnose-systemic-defect", "unit-validation", "Diagnose a shared cause"],
      ["review-unit-completeness", "completeness", "Independent review · 2/5 · i4"],
      ["repair-unit-completeness", "completeness", "Resolve review findings · 2/5 · i4"],
      ["checkpoint-plan-unit", "checkpoint", "Checkpoint · 2/5"],
      ["approve-current-unit-closure", "replan", "Check the basis for closing this attempt"],
      ["revise-plan-for-replan", "replan", "Replan r3"],
      ["teleport-replan", "replan", "Replan · r3"],
      ["revise-plan-for-teleport", "replan", "Replan · r3"],
      ["review-plan-unit-with-user", "user-review", "Unit review · 2/5"],
      ["create-and-upload-step-report", "user-review", "Visual report · 2/5"],
      ["update-unit-documentation", "unit-validation", "Documentation · 2/5 · i4"],
      ["resolve-finalization-blocker", "finalize", "Finalization blocker"],
      ["validate-feature-wide", "feature-validation", "Feature validation"],
      ["repair-feature-validation", "feature-validation", "Repair feature validation"],
      ["wait-for-feature-state-change", "feature-validation", "Feature blocker"],
      ["review-final-semantics", "final-review", "Independent final review"],
      ["repair-final-semantics", "final-review", "Repair final evidence"],
      ["report-and-accept-feature", "final-review", "Final result review"],
      ["resolve-final-feedback", "final-review", "Resolve the objection"],
      ["revise-plan-after-feedback", "final-review", "Feedback replan · r3"],
      ["finalize-feature", "finalize", "Finalize repository"],
      ["create-final-report", "final-review", "Create final report"],
      ["repair-finalization-repository", "finalize", "Repair finalization"],
      ["reconcile-completion", "finalize", "Check completed work"],
      ["reconcile-partial", "finalize", "Check partial closure"],
      ["reconcile-stop", "stopped", "Check stopped work"],
      ["diagnose-unit-feedback", "user-review", "Diagnose the reported problem"],
      ["repair-user-feedback", "user-review", "Resolve unit feedback"],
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
      expect(projected?.title).toBe("Software Development · working revision 3");
      expect(projected?.goal).toContain("one complete repository change");
      expect(projected?.facts).toEqual([
        { label: "Working revision", value: "r3", tone: "neutral" },
      ]);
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
    ).toEqual({ default: "completeness" });
    expect(projectionAt("update-unit-documentation")?.activeNodeId).toBe("unit-validation");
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
    expect(blockCount).toBe(14);
    for (const waitingNode of [null, "create-final-report", "review-unit-completeness"]) {
      const completed = projectionAt(null, "completed", {}, waitingNode);
      expect(completed?.routeRecorded).toBe(false);
      expect(completed?.nodes.map((node) => node.status)).toEqual(
        Array(blockCount).fill("pending"),
      );
    }
  });
});
