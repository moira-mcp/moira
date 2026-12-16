/** Contract and behavioral scenarios for moira/data-analysis. */

import {
  GraphExecutionEngine,
  GraphValidator,
  MaterializeHandler,
  UserCommunicationService,
  UserNotificationHandler,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { calculateCoverage } from "../../helpers/coverage-calculator.js";
import { runNotificationScenario } from "../../helpers/notification-scenario.js";
import { resumeEarlierQuestion } from "../../helpers/resume-earlier-question.js";
import {
  runScenario,
  type ScenarioResult,
  type TestScenario,
} from "../../helpers/scenario-runner.js";

type Delivery = "filesystem" | "inline";
type Mode = "autonomous" | "interactive";
type Outcome = "usable" | "unavailable" | "not_authorized" | "access_error";
type Source = {
  id: string;
  type: "inline" | "file" | "api";
  locator: string;
  authorization: "authorized" | "not_authorized";
  availability: "available" | "unavailable" | "unknown";
  data_classification: "public" | "internal" | "confidential" | "restricted";
  limitation: string;
};

const workflow = catalogGraph("data-analysis");
const workspace = "./moira-ws/data-analysis-checkout_20260820";
const initialDecision = "Decide whether the checkout change is ready for a controlled launch";
const revisedDecision = "Decide whether the checkout change is ready for a full launch";

function node(workflow: WorkflowGraph, id: string): any {
  const found = workflow.nodes.find((candidate) => candidate.id === id);
  expect(found).toBeDefined();
  return found;
}

function source(
  authorization: Source["authorization"] = "authorized",
  availability: Source["availability"] = "available",
): Source {
  return {
    id: "checkout-events",
    type: "inline",
    locator: "supplied checkout event aggregate",
    authorization,
    availability,
    data_classification: "internal",
    limitation: "One release-candidate sample without production identifiers.",
  };
}

function evidence(outcome: Outcome = "usable") {
  return {
    id: "checkout-events",
    actual_availability:
      outcome === "usable" ? "available" : outcome === "unavailable" ? "unavailable" : "unknown",
    access_outcome: outcome,
    sanitized_provenance:
      outcome === "usable"
        ? "Aggregate supplied by the authorized release owner."
        : "Only the owner's source declaration is available.",
    limitation:
      outcome === "usable" ? "One release-candidate sample." : `Source outcome: ${outcome}.`,
  };
}

function capture(
  delivery: Delivery = "inline",
  mode: Mode = "autonomous",
  contract = source(),
  decision = initialDecision,
) {
  return {
    operating_mode: mode,
    delivery_mode: delivery,
    ...(delivery === "filesystem" ? { workspace_path: workspace } : {}),
    question: "Which checkout regressions are supported by the supplied event evidence?",
    decision_context: decision,
    scope: "The supplied checkout aggregate; production mutation is excluded.",
    audience: "Release owner and checkout engineering team",
    constraints: "Use only supplied authorized evidence; do not inspect production systems.",
    success_criteria: "Every conclusion is traceable to a source outcome and limitation.",
    deliverables: "A reviewed report with limitations and a launch recommendation.",
    confidentiality_policy: "Keep internal aggregates local and omit raw identifiers.",
    source_contract: [contract],
  };
}

function contractRevision(decision = initialDecision, contract = source()) {
  const captured = capture("inline", "autonomous", contract, decision);
  const {
    question,
    decision_context,
    scope,
    audience,
    constraints,
    success_criteria,
    deliverables,
    confidentiality_policy,
    source_contract,
  } = captured;
  return {
    question,
    decision_context,
    scope,
    audience,
    constraints,
    success_criteria,
    deliverables,
    confidentiality_policy,
    source_contract,
  };
}

function useScenarioMaterializeGrant(engine: GraphExecutionEngine): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, MaterializeHandler> })
    .nodeHandlers;
  handlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "data-analysis-scenario-token" },
      () => "https://moira.example",
    ),
  );
}

function acquisition(outcome: Outcome = "usable") {
  return {
    source_evidence: [evidence(outcome)],
    usable_source_count: outcome === "usable" ? 1 : 0,
    acquisition_summary:
      outcome === "usable"
        ? "The authorized checkout sample covers a single release candidate. Aggregate counts omit identifiers, but lack a production baseline."
        : "The current contract provides no usable source. No aggregate was inspected. Earlier samples must not inform this launch decision.",
  };
}

function failQuestionDelivery(engine: GraphExecutionEngine): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, UserNotificationHandler> })
    .nodeHandlers;
  const communication = new UserCommunicationService([
    {
      id: "offline",
      provider: "offline",
      capabilities: { text: true, image: false, document: false, trusted: false },
      metadata: { title: "Offline", origin: "builtin", settingKeys: [] },
      isConfigured: async () => true,
      deliver: async () => {
        throw new Error("Channel unavailable");
      },
    },
  ]);
  handlers.set("user-notification", new UserNotificationHandler(communication));
}

function projectedSource(contract = source(), outcome: Outcome = "usable") {
  const acquired = evidence(outcome);
  return {
    id: contract.id,
    type: contract.type,
    locator: contract.locator,
    authorization: contract.authorization,
    initial_availability: contract.availability,
    actual_availability: acquired.actual_availability,
    access_outcome: acquired.access_outcome,
    sanitized_provenance: acquired.sanitized_provenance,
    data_classification: contract.data_classification,
    limitation: acquired.limitation,
  };
}

function analysisResult(
  delivery: Delivery = "inline",
  status: "complete" | "limited" = "complete",
  contract = source(),
  outcome: Outcome = "usable",
  decision = initialDecision,
) {
  const limit =
    outcome === "usable"
      ? "The evidence covers one release candidate and cannot establish causality."
      : "No authorized usable aggregate is available under the current source contract.";
  const common = {
    status,
    delivery_mode: delivery,
    decision_context: decision,
    sources: [projectedSource(contract, outcome)],
    executive_summary:
      status === "complete"
        ? "The supplied aggregate supports a bounded checkout readiness conclusion."
        : "The current evidence cannot support a launch recommendation.",
    evidence_summary: "Evidence and uncertainty are traced to the typed source outcome.",
    limitations: [limit],
    recommendations: [
      status === "complete"
        ? "Use this result only for the stated launch decision."
        : "Obtain authorized and adequately sampled data before making a launch decision.",
    ],
    visualization_summary: "No visualization is needed for this bounded decision.",
    reproducibility: "Verify the current contract and recorded source outcome before any analysis.",
  };
  return delivery === "filesystem"
    ? { ...common, report_path: `${workspace}/analysis-report.md`, artifact_paths: [] }
    : {
        ...common,
        inline_report: `# Checkout analysis\n\n${common.executive_summary} ${limit} ${common.recommendations[0]}`,
      };
}

function problemSummary(label = "Current") {
  return `${label} framing evaluates the supplied checkout aggregate for a launch decision, preserves source authority and confidentiality, and requires evidence-traceable findings, limitations, and recommendations before delivery.`;
}

function framing(label = "Current", question_notice = false) {
  return { problem_summary: problemSummary(label), question_notice };
}

function readiness() {
  return {
    readiness_record:
      "The aggregate has documented provenance, preparation choices, missing-data handling, sampling limits, lawful-use constraints, and reproducible readiness evidence for the stated decision.",
  };
}

function cleanInputs(delivery: Delivery = "inline", mode: Mode = "autonomous") {
  const question_notice = mode === "interactive";
  return {
    "capture-context": capture(delivery, mode),
    "frame-problem": framing("Current", question_notice),
    ...(mode === "interactive"
      ? { "approve-problem": { decision: "accepted" }, "approve-final": { decision: "accepted" } }
      : {}),
    "acquire-sources": acquisition(),
    "prepare-data": readiness(),
    ...(delivery === "filesystem"
      ? { "review-data-file": { issues_count: 0 } }
      : { "review-data-inline": { issues_count: 0 } }),
    "analyze-and-synthesize": { analysis_result: analysisResult(delivery) },
    ...(delivery === "filesystem"
      ? { "review-result-file": { issues_count: 0, question_notice } }
      : { "review-result-inline": { issues_count: 0, question_notice } }),
  };
}

function compactRoute(result: ScenarioResult): string[] {
  return result.visitedNodes.filter((id, index, all) => id !== all[index - 1]);
}

describe("data-analysis", () => {
  test("validates the graph and terminal analysis projection", async () => {
    expect(node(workflow, "end").finalOutput).toEqual(["analysis_result"]);
    for (const removed of [
      "delivery-mode-file",
      "problem-approval-gate",
      "usable-sources-gate",
      "review-data-file-gate",
      "review-data-inline-gate",
      "review-result-file-gate",
      "review-result-inline-gate",
      "final-approval-gate",
      "route-data-repair-limited",
      "route-result-repair-source",
      "route-result-repair-data",
    ]) {
      expect(workflow.nodes.find((candidate) => candidate.id === removed)).toBeUndefined();
    }
    for (const expected of [
      {
        id: "capture-context",
        cases: [
          { path: "delivery_mode", operator: "eq", right: "filesystem", output: "filesystem" },
        ],
        connections: { filesystem: "materialize-workspace", success: "frame-problem" },
      },
      {
        id: "approve-problem",
        cases: [
          { path: "approve-problem.decision", operator: "eq", right: "revise", output: "revise" },
        ],
        connections: { revise: "revise-problem", success: "resume-stage-gate" },
      },
      {
        id: "acquire-sources",
        cases: [{ path: "usable_source_count", operator: "eq", right: 0, output: "limited" }],
        connections: { limited: "produce-limited-result", success: "prepare-data" },
      },
      {
        id: "review-data-file",
        cases: [
          { path: "review-data-file.issues_count", operator: "gt", right: 0, output: "repair" },
        ],
        connections: { repair: "repair-data-file", success: "analyze-and-synthesize" },
      },
      {
        id: "review-data-inline",
        cases: [
          { path: "review-data-inline.issues_count", operator: "gt", right: 0, output: "repair" },
        ],
        connections: { repair: "repair-data-inline", success: "analyze-and-synthesize" },
      },
      {
        id: "review-result-file",
        cases: [
          { path: "review-result-file.issues_count", operator: "gt", right: 0, output: "repair" },
        ],
        connections: { repair: "repair-result-file", success: "final-approval-mode" },
      },
      {
        id: "review-result-inline",
        cases: [
          { path: "review-result-inline.issues_count", operator: "gt", right: 0, output: "repair" },
        ],
        connections: { repair: "repair-result-inline", success: "final-approval-mode" },
      },
      {
        id: "approve-final",
        cases: [
          { path: "approve-final.decision", operator: "eq", right: "revise", output: "revise" },
        ],
        connections: { revise: "revise-final-from-feedback", success: "end" },
      },
      {
        id: "route-data-repair-source",
        cases: [
          { path: "readiness_repair_reach", operator: "eq", right: "source", output: "source" },
          { path: "readiness_repair_reach", operator: "eq", right: "limited", output: "limited" },
        ],
        connections: {
          source: "acquire-sources",
          limited: "produce-limited-result",
          default: "readiness-review-mode",
        },
      },
      {
        id: "route-result-repair-contract",
        cases: [
          { path: "result_repair_reach", operator: "eq", right: "contract", output: "contract" },
          { path: "result_repair_reach", operator: "eq", right: "source", output: "source" },
          { path: "result_repair_reach", operator: "eq", right: "data", output: "data" },
        ],
        connections: {
          contract: "frame-problem",
          source: "acquire-sources",
          data: "prepare-data",
          default: "final-review-mode",
        },
      },
    ]) {
      const actual = node(workflow, expected.id);
      expect(actual.connections).toEqual(expected.connections);
      expect(actual.cases).toEqual(
        expected.cases.map(({ path, operator, right, output }) => ({
          when: { operator, left: { contextPath: path }, right },
          output,
        })),
      );
    }
    const validation = await new GraphValidator().validateUnified(workflow);
    expect(validation.issues.filter((issue) => issue.severity === "error")).toEqual([]);
  });

  test.each<[string, string, Record<string, unknown>[]]>([
    ["approve-problem", "revise-problem", []],
    [
      "approve-final",
      "revise-final-from-feedback",
      [
        { decision: "accepted" },
        acquisition(),
        readiness(),
        { issues_count: 0 },
        { analysis_result: analysisResult() },
        { issues_count: 0 },
      ],
    ],
  ])(
    "a 2.2.0 pause at %s keeps its question and takes current feedback",
    async (nodeId, correction, answers) => {
      const feedback = "Evaluate a full launch instead of a controlled one.";
      const { question, next, resumed, step, read } = await resumeEarlierQuestion(workflow, {
        fixture: "data-analysis-2.2.0",
        nodeId,
        gateWaitingAfterUpdate: true,
        answers: [
          capture("inline", "interactive"),
          { problem_summary: problemSummary() },
          ...answers,
        ],
        variables: {
          analysis_rules: workflow.variableRegistry!.analysis_rules.default,
          analysis_review: workflow.variableRegistry!.analysis_review.default,
        },
        response: { decision: "revise", feedback },
      });
      expect(question).toContain(workflow.variableRegistry!.analysis_rules.default);
      expect(node(workflow, nodeId).humanGate).toEqual({
        label: expect.any(String),
        notify: "off",
      });
      expect(resumed.currentNodeId).toBe(correction);
      expect(next).toContain(feedback);
      await step({
        ...contractRevision(revisedDecision),
        resume_stage: "acquisition",
        ...(nodeId === "approve-problem"
          ? { revision_summary: feedback }
          : { result_repair_reach: "contract", repair_summary: feedback }),
      });
      await step(framing("Full launch", true));
      const reopened = await read();
      expect(reopened).toMatchObject({
        currentNodeId: "approve-problem",
        gateWaiting: true,
        globalContext: { variables: { decision_context: revisedDecision } },
      });
      expect(reopened.visits?.slice(-2)).toMatchObject([
        { nodeId: "notify-approve-problem" },
        { nodeId: "approve-problem" },
      ]);
    },
  );

  test.each<[Delivery, boolean, boolean]>([
    ["inline", true, true],
    ["inline", false, false],
    ["filesystem", false, true],
    ["filesystem", true, false],
  ])(
    "interactive %s asks both questions with independent notices (framing %s, result %s)",
    async (delivery, framingNotice, resultNotice) => {
      const review = delivery === "inline" ? "review-result-inline" : "review-result-file";
      const result = await runNotificationScenario(workflow, {
        mockInputs: {
          ...cleanInputs(delivery, "interactive"),
          "frame-problem": framing("Current", framingNotice),
          [review]: { issues_count: 0, question_notice: resultNotice },
        },
      });
      expect(result.pauses.filter((pause) => pause.nodeId.startsWith("approve-"))).toEqual([
        { nodeId: "approve-problem", visit: 1, gateWaiting: true },
        { nodeId: "approve-final", visit: 1, gateWaiting: true },
      ]);
      expect(result.notifications.map((message) => message.nodeId)).toEqual([
        ...(framingNotice ? ["notify-approve-problem"] : []),
        ...(resultNotice ? ["notify-approve-final"] : []),
      ]);
    },
  );

  test("rejects invented availability for a not-authorized source", async () => {
    const invalid = acquisition("not_authorized");
    invalid.source_evidence[0].actual_availability = "available";
    const result = await runScenario(workflow, {
      name: "invented availability",
      mockInputs: {
        "capture-context": capture("inline", "autonomous", source("not_authorized", "unknown")),
        "frame-problem": framing(),
        "acquire-sources": invalid,
      },
      expect: { status: "completed" },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Input validation failed for node 'acquire-sources'");
  });

  test("rejects an incomplete typed source projection before final review", async () => {
    const malformed = analysisResult() as any;
    delete malformed.sources[0].access_outcome;
    const result = await runScenario(workflow, {
      name: "missing outcome",
      mockInputs: { ...cleanInputs(), "analyze-and-synthesize": { analysis_result: malformed } },
      expect: { status: "completed" },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Input validation failed for node 'analyze-and-synthesize'");
  });

  test("rejects hidden canonical mutation on non-contract repair", async () => {
    const result = await runScenario(workflow, {
      name: "contained mutation",
      mockInputs: {
        ...cleanInputs(),
        "review-result-inline": {
          issues_count: 1,
          findings: "Correct presentation.",
          question_notice: false,
        },
        "repair-result-inline": {
          result_repair_reach: "contained",
          repair_summary: "Corrected the presentation in the inline result.",
          analysis_result: analysisResult(),
          question: "A hidden replacement question that strict schema must reject",
        },
      },
      expect: { status: "completed" },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Input validation failed for node 'repair-result-inline'");
  });

  test("autonomous inline delivery retains every substantive gate", async () => {
    const result = await runScenario(workflow, {
      name: "inline clean",
      mockInputs: cleanInputs(),
      expect: {
        status: "completed",
        avoids: ["approve-problem", "approve-final", "materialize-workspace"],
      },
    });
    expect(result.passed).toBe(true);
    expect(compactRoute(result)).toEqual([
      "start",
      "capture-context",
      "frame-problem",
      "retire-readiness",
      "problem-approval-mode",
      "resume-stage-gate",
      "acquire-sources",
      "prepare-data",
      "readiness-review-mode",
      "review-data-inline",
      "analyze-and-synthesize",
      "final-review-mode",
      "review-result-inline",
      "final-approval-mode",
      "end",
    ]);
  });

  test("filesystem delivery materializes and reviews the current workspace", async () => {
    const result = await runScenario(
      workflow,
      {
        name: "filesystem clean",
        mockInputs: cleanInputs("filesystem"),
        expect: {
          status: "completed",
          reaches: ["materialize-workspace", "review-data-file", "review-result-file"],
        },
      },
      { engineSetup: useScenarioMaterializeGrant },
    );
    expect(result.passed).toBe(true);
    expect(result.finalContext.analysis_result).toMatchObject({
      delivery_mode: "filesystem",
      report_path: `${workspace}/analysis-report.md`,
    });
  });

  test("zero usable sources produce a reviewed limited result", async () => {
    const contract = source("not_authorized", "unknown");
    let instruction: string | undefined;
    const result = await runScenario(workflow, {
      name: "limited result",
      mockInputs: {
        "capture-context": capture("inline", "autonomous", contract),
        "frame-problem": framing(),
        "acquire-sources": acquisition("not_authorized"),
        "produce-limited-result": ({ directive }) => {
          instruction = directive;
          return {
            analysis_result: analysisResult("inline", "limited", contract, "not_authorized"),
          };
        },
        "review-result-inline": { issues_count: 0, question_notice: false },
      },
      expect: { status: "completed", avoids: ["prepare-data", "analyze-and-synthesize"] },
    });
    expect([result.passed, result.error]).toEqual([true, undefined]);
    expect(instruction).toContain(acquisition("not_authorized").acquisition_summary);
    expect(instruction).toContain("Exclude any previous preparation.");
    expect(instruction).not.toContain("Explain why readiness failed");
    expect(result.finalContext.end).toMatchObject({
      analysis_result: {
        status: "limited",
        sources: [projectedSource(contract, "not_authorized")],
      },
    });
  });

  test("readiness findings route to contained repair, reacquisition, or limited delivery", async () => {
    const revised = readiness().readiness_record + " Sampling limit added.";
    const cause = "Added the reproduced sampling limitation.";
    const reviews: (string | undefined)[] = [];
    let analysis: string | undefined;
    const contained = await runScenario(workflow, {
      name: "contained readiness",
      mockInputs: {
        ...cleanInputs(),
        "review-data-inline": ({ directive }) => {
          reviews.push(directive);
          return reviews.length === 1
            ? { issues_count: 1, findings: "Add sampling limit." }
            : { issues_count: 0 };
        },
        "repair-data-inline": {
          readiness_repair_reach: "contained",
          readiness_record: revised,
          repair_summary: cause,
        },
        "analyze-and-synthesize": ({ directive }) => {
          analysis = directive;
          return { analysis_result: analysisResult() };
        },
      },
      expect: { status: "completed" },
    });
    const reacquired = await runScenario(workflow, {
      name: "source readiness",
      mockInputs: {
        ...cleanInputs(),
        "acquire-sources": [acquisition(), acquisition()],
        "prepare-data": [readiness(), readiness()],
        "review-data-inline": [
          { issues_count: 1, findings: "Reacquire provenance." },
          { issues_count: 0 },
        ],
        "repair-data-inline": {
          readiness_repair_reach: "source",
          readiness_record: readiness().readiness_record + " Reacquisition required.",
          repair_summary: "Reproduced the provenance defect and selected reacquisition.",
        },
      },
      expect: { status: "completed" },
    });
    const insufficient = readiness().readiness_record + " The sample misses failed checkouts.";
    let limitation: string | undefined;
    const limited = await runScenario(workflow, {
      name: "limited readiness",
      mockInputs: {
        ...cleanInputs(),
        "review-data-inline": { issues_count: 1, findings: "Evidence is insufficient." },
        "repair-data-inline": {
          readiness_repair_reach: "limited",
          readiness_record: insufficient,
          repair_summary: "Confirmed that full analysis is unsupported.",
        },
        "produce-limited-result": ({ directive }) => {
          limitation = directive;
          return { analysis_result: analysisResult("inline", "limited") };
        },
      },
      expect: { status: "completed" },
    });
    expect([contained, reacquired, limited].filter((item) => !item.passed)).toEqual([]);
    expect(reviews[0]).not.toContain(revised);
    expect(reviews[1]).toContain(revised);
    expect(reviews[1]).toContain(cause);
    expect(analysis).toContain(revised);
    expect(analysis).not.toContain(cause);
    expect(reacquired.inputSubmissionCounts["acquire-sources"]).toBe(2);
    expect(limitation).toContain(insufficient);
    expect(limitation).toContain("Explain why readiness failed");
    expect(limitation).not.toContain("Exclude any previous preparation.");
  });

  test("independent contract finding changes canonical context before reanalysis", async () => {
    const result = await runScenario(workflow, {
      name: "contract repair",
      mockInputs: {
        ...cleanInputs(),
        "frame-problem": [framing("Initial"), framing("Reframed")],
        "acquire-sources": [acquisition(), acquisition()],
        "prepare-data": [readiness(), readiness()],
        "review-data-inline": [{ issues_count: 0 }, { issues_count: 0 }],
        "analyze-and-synthesize": [
          { analysis_result: analysisResult() },
          {
            analysis_result: analysisResult(
              "inline",
              "complete",
              source(),
              "usable",
              revisedDecision,
            ),
          },
        ],
        "review-result-inline": [
          {
            issues_count: 1,
            findings: "The canonical decision context is stale.",
            question_notice: false,
          },
          { issues_count: 0, question_notice: false },
        ],
        "repair-result-inline": {
          result_repair_reach: "contract",
          repair_summary: "Changed the reproduced stale decision context.",
          ...contractRevision(revisedDecision),
          resume_stage: "acquisition",
        },
      },
      expect: { status: "completed", reaches: ["route-result-repair-contract"] },
    });
    expect(result.passed).toBe(true);
    expect(result.finalContext.decision_context).toBe(revisedDecision);
    expect(result.inputSubmissionCounts["acquire-sources"]).toBe(2);
  });

  test("interactive problem and final rejection consume feedback", async () => {
    const result = await runScenario(workflow, {
      name: "interactive feedback",
      mockInputs: {
        "capture-context": capture("inline", "interactive"),
        "frame-problem": [
          framing("Initial", true),
          framing("Problem revised", true),
          framing("Final revised", true),
        ],
        "approve-problem": [
          { decision: "revise", feedback: "Clarify the launch boundary." },
          { decision: "accepted" },
          { decision: "accepted" },
        ],
        "revise-problem": {
          revision_summary: "Clarified the launch boundary in the canonical contract.",
          ...contractRevision(),
          resume_stage: "acquisition",
        },
        "acquire-sources": [acquisition(), acquisition()],
        "prepare-data": [readiness(), readiness()],
        "review-data-inline": [{ issues_count: 0 }, { issues_count: 0 }],
        "analyze-and-synthesize": [
          { analysis_result: analysisResult() },
          {
            analysis_result: analysisResult(
              "inline",
              "complete",
              source(),
              "usable",
              revisedDecision,
            ),
          },
        ],
        "review-result-inline": { issues_count: 0, question_notice: true },
        "approve-final": [
          { decision: "revise", feedback: "Use the full-launch decision context." },
          { decision: "accepted" },
        ],
        "revise-final-from-feedback": {
          result_repair_reach: "contract",
          repair_summary: "Applied the explicit full-launch context correction.",
          ...contractRevision(revisedDecision),
          resume_stage: "acquisition",
        },
      },
      expect: { status: "completed", reaches: ["revise-problem", "revise-final-from-feedback"] },
    });
    expect(result.passed).toBe(true);
    expect(result.inputSubmissionCounts["approve-problem"]).toBe(3);
    expect(result.inputSubmissionCounts["approve-final"]).toBe(2);
    expect(result.finalContext.end).toMatchObject({
      analysis_result: { decision_context: revisedDecision },
    });
  });

  test("guarded process revision can resume at analysis after readiness", async () => {
    const result = await runScenario(workflow, {
      name: "teleport presentation revision",
      mockInputs: {
        ...cleanInputs(),
        "revise-analysis-process": {
          revision_summary: "Changed only audience presentation after readiness review.",
          ...contractRevision(),
          audience: "Release owner, engineering team, and support lead",
          resume_stage: "analysis",
        },
      },
      teleportAfter: {
        afterNode: "analyze-and-synthesize",
        visitNumber: 1,
        teleportTo: "revise-analysis-process",
      },
      expect: { status: "completed", reaches: ["revise-analysis-process"] },
    });
    expect(result.passed).toBe(true);
    expect(result.inputSubmissionCounts["acquire-sources"]).toBe(1);
    expect(result.inputSubmissionCounts["review-data-inline"]).toBe(1);
    expect(result.finalContext.readiness_issues).toBe(0);
  });

  test("combined scenarios cover every ordinary node and branch", async () => {
    const withdrawn = source("not_authorized", "unknown");
    const limited = analysisResult("inline", "limited", withdrawn, "not_authorized");
    const reason = "The owner withdrew access to the aggregate. Retire the previous preparation.";
    const acquisitions: { directive?: string; record: unknown; issues: unknown }[] = [];
    let limitedReview: string | undefined;
    const withdrawal = await runScenario(workflow, {
      name: "final feedback withdraws access to previously reviewed evidence",
      mockInputs: {
        ...cleanInputs("inline", "interactive"),
        "frame-problem": [framing("Initial", true), framing("Access withdrawn", false)],
        "acquire-sources": ({ directive, variables, visitCount }) => {
          acquisitions.push({
            directive,
            record: variables.readiness_record,
            issues: variables.readiness_issues,
          });
          return acquisition(visitCount === 0 ? "usable" : "not_authorized");
        },
        "review-result-inline": ({ directive, visitCount }) => {
          limitedReview = directive;
          return { issues_count: 0, question_notice: visitCount === 0 };
        },
        "approve-final": [
          { decision: "revise", feedback: "Stop using my checkout aggregate." },
          { decision: "accepted" },
        ],
        "revise-final-from-feedback": {
          result_repair_reach: "contract",
          repair_summary: reason,
          ...contractRevision(initialDecision, withdrawn),
          resume_stage: "acquisition",
        },
        "produce-limited-result": { analysis_result: limited },
      },
      expect: { status: "completed", reaches: ["produce-limited-result"] },
    });
    expect([withdrawal.passed, withdrawal.error]).toEqual([true, undefined]);
    expect(acquisitions[1]).toMatchObject({ record: "", issues: -1 });
    expect(acquisitions[1].directive).toContain(reason);
    expect(acquisitions[1].directive).toContain("Access withdrawn");
    expect(withdrawal.inputSubmissionCounts["analyze-and-synthesize"]).toBe(1);
    expect(withdrawal.visitedNodes.filter((id) => id.startsWith("notify-"))).toEqual([
      "notify-approve-problem",
      "notify-approve-final",
    ]);
    expect(limitedReview).toContain(limited.executive_summary);
    expect(limitedReview).not.toContain(readiness().readiness_record);
    expect(withdrawal.finalContext.end).toEqual({ analysis_result: limited });

    const fileRepair: TestScenario = {
      name: "file final source repair",
      mockInputs: {
        ...cleanInputs("filesystem"),
        "acquire-sources": [acquisition(), acquisition()],
        "prepare-data": [readiness(), readiness()],
        "review-data-file": [{ issues_count: 0 }, { issues_count: 0 }],
        "analyze-and-synthesize": [
          { analysis_result: analysisResult("filesystem") },
          { analysis_result: analysisResult("filesystem") },
        ],
        "review-result-file": [
          { issues_count: 1, question_notice: false },
          { issues_count: 0, question_notice: false },
        ],
        "repair-result-file": {
          result_repair_reach: "source",
          repair_summary: "Changed the reproduced provenance defect.",
          analysis_result: analysisResult("filesystem"),
        },
      },
      expect: { status: "completed" },
    };
    const dataRepair: TestScenario = {
      name: "inline final data repair",
      mockInputs: {
        ...cleanInputs(),
        "prepare-data": [readiness(), readiness()],
        "review-data-inline": [{ issues_count: 0 }, { issues_count: 0 }],
        "analyze-and-synthesize": [
          { analysis_result: analysisResult() },
          { analysis_result: analysisResult() },
        ],
        "review-result-inline": [
          { issues_count: 1, findings: "Preparation evidence is stale.", question_notice: false },
          { issues_count: 0, question_notice: false },
        ],
        "repair-result-inline": {
          result_repair_reach: "data",
          repair_summary: "Changed the reproduced stale preparation evidence.",
          analysis_result: analysisResult(),
        },
      },
      expect: { status: "completed" },
    };
    const results = await Promise.all([
      runScenario(
        workflow,
        {
          name: "a delivery failure still leaves both decisions to the user",
          mockInputs: cleanInputs("inline", "interactive"),
          expect: { status: "completed", reaches: ["approve-problem", "approve-final"] },
        },
        { engineSetup: failQuestionDelivery },
      ),
      runScenario(workflow, {
        name: "coverage inline",
        mockInputs: cleanInputs(),
        expect: { status: "completed" },
      }),
      runScenario(workflow, fileRepair, { engineSetup: useScenarioMaterializeGrant }),
      runScenario(workflow, dataRepair),
      runScenario(workflow, {
        name: "coverage limited",
        mockInputs: {
          ...cleanInputs(),
          "review-data-inline": { issues_count: 1, findings: "Evidence is insufficient." },
          "repair-data-inline": {
            readiness_repair_reach: "limited",
            readiness_record: readiness().readiness_record + " Evidence remains insufficient.",
            repair_summary: "Confirmed a limited result is required.",
          },
          "produce-limited-result": { analysis_result: analysisResult("inline", "limited") },
        },
        expect: { status: "completed" },
      }),
      runScenario(workflow, {
        name: "coverage interactive revision",
        mockInputs: {
          ...cleanInputs("inline", "interactive"),
          "frame-problem": [framing("Initial", true), framing("Revised", true)],
          "approve-problem": [
            { decision: "revise", feedback: "Clarify scope." },
            { decision: "accepted" },
          ],
          "revise-problem": {
            revision_summary: "Clarified scope in the canonical contract.",
            ...contractRevision(),
            resume_stage: "acquisition",
          },
          "approve-final": { decision: "accepted" },
        },
        expect: { status: "completed" },
      }),
      runScenario(
        workflow,
        {
          name: "coverage file readiness repair",
          mockInputs: {
            ...cleanInputs("filesystem"),
            "review-data-file": [{ issues_count: 1 }, { issues_count: 0 }],
            "repair-data-file": {
              readiness_repair_reach: "contained",
              repair_summary: "Corrected the reproduced file-readiness finding.",
            },
          },
          expect: { status: "completed" },
        },
        { engineSetup: useScenarioMaterializeGrant },
      ),
      withdrawal,
      runScenario(workflow, {
        name: "coverage guarded process revision",
        mockInputs: {
          ...cleanInputs(),
          "revise-analysis-process": {
            revision_summary: "Changed only audience presentation after readiness review.",
            ...contractRevision(),
            audience: "Release owner, engineering team, and support lead",
            resume_stage: "analysis",
          },
        },
        teleportAfter: {
          afterNode: "analyze-and-synthesize",
          visitNumber: 1,
          teleportTo: "revise-analysis-process",
        },
        expect: { status: "completed" },
      }),
      runScenario(workflow, {
        name: "coverage zero usable sources",
        mockInputs: {
          "capture-context": capture("inline", "autonomous", source("not_authorized", "unknown")),
          "frame-problem": framing(),
          "acquire-sources": acquisition("not_authorized"),
          "produce-limited-result": {
            analysis_result: analysisResult(
              "inline",
              "limited",
              source("not_authorized", "unknown"),
              "not_authorized",
            ),
          },
          "review-result-inline": { issues_count: 0, question_notice: false },
        },
        expect: { status: "completed" },
      }),
      runScenario(workflow, {
        name: "coverage readiness source repair",
        mockInputs: {
          ...cleanInputs(),
          "acquire-sources": [acquisition(), acquisition()],
          "prepare-data": [readiness(), readiness()],
          "review-data-inline": [
            { issues_count: 1, findings: "Reacquire provenance." },
            { issues_count: 0 },
          ],
          "repair-data-inline": {
            readiness_repair_reach: "source",
            readiness_record: readiness().readiness_record + " Reacquisition required.",
            repair_summary: "Reproduced the provenance defect and selected reacquisition.",
          },
        },
        expect: { status: "completed" },
      }),
      runScenario(workflow, {
        name: "coverage contained result repair",
        mockInputs: {
          ...cleanInputs(),
          "analyze-and-synthesize": [
            { analysis_result: analysisResult() },
            { analysis_result: analysisResult() },
          ],
          "review-result-inline": [
            { issues_count: 1, findings: "Correct presentation.", question_notice: false },
            { issues_count: 0, question_notice: false },
          ],
          "repair-result-inline": {
            result_repair_reach: "contained",
            repair_summary: "Corrected the reproduced presentation defect.",
            analysis_result: analysisResult(),
          },
        },
        expect: { status: "completed" },
      }),
    ]);
    expect(results.filter((result) => !result.passed)).toEqual([]);
    const coverage = calculateCoverage(workflow, results, { includeGapAnalysis: true });
    expect(coverage.unvisitedNodes).toEqual([]);
    expect(coverage.uncoveredBranches).toEqual([]);
    expect(coverage.nodeCoverage).toBe(100);
    expect(coverage.branchCoverage).toBe(100);
  });
});
