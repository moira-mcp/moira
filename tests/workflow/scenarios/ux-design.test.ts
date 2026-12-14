/** The engine routes UX decisions. The reviewer verifies the actual files and their digests. */
import { DatabaseError } from "@mcp-moira/shared";
import { GraphValidator, MaterializeHandler } from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { calculateCoverage } from "../../helpers/coverage-calculator.js";
import { runScenario, type MockInput, type TestScenario } from "../../helpers/scenario-runner.js";

const workflow = catalogGraph("ux-design");
const complete = { design_status: "reviewable", result_kind: "complete" };
const limited = { ...complete, result_kind: "limited" };
const clean = { review_status: "completed", issues_count: 0, review_sha256: "a".repeat(64) };
const rechecked = { ...clean, review_sha256: "b".repeat(64) };
const findings = { review_status: "completed", issues_count: 2 };
const clarify = { input_status: "clarify", question: "Who approves the pickup flow?" };
const revise = { decision: "revise", feedback: "Describe recovery when a branch closes." };
const accept = { decision: "accept" };
const stale = {
  delivery_status: "stale",
  stale_reason: "The package no longer matches the recorded review.",
};
const blocker = { blocker_summary: "The required source is unavailable." };
const spec = { kind: "specification-only", scope: "Library pickup selection and recovery" };
const acceptedOutput = {
  outcome: "accepted",
  result_summary: "Reviewed the pickup specification and future validation plan.",
  reviewed_spec: { ...spec, limitations: [] },
};
const limitedOutput = {
  outcome: "reviewed-limited",
  result_summary: "Reviewed pickup selection with a gap in branch hours.",
  reviewed_spec: { ...spec, limitations: ["Holiday hours are unknown."] },
};
const outputs = {
  "prepare-accepted": acceptedOutput,
  "prepare-limited": limitedOutput,
  "prepare-workspace-blocker": { outcome: "workspace-blocked", result_summary: "No local files." },
  "prepare-intake-blocker": { outcome: "intake-blocked", result_summary: "Missing input." },
  "prepare-design-blocker": { outcome: "design-blocked", result_summary: "No reviewable design." },
  "prepare-review-blocker": { outcome: "review-blocked", result_summary: "No current review." },
  "prepare-repair-blocker": { outcome: "repair-blocked", result_summary: "No safe repair." },
  "prepare-feedback-blocker": { outcome: "feedback-blocked", result_summary: "Outside scope." },
  "prepare-abort": { outcome: "aborted", result_summary: "The owner cancelled." },
};
const accepted = { ...acceptedOutput, delivery_status: "verified" };
const restricted = { ...limitedOutput, delivery_status: "verified" };
const submissions = { ...outputs, "prepare-accepted": accepted, "prepare-limited": restricted };

function paths(root: string) {
  return {
    design_package_path: `${root}/design-package.md`,
    validation_plan_path: `${root}/validation-plan.md`,
  };
}

function intake(overrides: Record<string, unknown> = {}): MockInput {
  return ({ executionId }) => ({
    ...paths(`./moira-ws/ux-design-${executionId}`),
    operating_mode: "autonomous",
    intake_status: "ready",
    intake_summary: "Specify library pickup selection and recovery.",
    ...overrides,
  });
}

interface Route {
  name: string;
  steps: string[];
  prepare: keyof typeof outputs;
  answers?: Record<string, MockInput>;
  initialVariables?: TestScenario["initialVariables"];
  grantError?: boolean;
  interactive?: boolean;
  digest?: string;
  teleportAfter?: TestScenario["teleportAfter"];
}

const inspect = ["materialize-workspace", "inspect-inputs"];
const clarified = [...inspect, "clarify-inputs"];
const capture = [...inspect, "capture-design-contract"];
const synthesis = ["create-design-package", "review-design"];
const reviewed = [...capture, ...synthesis];
const presented = [...reviewed, "present-for-approval"];
const feedback = [...presented, "apply-user-feedback"];
const revised = {
  "review-design": [clean, rechecked],
  "apply-user-feedback": {
    feedback_status: "changed",
    repair_reach: "contained",
    result_kind: "complete",
  },
};
const presentedAgain = [...feedback, "review-design", "present-for-approval"];

const autonomous: Route = {
  name: "autonomous acceptance",
  steps: reviewed,
  prepare: "prepare-accepted",
};
const direct: Route[] = [
  autonomous,
  {
    name: "explicit limitations survive review",
    answers: { "create-design-package": limited },
    steps: reviewed,
    prepare: "prepare-limited",
  },
  {
    name: "workspace grant failed",
    grantError: true,
    steps: [],
    prepare: "prepare-workspace-blocker",
  },
  {
    name: "intake blocked after workspace verification",
    answers: { "capture-design-contract": intake({ intake_status: "blocked", ...blocker }) },
    steps: capture,
    prepare: "prepare-intake-blocker",
  },
  {
    name: "design cannot be reviewed",
    answers: { "create-design-package": { design_status: "blocked", ...blocker } },
    steps: [...capture, "create-design-package"],
    prepare: "prepare-design-blocker",
  },
  {
    name: "reviewer unavailable",
    answers: { "review-design": { review_status: "blocked", ...blocker } },
    steps: reviewed,
    prepare: "prepare-review-blocker",
  },
  {
    name: "no authorized repair",
    answers: {
      "review-design": findings,
      "repair-design": { repair_status: "blocked", ...blocker },
    },
    steps: [...reviewed, "repair-design"],
    prepare: "prepare-repair-blocker",
  },
  {
    name: "feedback cannot be applied",
    interactive: true,
    answers: {
      "present-for-approval": revise,
      "apply-user-feedback": { feedback_status: "blocked", ...blocker },
    },
    steps: feedback,
    prepare: "prepare-feedback-blocker",
  },
  {
    name: "owner cancels at presentation",
    interactive: true,
    answers: { "present-for-approval": { decision: "abort" } },
    steps: presented,
    prepare: "prepare-abort",
  },
];

const routes: Route[] = [
  ...direct,
  {
    name: "delivery succeeded but the files are unavailable",
    answers: { "inspect-inputs": { input_status: "unavailable", ...blocker } },
    steps: inspect,
    prepare: "prepare-workspace-blocker",
  },
  {
    name: "cannot ask for the missing decision",
    answers: { "inspect-inputs": { input_status: "blocked", ...blocker } },
    steps: inspect,
    prepare: "prepare-intake-blocker",
  },
  {
    name: "owner cannot resolve the question",
    answers: { "inspect-inputs": clarify, "clarify-inputs": { decision: "blocked", ...blocker } },
    steps: clarified,
    prepare: "prepare-intake-blocker",
  },
  {
    name: "owner cancels at clarification",
    answers: { "inspect-inputs": clarify, "clarify-inputs": { decision: "abort" } },
    steps: clarified,
    prepare: "prepare-abort",
  },
  {
    name: "owner cancels during intake",
    answers: { "capture-design-contract": intake({ intake_status: "abort" }) },
    steps: capture,
    prepare: "prepare-abort",
  },
  {
    name: "clarification selects interactive approval",
    interactive: true,
    answers: {
      "inspect-inputs": clarify,
      "clarify-inputs": { decision: "answer", answer: "I will approve the final specification." },
    },
    steps: [...clarified, "capture-design-contract", ...synthesis, "present-for-approval"],
    prepare: "prepare-accepted",
  },
  {
    name: "review lost before the owner can approve the revision",
    interactive: true,
    answers: {
      ...revised,
      "present-for-approval": [revise, { decision: "stale", blocker_summary: stale.stale_reason }],
    },
    steps: presentedAgain,
    prepare: "prepare-review-blocker",
  },
  {
    name: "a stale review blocks a first delivery without any prior outcome",
    answers: { "prepare-accepted": stale },
    steps: [...reviewed, "prepare-accepted"],
    prepare: "prepare-review-blocker",
  },
  {
    name: "stale evidence overrides inherited acceptance after explicit approval of the revision",
    initialVariables: acceptedOutput,
    interactive: true,
    answers: { ...revised, "present-for-approval": [revise, accept], "prepare-accepted": stale },
    steps: [...presentedAgain, "prepare-accepted"],
    prepare: "prepare-review-blocker",
  },
  {
    name: "a lost reviewer cannot be replaced by the previous clean result",
    interactive: true,
    answers: {
      ...revised,
      "present-for-approval": revise,
      "review-design": [clean, { review_status: "blocked", ...blocker }],
    },
    steps: [...feedback, "review-design"],
    prepare: "prepare-review-blocker",
  },
  {
    name: "stale evidence overrides an inherited limited handoff",
    initialVariables: limitedOutput,
    answers: { "create-design-package": limited, "prepare-limited": stale },
    steps: [...reviewed, "prepare-limited"],
    prepare: "prepare-review-blocker",
  },
  {
    name: "a contained repair limits the package and needs a clean review",
    answers: {
      "review-design": [findings, clean],
      "repair-design": {
        repair_status: "changed",
        repair_reach: "contained",
        result_kind: "limited",
      },
    },
    steps: [...reviewed, "repair-design", "review-design"],
    prepare: "prepare-limited",
  },
  {
    name: "a contract repair needs new synthesis and review",
    answers: {
      "review-design": [findings, clean],
      "repair-design": {
        repair_status: "changed",
        repair_reach: "contract",
        result_kind: "limited",
      },
    },
    steps: [...reviewed, "repair-design", ...synthesis],
    prepare: "prepare-accepted",
  },
  {
    name: "contained feedback needs new review and acceptance of the limitation",
    interactive: true,
    answers: {
      "review-design": [clean, rechecked],
      "present-for-approval": [revise, accept],
      "apply-user-feedback": {
        feedback_status: "changed",
        repair_reach: "contained",
        result_kind: "limited",
      },
    },
    steps: presentedAgain,
    prepare: "prepare-limited",
    digest: rechecked.review_sha256,
  },
  {
    name: "contract feedback needs new synthesis, review and approval",
    interactive: true,
    answers: {
      "review-design": [clean, rechecked],
      "present-for-approval": [revise, accept],
      "apply-user-feedback": {
        feedback_status: "changed",
        repair_reach: "contract",
        result_kind: "complete",
      },
    },
    steps: [...feedback, ...synthesis, "present-for-approval"],
    prepare: "prepare-accepted",
    digest: rechecked.review_sha256,
  },
  {
    name: "process revision invalidates the first review before approval",
    interactive: true,
    teleportAfter: { afterNode: "present-for-approval", teleportTo: "revise-design-process" },
    answers: {
      "create-design-package": [complete, limited],
      "review-design": [clean, rechecked],
    },
    steps: [...presented, ...synthesis, "present-for-approval"],
    prepare: "prepare-limited",
    digest: rechecked.review_sha256,
  },
];

async function run(route: Route, overrides: Record<string, MockInput> = {}) {
  const mode = route.interactive ? "interactive" : "autonomous";
  const output = outputs[route.prepare];
  const terminal = "reviewed_spec" in output ? "end" : "end-without-package";
  let workspace = "";
  const result = await runScenario(
    workflow,
    {
      name: route.name,
      initialVariables: route.initialVariables,
      mockInputs: {
        "inspect-inputs": { input_status: "ready" },
        "capture-design-contract": intake({ operating_mode: mode }),
        "create-design-package": complete,
        "review-design": clean,
        "present-for-approval": accept,
        ...submissions,
        ...route.answers,
        ...overrides,
      },
      teleportAfter: route.teleportAfter,
      expect: { status: "completed", reaches: [terminal] },
    },
    {
      engineSetup(engine) {
        const handlers = (engine as unknown as { nodeHandlers: Map<string, unknown> }).nodeHandlers;
        handlers.set(
          "materialize",
          new MaterializeHandler(
            {
              createMaterializeToken(executionId) {
                if (route.grantError) throw new DatabaseError("Workspace grant failed");
                workspace = `./moira-ws/ux-design-${executionId}`;
                return "scenario-token";
              },
            },
            () => "https://moira.example",
          ),
        );
      },
    },
  );
  const expected =
    terminal === "end"
      ? {
          ...output,
          workspace_path: "./moira-ws/ux-design-{{executionId}}",
          ...paths(workspace),
          operating_mode: mode,
          review_sha256: route.digest ?? clean.review_sha256,
        }
      : output;
  return { result, terminal, expected };
}

describe("ux-design", () => {
  test("validates the executable UX workflow", async () => {
    expect(await new GraphValidator().validateWorkflow(workflow)).toMatchObject({
      valid: true,
      errors: [],
    });
  });

  test("only clarification and approval wait for a person, without notifications", () => {
    const gates = Object.fromEntries(
      workflow.nodes.flatMap((node) => {
        if (node.type !== "agent-directive" || !node.humanGate) return [];
        const { notify, remindAfter, when } = node.humanGate;
        return [[node.id, { notify, remindAfter, when }]];
      }),
    );
    expect(gates).toEqual({
      "clarify-inputs": { notify: "off" },
      "present-for-approval": { notify: "off" },
    });
  });

  describe("the recipient's result", () => {
    const runs = new Map<string, Awaited<ReturnType<typeof run>>>();
    beforeAll(async () => {
      for (const route of routes) runs.set(route.name, await run(route));
    });

    test.each(routes)("$name", ({ name, steps, prepare }) => {
      const { result, terminal, expected } = runs.get(name)!;
      expect(result.error).toBeUndefined();
      expect(result.passed).toBe(true);
      const waits = result.visits.filter((visit) => visit.waited);
      expect(waits.map((visit) => visit.nodeId)).toEqual([...steps, prepare]);
      expect(result.finalContext[terminal]).toStrictEqual(expected);
    });

    test("covers every node and branch", () => {
      const coverage = calculateCoverage(
        workflow,
        [...runs.values()].map(({ result }) => result),
      );
      expect(coverage.nodeCoverage).toBe(100);
      expect(coverage.branchCoverage).toBe(100);
    });
  });

  test.each(direct)("rejects an incorrect outcome at $prepare", async (route) => {
    const output = submissions[route.prepare];
    const outcome = output.outcome === "accepted" ? "reviewed-limited" : "accepted";
    const { result } = await run(route, { [route.prepare]: { ...output, outcome } });
    expect(result.error).toContain(`Input validation failed for node '${route.prepare}'`);
  });

  test.each(Object.entries(paths("./moira-ws/ux-design-deadbeef")))(
    "rejects a foreign %s even when the other path belongs to this run",
    async (key, value) => {
      const { result } = await run(autonomous, {
        "capture-design-contract": intake({ [key]: value }),
      });
      expect(result.error).toContain("must equal the current execution path");
    },
  );

  const invalid: [string, string, MockInput, Record<string, MockInput>?][] = [
    ["clarification without a question", "inspect-inputs", { input_status: "clarify" }],
    ["ready with an obstacle", "inspect-inputs", { input_status: "ready", ...blocker }],
    ["lost workspace without a reason", "inspect-inputs", { input_status: "unavailable" }],
    [
      "answer without content",
      "clarify-inputs",
      { decision: "answer" },
      { "inspect-inputs": clarify },
    ],
    [
      "clean review without a digest",
      "review-design",
      { review_status: "completed", issues_count: 0 },
    ],
    ["invalid review digest", "review-design", { ...clean, review_sha256: "g".repeat(64) }],
    [
      "digest despite findings",
      "review-design",
      { ...findings, review_sha256: clean.review_sha256 },
    ],
    ["negative count", "review-design", { ...findings, issues_count: -1 }],
    ["completed review with a blocker", "review-design", { ...clean, ...blocker }],
    [
      "blocked review with count",
      "review-design",
      { ...findings, review_status: "blocked", ...blocker },
    ],
    [
      "blocked review with digest",
      "review-design",
      { review_status: "blocked", ...blocker, review_sha256: clean.review_sha256 },
    ],
    [
      "changed repair without reach",
      "repair-design",
      { repair_status: "changed", result_kind: "complete" },
      { "review-design": findings },
    ],
    ["revision without feedback", "present-for-approval", { decision: "revise" }],
    ["stale approval without a reason", "present-for-approval", { decision: "stale" }],
    ["acceptance with feedback", "present-for-approval", { ...revise, decision: "accept" }],
    [
      "blocked feedback with a result kind",
      "apply-user-feedback",
      { feedback_status: "blocked", ...blocker, result_kind: "complete" },
      { "present-for-approval": revise },
    ],
    ["acceptance without a delivery status", "prepare-accepted", acceptedOutput],
    [
      "limited handoff without a delivery status",
      "prepare-limited",
      limitedOutput,
      { "create-design-package": limited },
    ],
    [
      "missing review details",
      "prepare-accepted",
      {
        delivery_status: "verified",
        outcome: accepted.outcome,
        result_summary: accepted.result_summary,
      },
    ],
    [
      "replacement digest",
      "prepare-accepted",
      { ...accepted, review_sha256: rechecked.review_sha256 },
    ],
    [
      "claim of implementation",
      "prepare-accepted",
      { ...accepted, reviewed_spec: { ...accepted.reviewed_spec, kind: "implemented" } },
    ],
    [
      "missing scope",
      "prepare-accepted",
      { ...accepted, reviewed_spec: { ...accepted.reviewed_spec, scope: "" } },
    ],
    [
      "accepted with limitations",
      "prepare-accepted",
      { ...accepted, reviewed_spec: restricted.reviewed_spec },
    ],
    [
      "limited without limitations",
      "prepare-limited",
      { ...restricted, reviewed_spec: accepted.reviewed_spec },
      { "create-design-package": limited },
    ],
    [
      "empty limitation",
      "prepare-limited",
      { ...restricted, reviewed_spec: { ...spec, limitations: [""] } },
      { "create-design-package": limited },
    ],
    [
      "verified with a stale reason",
      "prepare-accepted",
      { ...accepted, stale_reason: stale.stale_reason },
    ],
    ["stale acceptance", "prepare-accepted", { ...acceptedOutput, ...stale }],
    [
      "stale limited handoff",
      "prepare-limited",
      { ...limitedOutput, ...stale },
      { "create-design-package": limited },
    ],
  ];

  test.each(invalid)("rejects %s", async (_name, node, answer, prior = {}) => {
    const { result } = await run(
      { ...autonomous, interactive: true },
      { ...prior, [node]: answer },
    );
    expect(result.error).toContain(`Input validation failed for node '${node}'`);
  });
});
