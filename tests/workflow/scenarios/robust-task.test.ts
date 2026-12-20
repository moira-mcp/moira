/** Observable scenarios for the cause-aware Robust Task. */

import {
  AgentMessageQueue,
  GraphExecutionEngine,
  GraphValidator,
  InMemoryRepository,
  MaterializeHandler,
  renderMaterializeFiles,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { calculateCoverage } from "../../helpers/coverage-calculator.js";
import { runScenario, type MockInput, type TestScenario } from "../../helpers/scenario-runner.js";
import { catalogGraph } from "../../helpers/catalog-graphs.js";

function loadWorkflow(): WorkflowGraph {
  return catalogGraph("robust-task", { baseDir: process.env.TASK_IDENTITY_CATALOG_DIR });
}

function node(workflow: WorkflowGraph, id: string): any {
  const result = workflow.nodes.find((candidate) => candidate.id === id);
  if (!result) throw new Error(`Missing workflow node: ${id}`);
  return result;
}

const plan = (revision: number) => ({
  current_plan_file: `plans/${String(revision).padStart(3, "0")}/plan.md`,
  plan_steps: [{ title: "Produce the reviewed result" }],
});

const progressOutcome = {
  intake: "Durable task contract established in interactive mode",
  plan: "Current complete plan independently reviewed and approved",
  execution: "Current plan-qualified step completed with direct evidence",
  delivery: "Reviewed result delivered with no unresolved obligation",
};

const replan = (revision: number) => ({
  ...plan(revision),
  progress_plan_outcome: `Replacement plan revision ${revision} ready for independent review`,
  progress_execution_outcome: "Pending",
  progress_step_review_outcome: "Pending",
  progress_final_review_outcome: "Pending",
});

type Verdict = "pass" | "repair" | "replan" | "blocked";

const planReview = (review_outcome: Verdict, goal = "Produce the reviewed result") => ({
  review_outcome,
  progress_plan_outcome: `Current plan review outcome: ${review_outcome}`,
  ...(review_outcome === "pass"
    ? { goal_summary: goal }
    : { failure_summary: "The plan misses a required step" }),
});

const stepEvidence = (planRevision: number, attempt: number, step = 1) => ({
  evidence_file: `steps/${step}/plans/${String(planRevision).padStart(3, "0")}/attempts/${attempt}/evidence.md`,
});

const stepVerdict = (
  planRevision: number,
  attempt: number,
  review_outcome: Verdict,
  repair_owner?: "result" | "evidence_projection",
  step = 1,
) => ({
  verdict_file: `steps/${step}/plans/${String(planRevision).padStart(3, "0")}/attempts/${attempt}/verdict.md`,
  review_outcome,
  progress_step_review_outcome: `Current step review outcome: ${review_outcome}`,
  ...(review_outcome === "pass" ? {} : { failure_summary: "The step's result is not complete" }),
  ...(repair_owner ? { repair_owner } : {}),
});

const finalReview = (
  revision: number,
  review_outcome: Verdict,
  repair_owner?: "deliverable" | "evidence_projection",
) => ({
  review_file: `final/reviews/${String(revision).padStart(3, "0")}-review.md`,
  review_outcome,
  progress_final_review_outcome: `Current final review outcome: ${review_outcome}`,
  ...(review_outcome === "pass" ? {} : { failure_summary: "The result misses a requirement" }),
  ...(repair_owner ? { repair_owner } : {}),
});

function ordinaryInputs() {
  return {
    "initialize-workspace": {
      workspace_path: "./moira-ws/robust-task-example-20260821-2300/",
      operating_mode: "interactive",
      progress_intake_outcome: progressOutcome.intake,
      execution_note: "Produce the reviewed result",
      goal_summary: "The requested result is produced and independently reviewed",
    },
    "create-plan": { ...plan(1), progress_plan_outcome: "Initial complete plan ready for review" },
    "review-plan": planReview("pass"),
    "ask-plan-review-limit": {
      decision: "finish_incomplete",
      progress_plan_outcome: "Plan review bound ended with disclosed incomplete scope",
      decision_summary: "The plan blocker cannot be corrected now.",
    },
    "fix-plan": { repair_outcome: "changed", ...replan(2) },
    "approve-plan": { decision: "yes", progress_plan_outcome: progressOutcome.plan },
    "revise-plan": replan(2),
    "execute-step": ({ variables }) => ({
      ...stepEvidence(planRevision(variables), 1, Number(variables.current_step)),
      progress_execution_outcome: progressOutcome.execution,
    }),
    "review-step": ({ variables }) =>
      stepVerdict(planRevision(variables), 1, "pass", undefined, Number(variables.current_step)),
    "repair-step": changedStep(2),
    "ask-retry-decision": {
      decision: "finish_incomplete",
      decision_file: "steps/1/decisions/001.md",
      progress_step_review_outcome: "Retry bound ended with disclosed incomplete scope",
      decision_summary: "Another repair would not change the result.",
    },
    "teleport-replan": {
      replan_reason: "The newly supplied ledger uses different posting dates.",
      progress_plan_outcome: "The remaining work needs a new date comparison.",
    },
    "final-review": finalReview(1, "pass"),
    "ask-final-review-limit": {
      decision: "accept_incomplete",
      progress_final_review_outcome: "Final review bound accepted with disclosed incomplete scope",
      decision_summary: "The remaining finding is out of reach.",
    },
    "fix-final-review": {
      repair_outcome: "changed",
      progress_final_review_outcome: "Current final finding repaired",
    },
    "deliver-result": {
      delivery_file: "final/delivery.md",
      delivery_status: "complete",
      summary: "All active requirements are satisfied.",
      progress_delivery_outcome: progressOutcome.delivery,
      result_summary: "The reviewed result is complete.",
    },
  } satisfies Record<string, MockInput>;
}

function planRevision(variables: Record<string, unknown>) {
  return Number(String(variables.current_plan_file).split("/")[1]);
}

const ordinary = ordinaryInputs();
const autonomousIntake = {
  ...ordinary["initialize-workspace"],
  operating_mode: "autonomous",
  progress_intake_outcome: "Durable task contract established in autonomous mode",
};

const openDelivery = {
  delivery_file: "final/delivery.md",
  delivery_status: "incomplete",
  summary: "The date comparison still needs an authoritative statement.",
  progress_delivery_outcome: "Open work remains on the date comparison.",
  result_summary: "The comparison remains open until the statement is available.",
};

type RouteOptions = Pick<TestScenario, "initialVariables" | "teleportAfter"> & {
  mode?: "interactive" | "autonomous";
  forcedIncomplete?: boolean;
  avoids?: string[];
  context?: Record<string, unknown>;
  // Only these owners may reject inputs. A failed answer must be followed by a valid submission.
  submissionsAfterRefusal?: Record<string, number>;
};

function scenario(
  name: string,
  overrides: Record<string, MockInput>,
  checkpoints: string[],
  {
    mode = "interactive",
    forcedIncomplete = false,
    avoids = [],
    context,
    submissionsAfterRefusal = {},
    ...options
  }: RouteOptions = {},
) {
  const mockInputs: Record<string, MockInput> = { ...ordinary, ...overrides };
  if (mode === "autonomous") mockInputs["initialize-workspace"] = autonomousIntake;
  const expectedSubmissions = { ...submissionsAfterRefusal };
  if (forcedIncomplete) {
    // Change only the status. A rejection for a missing delivery field would prove nothing.
    mockInputs["deliver-incomplete"] = ({ visitCount, variables }) => {
      expect(variables.delivery_status).toBe("incomplete");
      return visitCount === 0 ? { ...openDelivery, delivery_status: "complete" } : openDelivery;
    };
    expectedSubmissions["deliver-incomplete"] = 2;
  }
  const route: TestScenario = {
    name,
    mockInputs,
    allowValidationErrorsAt: Object.keys(expectedSubmissions),
    expect: {
      status: "completed",
      reaches: ["end"],
      maxSteps: 220,
      avoids: [...avoids, forcedIncomplete ? "deliver-result" : "deliver-incomplete"],
      contextContains: {
        workspace_path: ordinary["initialize-workspace"].workspace_path,
        delivery_file: "final/delivery.md",
        delivery_status: forcedIncomplete ? "incomplete" : "complete",
        summary: forcedIncomplete ? openDelivery.summary : ordinary["deliver-result"].summary,
        result_summary: forcedIncomplete
          ? openDelivery.result_summary
          : ordinary["deliver-result"].result_summary,
        ...context,
      },
    },
    ...options,
  };
  return {
    route,
    mode,
    expectedSubmissions,
    checkpoints: [
      ...checkpoints,
      forcedIncomplete ? "deliver-incomplete" : "deliver-result",
      "notify-completion",
    ],
  };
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

async function runRobustScenario(route: TestScenario) {
  return runScenario(loadWorkflow(), route, { engineSetup: configureMaterialize });
}

const blockedPlan = {
  blocked_reason:
    "The statement needed for the date comparison was never issued. See final/open/001.md.",
  progress_plan_outcome: "No new plan can settle the comparison without the statement.",
};

const rejectPlan = { decision: "no", progress_plan_outcome: "The date check is missing." };
const authorizePlanRepair = {
  decision: "repair",
  decision_summary: "A new statement makes one more correction possible.",
  progress_plan_outcome: "One changed plan repair authorized at the review bound",
};
const authorizeFinalRepair = {
  decision: "repair",
  decision_summary: "The corrected statement allows one more comparison.",
  progress_final_review_outcome: "One changed final repair authorized at the review bound",
};
const authorizeStepRepair = {
  decision: "retry",
  decision_summary: "The statement now includes the missing posting dates.",
  decision_file: "steps/1/decisions/001.md",
  progress_step_review_outcome: "Another changed retry authorized",
};

const reassessPlan = {
  repair_outcome: "reassess",
  reassessment_file: "plans/001/repair.md",
  progress_plan_outcome: "Plan repair exposed a missing criterion.",
};
const reassessStep = {
  repair_outcome: "reassess",
  reassessment_file: "steps/1/plans/001/attempts/1/repair.md",
  progress_step_review_outcome: "Step repair exposed an invalid comparison.",
};
const reassessFinal = {
  repair_outcome: "reassess",
  reassessment_file: "final/reviews/001-reassess.md",
  progress_final_review_outcome: "A date check is required before delivery.",
};

function changedStep(attempt: number) {
  return {
    repair_outcome: "changed",
    ...stepEvidence(1, attempt),
    progress_execution_outcome: `Comparison recorded with evidence for attempt ${attempt}`,
    progress_step_review_outcome: "Updated comparison ready for review",
  };
}

const openingStep = plan(1).plan_steps[0];
const dateCheck = { title: "Verify posting dates against the statement" };
const extended = { ...replan(2), plan_steps: [openingStep, dateCheck] };
const overwritten = { ...extended, plan_steps: [{ title: "Discard the result" }, dateCheck] };

const exhausted = [stepVerdict(1, 1, "repair", "result"), stepVerdict(1, 2, "repair", "result")];
const jump = (afterNode: string) => ({ afterNode, teleportTo: "teleport-replan" });

function reviewAttempts(
  ...attempts: [
    step: number,
    result: number,
    evidence: number,
    answer: ReturnType<typeof stepVerdict>,
  ][]
): MockInput {
  return ({ visitCount, variables }) => {
    const [current_step, step_retry, evidence_retry, answer] = attempts[visitCount];
    expect(variables).toMatchObject({ current_step, step_retry, evidence_retry });
    return answer;
  };
}

// Each planning owner can return either a complete new plan or just the reason it is blocked.
const replacements: {
  owner: string;
  before: string[];
  inputs: Record<string, MockInput>;
  options?: RouteOptions;
}[] = [
  {
    owner: "revise-plan",
    before: ["review-plan", "approve-plan"],
    inputs: { "approve-plan": [rejectPlan, ordinary["approve-plan"]] },
  },
  {
    owner: "replan-from-plan-review",
    before: ["review-plan"],
    inputs: { "review-plan": [planReview("replan"), planReview("pass")] },
  },
  {
    owner: "replan-from-plan-reassess",
    before: ["review-plan", "fix-plan"],
    inputs: {
      "review-plan": [planReview("repair"), planReview("pass")],
      "fix-plan": reassessPlan,
    },
  },
  {
    owner: "replan-from-verdict",
    before: ["review-plan", "approve-plan", "execute-step", "review-step"],
    inputs: { "review-step": [stepVerdict(1, 1, "replan"), stepVerdict(2, 1, "pass")] },
  },
  {
    owner: "replan-from-step-reassess",
    before: ["review-plan", "approve-plan", "execute-step", "repair-step"],
    inputs: {
      "review-step": [stepVerdict(1, 1, "repair", "result"), stepVerdict(2, 1, "pass")],
      "repair-step": [
        { ...reassessStep, ...stepEvidence(1, 2) },
        { ...reassessStep, progress_execution_outcome: "Superseded attempt" },
        reassessStep,
      ],
    },
    options: { submissionsAfterRefusal: { "repair-step": 3 } },
  },
  {
    owner: "replan-from-decision",
    before: ["review-plan", "approve-plan", "execute-step", "ask-retry-decision"],
    inputs: {
      "review-step": [
        ...exhausted,
        stepVerdict(2, 1, "repair", "result"),
        stepVerdict(2, 2, "pass"),
      ],
      "repair-step": [changedStep(2), { ...changedStep(2), ...stepEvidence(2, 2) }],
      "ask-retry-decision": {
        decision: "replan",
        decision_summary: "The posted dates require a new comparison.",
        decision_file: "steps/1/decisions/001.md",
        progress_step_review_outcome: "Retry exhaustion requires replanning",
      },
    },
    options: { initialVariables: { max_retries: 1 } },
  },
  {
    owner: "replan-from-final-review",
    before: ["review-plan", "approve-plan", "execute-step", "final-review"],
    inputs: { "final-review": [finalReview(1, "replan"), finalReview(2, "pass")] },
  },
  {
    owner: "replan-from-final-reassess",
    before: ["review-plan", "approve-plan", "execute-step", "final-review", "fix-final-review"],
    inputs: {
      "final-review": [finalReview(1, "repair", "deliverable"), finalReview(2, "pass")],
      "fix-final-review": reassessFinal,
    },
  },
  {
    owner: "replan-from-reality",
    before: ["review-plan", "approve-plan", "teleport-replan"],
    inputs: {},
    options: { teleportAfter: jump("execute-step") },
  },
];

const fullPlan = {
  ...ordinary["create-plan"],
  plan_steps: Array.from({ length: 30 }, (_, index) => ({ title: `Verify section ${index + 1}` })),
};

function exhaustedSecondStep(owner: "result" | "evidence_projection") {
  const counts =
    owner === "result"
      ? { step_retry: 2, evidence_retry: 1 }
      : { step_retry: 1, evidence_retry: 2 };
  const before = [
    "review-plan",
    "fix-plan",
    "review-plan",
    "approve-plan",
    "execute-step",
    "review-step",
    "execute-step",
    "review-step",
    "repair-step",
    "review-step",
    "repair-step",
    "review-step",
    "repair-step",
    "review-step",
    "ask-retry-decision",
    "replan-from-decision",
  ];
  const revised = { title: "Verify dates against the posting register" };
  const retained = {
    progress_execution_outcome: "Ledger prepared. Register comparison pending.",
    progress_step_review_outcome: "Ledger accepted. The new comparison has no verdict yet.",
    progress_final_review_outcome: "Pending",
  };
  const replacement = { ...replan(3), plan_steps: [openingStep, revised], ...retained };
  const inputs: Record<string, MockInput> = {
    "review-plan": ({ visitCount, variables }) => {
      // Observe a reset before a new step can initialize or consume either counter.
      expect(variables).toMatchObject({
        plan_review_round: [1, 2, 1][visitCount],
        step_retry: 0,
        evidence_retry: 0,
        operating_mode: "interactive",
        ...[ordinary["create-plan"], extended, replacement][visitCount],
      });
      return visitCount === 0 ? planReview("repair") : planReview("pass");
    },
    "fix-plan": { repair_outcome: "changed", ...extended },
    "review-step": [
      stepVerdict(2, 1, "pass"),
      stepVerdict(2, 1, "repair", "result", 2),
      stepVerdict(2, 2, "repair", "evidence_projection", 2),
      stepVerdict(2, 3, "repair", owner, 2),
      stepVerdict(2, 4, "repair", owner, 2),
      stepVerdict(3, 1, "pass", undefined, 2),
    ],
    "repair-step": [2, 3, 4].map((attempt) => ({
      ...changedStep(attempt),
      ...stepEvidence(2, attempt, 2),
    })),
    "ask-retry-decision": ({ directive, variables }) => {
      expect(directive).toContain("steps/2/plans/002/attempts/4/verdict.md");
      expect(variables).toMatchObject({
        current_step: 2,
        total_steps: 2,
        plan_review_round: 2,
        ...counts,
      });
      return {
        decision: "replan",
        decision_file: "steps/2/decisions/001.md",
        decision_summary: "The posting register is the only source of the missing dates.",
        progress_step_review_outcome: "Date verification requires a new source.",
      };
    },
  };
  const initialVariables = { max_retries: 2 };
  return [
    scenario(
      `a closed prefix alone preserves the exhausted ${owner} budget and review round`,
      { ...inputs, "replan-from-decision": replan(3) },
      before,
      {
        initialVariables,
        forcedIncomplete: true,
        avoids: ["final-review"],
        context: { current_step: 2, total_steps: 1, plan_review_round: 2, ...counts },
      },
    ),
    scenario(
      `a replacement with new work resets budgets after ${owner} exhaustion`,
      {
        ...inputs,
        "replan-from-decision": ({ directive, visitCount }) => {
          expect(directive).toContain("steps/2/decisions/001.md");
          expect(directive).toContain("plans/002/plan.md");
          // Replanning cannot waive the person's next approval.
          return visitCount === 0 ? { ...replacement, operating_mode: "autonomous" } : replacement;
        },
      },
      [...before, "review-plan", "approve-plan", "execute-step", "review-step", "final-review"],
      {
        initialVariables,
        submissionsAfterRefusal: { "replan-from-decision": 2 },
        context: { current_step: 3, current_step_title: revised.title, ...stepEvidence(3, 1, 2) },
      },
    ),
  ];
}

const scenarios = [
  scenario(
    "autonomous run completes without the plan approval gate",
    {},
    ["review-plan", "notify-work-started", "execute-step", "final-review"],
    { mode: "autonomous" },
  ),
  scenario("ordinary interactive execution completes", {}, [
    "initialize-workspace",
    "materialize-workflow-guide",
    "create-plan",
    "review-plan",
    "notify-plan-approval",
    "approve-plan",
    "execute-step",
    "final-review",
  ]),
  scenario(
    "an open obligation found at ordinary delivery remains visible",
    { "deliver-result": openDelivery },
    ["final-review"],
    { context: openDelivery },
  ),
  scenario(
    "no viable first plan discloses the blocker without approving or executing anything",
    {
      "create-plan": [
        { ...blockedPlan, ...plan(1) },
        { ...blockedPlan, blocked_reason: "   " },
        blockedPlan,
      ],
    },
    ["create-plan"],
    {
      forcedIncomplete: true,
      avoids: ["review-plan", "approve-plan", "execute-step"],
      submissionsAfterRefusal: { "create-plan": 3 },
    },
  ),
  ...replacements.flatMap(({ owner, before, inputs, options }) => {
    const afterFinal = owner.startsWith("replan-from-final");
    const replacement = afterFinal ? extended : { ...replan(2), plan_steps: [dateCheck] };
    return [
      scenario(
        `${owner} preserves the cause and opens a reviewed replacement`,
        { ...inputs, [owner]: replacement },
        [
          ...before,
          owner,
          "review-plan",
          "approve-plan",
          "execute-step",
          ...(owner === "replan-from-verdict" ? ["review-step"] : []),
          "final-review",
        ],
        {
          ...options,
          context: {
            current_plan_file: replacement.current_plan_file,
            plan_steps: replacement.plan_steps,
            current_step: afterFinal ? 3 : 2,
          },
        },
      ),
      scenario(
        `${owner} keeps the original plan when no replacement is possible`,
        { ...inputs, [owner]: [{ ...blockedPlan, ...replacement }, blockedPlan] },
        [...before, owner],
        {
          ...options,
          submissionsAfterRefusal: { ...options?.submissionsAfterRefusal, [owner]: 2 },
          forcedIncomplete: true,
          context: { ...plan(1), progress_plan_outcome: blockedPlan.progress_plan_outcome },
        },
      ),
    ];
  }),

  scenario(
    "plan repair creates and reviews a new immutable revision",
    {
      "review-plan": ({ variables, visitCount }) => {
        expect(variables.plan_review_round).toBe([1, 2][visitCount]);
        return visitCount === 0 ? planReview("repair") : planReview("pass");
      },
    },
    ["review-plan", "fix-plan", "review-plan"],
    { context: { current_plan_file: "plans/002/plan.md", plan_review_round: 2 } },
  ),
  scenario(
    "one additional plan repair can pass",
    {
      "review-plan": [planReview("repair"), planReview("pass")],
      "ask-plan-review-limit": authorizePlanRepair,
    },
    ["review-plan", "ask-plan-review-limit", "fix-plan", "review-plan", "approve-plan"],
    { initialVariables: { max_review_rounds: 1 } },
  ),
  scenario(
    "a failed extra plan repair immediately requires another decision",
    {
      "review-plan": planReview("repair"),
      "fix-plan": [2, 3, 4].map((revision) => ({ repair_outcome: "changed", ...replan(revision) })),
      "ask-plan-review-limit": [authorizePlanRepair, ordinary["ask-plan-review-limit"]],
    },
    [
      "review-plan",
      "fix-plan",
      "review-plan",
      "fix-plan",
      "review-plan",
      "notify-plan-review-limit",
      "ask-plan-review-limit",
      "fix-plan",
      "review-plan",
      "notify-plan-review-limit",
      "ask-plan-review-limit",
    ],
    {
      initialVariables: { max_review_rounds: 3, max_retries: 1 },
      forcedIncomplete: true,
      avoids: ["approve-plan", "execute-step"],
      context: { plan_review_round: 4, current_plan_file: "plans/004/plan.md" },
    },
  ),
  scenario(
    "autonomous plan review bound decides first and announces the decision",
    { "review-plan": planReview("repair") },
    ["review-plan", "ask-plan-review-limit", "notify-plan-limit-decided"],
    {
      initialVariables: { max_review_rounds: 1 },
      forcedIncomplete: true,
      mode: "autonomous",
    },
  ),
  scenario(
    "a changed attempt requires both its new evidence and a refreshed execution synopsis",
    {
      "review-step": reviewAttempts(
        [1, 0, 0, stepVerdict(1, 1, "repair", "result")],
        [1, 1, 0, stepVerdict(1, 2, "pass")],
      ),
      "repair-step": [
        {
          repair_outcome: "changed",
          ...stepEvidence(1, 2),
          progress_step_review_outcome: "Changed the result",
        },
        changedStep(2),
      ],
    },
    ["review-step", "repair-step", "review-step", "final-review"],
    {
      submissionsAfterRefusal: { "repair-step": 2 },
      context: {
        current_step: 2,
        step_retry: 0,
        evidence_retry: 0,
        ...stepEvidence(1, 2),
        progress_execution_outcome: changedStep(2).progress_execution_outcome,
      },
    },
  ),
  scenario(
    "evidence repairs preserve result retries and both counters reset on the next step",
    {
      "create-plan": { ...ordinary["create-plan"], plan_steps: extended.plan_steps },
      "review-step": reviewAttempts(
        [1, 0, 0, stepVerdict(1, 1, "repair", "evidence_projection")],
        [1, 0, 1, stepVerdict(1, 2, "repair", "result")],
        [1, 1, 1, stepVerdict(1, 3, "repair", "evidence_projection")],
        [1, 1, 2, stepVerdict(1, 4, "pass")],
        [2, 0, 0, stepVerdict(1, 1, "repair", "result", 2)],
        [2, 1, 0, stepVerdict(1, 2, "pass", undefined, 2)],
      ),
      "repair-step": [
        changedStep(2),
        changedStep(3),
        changedStep(4),
        { ...changedStep(2), ...stepEvidence(1, 2, 2) },
      ],
    },
    [
      "execute-step",
      "review-step",
      "repair-step",
      "review-step",
      "repair-step",
      "review-step",
      "repair-step",
      "review-step",
      "execute-step",
      "review-step",
      "repair-step",
      "review-step",
      "final-review",
    ],
    {
      initialVariables: { max_retries: 2 },
      avoids: ["ask-retry-decision"],
      context: { step_retry: 0, evidence_retry: 0, current_step: 3 },
    },
  ),
  scenario(
    "a granted retry can pass without authorizing a repair on the next step",
    {
      "create-plan": { ...ordinary["create-plan"], plan_steps: extended.plan_steps },
      "review-step": [
        ...exhausted,
        stepVerdict(1, 3, "pass"),
        stepVerdict(1, 1, "repair", "result", 2),
        stepVerdict(1, 2, "pass", undefined, 2),
      ],
      "repair-step": ({ directive, visitCount }) => {
        const [step, attempt] = [
          [1, 1],
          [1, 2],
          [2, 1],
        ][visitCount];
        const finding = stepVerdict(1, attempt, "repair", "result", step);
        expect(directive).toContain(finding.verdict_file);
        expect(directive).toContain(stepEvidence(1, attempt, step).evidence_file);
        expect(directive?.includes(authorizeStepRepair.decision_file)).toBe(visitCount === 1);
        return { ...changedStep(attempt + 1), ...stepEvidence(1, attempt + 1, step) };
      },
      "ask-retry-decision": authorizeStepRepair,
    },
    [
      "execute-step",
      "repair-step",
      "notify-escalation",
      "ask-retry-decision",
      "repair-step",
      "execute-step",
      "repair-step",
      "final-review",
    ],
    { initialVariables: { max_retries: 1 }, context: { current_step: 3 } },
  ),
  scenario(
    "an extra result repair does not restore automatic retries",
    {
      "review-step": [1, 2, 3, 4].map((attempt) => stepVerdict(1, attempt, "repair", "result")),
      "repair-step": [changedStep(2), changedStep(3), changedStep(4)],
      "ask-retry-decision": [
        authorizeStepRepair,
        { ...ordinary["ask-retry-decision"], decision_file: "steps/1/decisions/002.md" },
      ],
    },
    [
      "review-step",
      "repair-step",
      "review-step",
      "repair-step",
      "review-step",
      "ask-retry-decision",
      "repair-step",
      "review-step",
      "ask-retry-decision",
    ],
    {
      initialVariables: { max_retries: 2, max_review_rounds: 4 },
      forcedIncomplete: true,
      avoids: ["final-review"],
      context: { current_step: 1, step_retry: 3, evidence_retry: 0 },
    },
  ),
  scenario(
    "an exhausted evidence budget requires a decision even when changing repair owners",
    {
      "review-step": reviewAttempts(
        [1, 0, 0, stepVerdict(1, 1, "repair", "evidence_projection")],
        [1, 0, 1, stepVerdict(1, 2, "repair", "evidence_projection")],
        [1, 0, 2, stepVerdict(1, 3, "repair", "result")],
        [1, 1, 2, stepVerdict(1, 4, "repair", "evidence_projection")],
      ),
      "repair-step": [changedStep(2), changedStep(3), changedStep(4)],
      "ask-retry-decision": [
        authorizeStepRepair,
        { ...ordinary["ask-retry-decision"], decision_file: "steps/1/decisions/002.md" },
      ],
    },
    [
      "review-step",
      "repair-step",
      "review-step",
      "repair-step",
      "review-step",
      "ask-retry-decision",
      "notify-retry-decided",
      "repair-step",
      "review-step",
      "ask-retry-decision",
      "notify-retry-decided",
    ],
    {
      initialVariables: { max_retries: 2, max_review_rounds: 4 },
      forcedIncomplete: true,
      mode: "autonomous",
      avoids: ["final-review"],
      context: { current_step: 1, step_retry: 1, evidence_retry: 2 },
    },
  ),
  scenario(
    "changing to evidence cannot bypass result exhaustion",
    {
      "review-step": [exhausted[0], stepVerdict(1, 2, "repair", "evidence_projection")],
    },
    ["review-step", "repair-step", "review-step", "notify-escalation", "ask-retry-decision"],
    {
      initialVariables: { max_retries: 1 },
      forcedIncomplete: true,
      context: { current_step: 1, step_retry: 1, evidence_retry: 0 },
    },
  ),
  scenario(
    "after a final correction the reviewer receives the exact report that prompted it",
    {
      "final-review": ({ directive, visitCount, variables }) => {
        expect(variables.final_review_round).toBe([1, 2][visitCount]);
        // The review number need not match the automatic round.
        const finding = finalReview(7, "repair", "deliverable");
        expect(directive?.includes(finding.review_file)).toBe(visitCount === 1);
        return visitCount === 0 ? finding : finalReview(8, "pass");
      },
      "ask-final-review-limit": authorizeFinalRepair,
    },
    ["final-review", "ask-final-review-limit", "fix-final-review", "final-review"],
    { initialVariables: { max_review_rounds: 1 } },
  ),
  scenario(
    "an unsuccessful extra final correction is immediately reviewed and escalated again",
    {
      "final-review": [1, 2, 3, 4].map((revision) =>
        finalReview(revision, "repair", "deliverable"),
      ),
      "ask-final-review-limit": [authorizeFinalRepair, ordinary["ask-final-review-limit"]],
    },
    [
      "final-review",
      "fix-final-review",
      "final-review",
      "fix-final-review",
      "final-review",
      "notify-final-review-limit",
      "ask-final-review-limit",
      "fix-final-review",
      "final-review",
      "notify-final-review-limit",
      "ask-final-review-limit",
    ],
    {
      initialVariables: { max_review_rounds: 3, max_retries: 1 },
      forcedIncomplete: true,
      context: { final_review_round: 4 },
    },
  ),
  scenario(
    "autonomous final review bound decides first and announces the decision",
    {
      "final-review": finalReview(1, "repair", "deliverable"),
    },
    ["final-review", "ask-final-review-limit", "notify-final-limit-decided"],
    {
      initialVariables: { max_review_rounds: 1 },
      forcedIncomplete: true,
      mode: "autonomous",
    },
  ),

  scenario(
    "plan review can report that no correction is available",
    { "review-plan": planReview("blocked") },
    ["review-plan"],
    { forcedIncomplete: true, avoids: ["approve-plan", "fix-plan"] },
  ),
  scenario(
    "a blocked plan repair cannot replace the reviewed plan",
    {
      "review-plan": planReview("repair"),
      "fix-plan": [
        { ...reassessPlan, repair_outcome: "blocked", ...plan(2) },
        { ...reassessPlan, repair_outcome: "blocked" },
      ],
    },
    ["review-plan", "fix-plan"],
    {
      forcedIncomplete: true,
      submissionsAfterRefusal: { "fix-plan": 2 },
      context: { ...plan(1), plan_review_round: 1 },
    },
  ),
  scenario(
    "step review can stop without a repair owner",
    { "review-step": stepVerdict(1, 1, "blocked") },
    ["review-step"],
    {
      forcedIncomplete: true,
      avoids: ["final-review", "repair-step"],
      context: { current_step: 1 },
    },
  ),
  scenario(
    "a blocked evidence repair cannot substitute a new attempt",
    {
      "review-step": stepVerdict(1, 1, "repair", "evidence_projection"),
      "repair-step": [
        { ...reassessStep, repair_outcome: "blocked", ...stepEvidence(1, 2) },
        { ...reassessStep, repair_outcome: "blocked" },
      ],
    },
    ["review-step", "repair-step"],
    {
      forcedIncomplete: true,
      submissionsAfterRefusal: { "repair-step": 2 },
      context: { ...stepEvidence(1, 1), step_retry: 0, evidence_retry: 0 },
    },
  ),
  scenario(
    "final review can report that further correction is impossible",
    { "final-review": finalReview(1, "blocked") },
    ["final-review"],
    { forcedIncomplete: true, avoids: ["fix-final-review"] },
  ),
  scenario(
    "a blocked final correction preserves the last round",
    {
      "final-review": finalReview(1, "repair", "deliverable"),
      "fix-final-review": { ...reassessFinal, repair_outcome: "blocked" },
    },
    ["final-review", "fix-final-review"],
    { forcedIncomplete: true, context: { final_review_round: 1 } },
  ),
  scenario(
    "a teleport from mandatory incomplete delivery cannot reopen the plan",
    {
      "review-plan": planReview("repair"),
      "teleport-replan": ({ variables }) => {
        expect(variables.delivery_status).toBe("incomplete");
        return ordinary["teleport-replan"];
      },
    },
    ["ask-plan-review-limit", "teleport-replan"],
    {
      initialVariables: { max_review_rounds: 1 },
      teleportAfter: jump("deliver-incomplete"),
      forcedIncomplete: true,
      avoids: ["replan-from-reality", "approve-plan", "execute-step"],
    },
  ),
  scenario(
    "a new criterion protects the last closed step through replan, repair and renewed approval",
    {
      "final-review": [finalReview(1, "replan"), finalReview(2, "pass")],
      "replan-from-final-review": [overwritten, extended],
      "approve-plan": ({ visitCount, variables }) => {
        expect(variables["review-plan"]).toMatchObject({
          goal_summary: [
            "Produce the reviewed result",
            "Compare posting dates including month-end entries",
          ][visitCount],
        });
        return ordinary["approve-plan"];
      },
      "review-plan": [
        planReview("pass"),
        planReview("repair"),
        { review_outcome: "pass", progress_plan_outcome: "Plan reviewed" },
        planReview("pass", "Compare posting dates including month-end entries"),
      ],
      "fix-plan": [
        { repair_outcome: "changed", ...overwritten, current_plan_file: "plans/003/plan.md" },
        {
          repair_outcome: "changed",
          ...replan(3),
          plan_steps: [openingStep, { title: "Verify posting dates including month-end entries" }],
        },
      ],
    },
    [
      "review-plan",
      "approve-plan",
      "execute-step",
      "final-review",
      "replan-from-final-review",
      "review-plan",
      "fix-plan",
      "review-plan",
      "approve-plan",
      "execute-step",
      "final-review",
    ],
    {
      submissionsAfterRefusal: { "replan-from-final-review": 2, "fix-plan": 2, "review-plan": 4 },
      context: {
        ...stepEvidence(3, 1, 2),
        current_step: 3,
        current_step_title: "Verify posting dates including month-end entries",
      },
    },
  ),
  scenario(
    "a teleport changes only unfinished work and returns through approval",
    {
      "create-plan": {
        ...ordinary["create-plan"],
        plan_steps: [openingStep, { title: "Verify balances" }],
      },
      "replan-from-reality": [overwritten, extended],
    },
    [
      "review-plan",
      "approve-plan",
      "execute-step",
      "review-step",
      "teleport-replan",
      "replan-from-reality",
      "review-plan",
      "approve-plan",
      "execute-step",
      "review-step",
    ],
    {
      // The first presentation and answer precede the second step's presentation.
      teleportAfter: { ...jump("execute-step"), visitNumber: 3 },
      submissionsAfterRefusal: { "replan-from-reality": 2 },
      context: { ...stepEvidence(2, 1, 2), current_step: 3, current_step_title: dateCheck.title },
    },
  ),
  scenario(
    "a replacement containing only closed work cannot return directly to final review",
    {
      "final-review": finalReview(1, "replan"),
      "replan-from-final-review": replan(2),
    },
    ["review-plan", "final-review", "replan-from-final-review"],
    { forcedIncomplete: true, context: { current_step: 2 } },
  ),
  ...exhaustedSecondStep("result"),
  ...exhaustedSecondStep("evidence_projection"),
  scenario(
    "a plan repair cannot silently erase all open work",
    {
      "final-review": finalReview(1, "replan"),
      "replan-from-final-review": extended,
      "review-plan": [planReview("pass"), planReview("repair")],
      "fix-plan": { repair_outcome: "changed", ...replan(3) },
    },
    ["review-plan", "final-review", "review-plan", "fix-plan"],
    { forcedIncomplete: true, context: { current_step: 2, plan_review_round: 1 } },
  ),
  scenario(
    "thirty accepted steps can pass final review",
    { "create-plan": fullPlan },
    ["final-review"],
    { context: { current_step: 31, step_index: 30, ...stepEvidence(1, 1, 30) } },
  ),
  scenario(
    "a local final correction still fits after thirty accepted steps",
    {
      "create-plan": fullPlan,
      "final-review": [finalReview(1, "repair", "evidence_projection"), finalReview(2, "pass")],
    },
    ["final-review", "fix-final-review", "final-review"],
    { context: { current_step: 31, final_review_round: 2 } },
  ),
  scenario(
    "new work identified by final review after thirty steps is disclosed",
    { "create-plan": fullPlan, "final-review": finalReview(1, "replan") },
    ["final-review"],
    {
      forcedIncomplete: true,
      avoids: ["replan-from-final-review"],
      context: { current_step: 31, plan_steps: fullPlan.plan_steps },
    },
  ),
  scenario(
    "a reassessment after thirty steps cannot assign a thirty-first step",
    {
      "create-plan": fullPlan,
      "final-review": finalReview(1, "repair", "deliverable"),
      "fix-final-review": reassessFinal,
    },
    ["final-review", "fix-final-review"],
    {
      forcedIncomplete: true,
      avoids: ["replan-from-final-reassess"],
      context: { current_step: 31, final_review_round: 1, plan_steps: fullPlan.plan_steps },
    },
  ),
  scenario(
    "a teleport after thirty completed steps discloses the work that no longer fits",
    { "create-plan": fullPlan },
    ["teleport-replan"],
    {
      teleportAfter: jump("final-review"),
      forcedIncomplete: true,
      avoids: ["replan-from-reality"],
      context: { current_step: 31, plan_steps: fullPlan.plan_steps },
    },
  ),
];

// Each accepted choice needs its own invitation (interactive) or announcement
// (autonomous). Check the conversation even on returns outside a scenario's checkpoints.
const decisionNotices = {
  interactive: new Map([
    ["ask-plan-review-limit", "notify-plan-review-limit"],
    ["ask-retry-decision", "notify-escalation"],
    ["ask-final-review-limit", "notify-final-review-limit"],
  ]),
  autonomous: new Map([
    ["ask-plan-review-limit", "notify-plan-limit-decided"],
    ["ask-retry-decision", "notify-retry-decided"],
    ["ask-final-review-limit", "notify-final-limit-decided"],
  ]),
};

describe("Robust Task cause-aware contract", () => {
  const workflow = loadWorkflow();

  test("preserves the recovery, review and delivery contracts", async () => {
    const validation = await new GraphValidator().validateUnified(workflow);
    expect(validation.valid).toBe(true);
    expect(validation.issues.filter((issue) => issue.severity === "error")).toEqual([]);

    const serialized = JSON.stringify(workflow);
    for (const removed of [
      "criteria_review_round",
      "jsonFingerprint",
      "operation_state",
      "fingerprint",
      "proof_token",
      "source_epoch",
    ]) {
      expect(serialized).not.toContain(removed);
    }

    expect(node(workflow, "initialize-workspace").directive).toContain("process-id.txt");

    const materialize = node(workflow, "materialize-workflow-guide");
    expect(materialize).toMatchObject({
      type: "materialize",
      basePath: "{{workspace_path}}",
      progressNodeId: "intake",
    });
    // The scenarios observe when approval is required and when each decision is announced.
    expect(workflow.variableRegistry?.operating_mode?.enum).toEqual(["autonomous", "interactive"]);
    expect(node(workflow, "review-plan").inputSchema.properties.review_outcome.enum).toEqual([
      "pass",
      "repair",
      "replan",
      "blocked",
    ]);
    expect(node(workflow, "review-step").inputSchema.properties.repair_owner.enum).toEqual([
      "result",
      "evidence_projection",
    ]);
    expect(node(workflow, "repair-step").inputSchema.properties.repair_outcome.enum).toEqual([
      "changed",
      "reassess",
      "blocked",
    ]);
    expect(node(workflow, "final-review").inputSchema.properties.repair_owner.enum).toEqual([
      "deliverable",
      "evidence_projection",
    ]);
    expect(node(workflow, "ask-retry-decision").inputSchema.properties.decision.enum).toEqual([
      "retry",
      "replan",
      "finish_incomplete",
    ]);

    const replacementsWithRepairs = new Set([
      "fix-plan",
      ...replacements.map(({ owner }) => owner),
    ]);
    for (const writer of replacementsWithRepairs) {
      expect(node(workflow, writer).inputSchema.xPreservePlanPrefix).toMatchObject({
        planProperty: "plan_steps",
        boundaryContextProperty: "step_index",
      });
    }

    expect(node(workflow, "end").finalOutput).toEqual([
      "workspace_path",
      "delivery_file",
      "delivery_status",
      "summary",
    ]);
  });

  test("each role gets the relevant workspace guides, including on return", () => {
    const intake = node(workflow, "initialize-workspace").directive;
    expect(intake).toContain("task-requirements.md");
    expect(intake).not.toContain("assignment.md");
    const planning = ["assignment", "planning", "decisions", "retry"];
    const work = ["assignment", "work", "decisions", "retry"];
    const readers = [
      [["create-plan"], planning],
      [["approve-plan"], ["assignment"]],
      [
        ["review-plan", "fix-plan"],
        [...planning, "revision", "review"],
      ],
      [replacements.map(({ owner }) => owner), [...planning, "revision"]],
      [["execute-step"], work],
      [
        ["review-step", "repair-step", "final-review", "fix-final-review"],
        [...work, "review"],
      ],
      [
        ["ask-plan-review-limit", "ask-retry-decision", "ask-final-review-limit"],
        ["assignment", "retry"],
      ],
      [["teleport-replan"], ["assignment", "decisions", "retry"]],
      [
        ["deliver-result", "deliver-incomplete"],
        ["assignment", "delivery"],
      ],
    ];
    for (const [owners, topics] of readers) {
      for (const owner of owners) {
        const { directive } = node(workflow, owner);
        expect(directive).toContain("{{workspace_path}}");
        expect(directive).not.toContain("workflow-guide.md");
        expect(directive.includes("delivery.md")).toBe(topics.includes("delivery"));
        for (const topic of topics) expect(directive).toContain(`${topic}.md`);
      }
    }
  });

  test("planning waits for all task guides in the intake workspace, including on retry", async () => {
    const materialize = node(workflow, "materialize-workflow-guide");
    const repository = new InMemoryRepository();
    const engine = new GraphExecutionEngine(repository);
    const context = {
      variables: { workspace_path: ordinary["initialize-workspace"].workspace_path },
      nodeStates: {},
      executionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workflowId: workflow.id ?? "workflow",
      userId: "workflow-test-user",
    };
    const handler = new MaterializeHandler(
      { createMaterializeToken: () => "materialize-token" },
      () => "https://moira.example",
    );

    const topics = [
      "assignment",
      "decisions",
      "planning",
      "revision",
      "work",
      "review",
      "retry",
      "delivery",
    ];
    const files = await renderMaterializeFiles(materialize, workflow.variableRegistry, context);
    expect(files).toHaveLength(topics.length);
    for (const topic of topics) {
      const content = workflow.variableRegistry?.[`${topic}_guide`]?.default;
      expect(content).toMatch(/\S/u);
      expect(files).toContainEqual({ path: `${topic}.md`, content });
    }

    // A grant does not confirm extraction. Present the same step again without a completion.
    for (let presentation = 0; presentation < 2; presentation++) {
      const queue = new AgentMessageQueue();
      const result = await handler.execute(
        materialize,
        context,
        queue,
        repository,
        engine,
        undefined,
        workflow.variableRegistry,
      );
      expect(result.action).toBe("pause");
      expect(result.outputPath).toBeUndefined();
      const message = queue.peekNext();
      expect(message).toMatchObject({
        nodeId: "materialize-workflow-guide",
        directive: expect.stringContaining(context.variables.workspace_path),
      });
      for (const { path } of files) {
        expect(message).toMatchObject({ directive: expect.stringContaining(path) });
      }
    }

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

  test("representative routes cover every node and branch", async () => {
    const results = [];
    for (const { route } of scenarios) {
      results.push(await runRobustScenario(route));
    }
    expect(
      results
        .filter((result) => !result.passed)
        .map(({ scenario, error, failedExpectations }) => ({
          scenario,
          error,
          failedExpectations,
        })),
    ).toEqual([]);
    const actions = new Set(
      workflow.nodes.filter((n) => n.type === "agent-directive").map((n) => n.id),
    );
    const notices = new Set(
      workflow.nodes
        .filter((n) => n.type === "user-notification" || n.type === "telegram-notification")
        .map((n) => n.id),
    );
    for (const [index, result] of results.entries()) {
      const { route, mode, checkpoints, expectedSubmissions } = scenarios[index];
      // A paused or rejected answer has no exit. Count only the accepted transitions,
      // in order, and include every repeat of the selected checkpoints.
      const accepted = result.visits.filter(({ exitKey }) => exitKey !== null);
      const conversation = accepted.filter(
        ({ nodeId }) => actions.has(nodeId) || notices.has(nodeId),
      );
      // Visits record deltas. A second identical verdict still needs a new announcement.
      let planVerdict: unknown;
      const expected = conversation.flatMap(({ nodeId, changes }) => {
        planVerdict = changes["review-plan.review_outcome"] ?? planVerdict;
        // Only decisions establish what should be announced. Never take a message as its own justification.
        if (notices.has(nodeId) || nodeId === "approve-plan") return [];
        if (nodeId === "deliver-result" || nodeId === "deliver-incomplete")
          return [nodeId, "notify-completion"];
        if (nodeId === "review-plan" && planVerdict === "pass") {
          return mode === "interactive"
            ? [nodeId, "notify-plan-approval", "approve-plan"]
            : [nodeId, "notify-work-started"];
        }
        const notice = decisionNotices[mode].get(nodeId);
        if (!notice) return [nodeId];
        return mode === "interactive" ? [notice, nodeId] : [nodeId, notice];
      });
      expect({ name: route.name, dialogue: conversation.map(({ nodeId }) => nodeId) }).toEqual({
        name: route.name,
        dialogue: expected,
      });
      const exits = accepted.map(({ nodeId }) => nodeId).filter((id) => checkpoints.includes(id));
      expect({ name: route.name, exits }).toEqual({ name: route.name, exits: checkpoints });
      for (const [owner, submissions] of Object.entries(expectedSubmissions)) {
        expect({ name: route.name, owner, count: result.inputSubmissionCounts[owner] }).toEqual({
          name: route.name,
          owner,
          count: submissions,
        });
      }
    }

    const coverage = calculateCoverage(workflow, results);
    expect({
      nodeCoverage: coverage.nodeCoverage,
      branchCoverage: coverage.branchCoverage,
      unvisitedNodes: coverage.unvisitedNodes,
      uncoveredBranches: coverage.uncoveredBranches,
    }).toEqual({
      nodeCoverage: 100,
      branchCoverage: 100,
      unvisitedNodes: [],
      uncoveredBranches: [],
    });
  });
});
