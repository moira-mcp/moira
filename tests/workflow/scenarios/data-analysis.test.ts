import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { resumeEarlierQuestion } from "../../helpers/resume-earlier-question.js";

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

describe("data-analysis", () => {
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
      expect(workflow.nodes.find((node) => node.id === nodeId)).toMatchObject({
        humanGate: { label: expect.any(String), notify: "off" },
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
});
