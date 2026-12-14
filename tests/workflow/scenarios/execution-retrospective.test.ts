import { describe, expect, test } from "@jest/globals";
import {
  AgentMessageQueue,
  GraphExecutionEngine,
  MaterializeHandler,
  renderMaterializeFiles,
  type ExecutionContext,
  type MaterializeNode,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { calculateCoverage } from "../../helpers/coverage-calculator.js";
import { runScenario, type MockInput, type TestScenario } from "../../helpers/scenario-runner.js";

const workflow = catalogGraph("execution-retrospective");
const reference = String(workflow.variableRegistry?.retrospective_reference?.default);

const canonicalCandidateKeys = [
  "candidate_id",
  "target",
  "claim",
  "evidence_refs",
  "scope_and_exclusions",
  "support_and_counterexamples",
  "attribution",
  "confidence",
  "proposed_delta",
  "predicted_benefit",
  "cost_latency_privacy_safety_tradeoffs",
  "validation",
  "approval_owner",
  "rollback_or_rejection_condition",
  "expiry_or_recheck_trigger",
  "disposition",
] as const;

function useMaterializeGrant(engine: GraphExecutionEngine): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, MaterializeHandler> })
    .nodeHandlers;
  handlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "retrospective-scenario-token" },
      () => "https://moira.example",
    ),
  );
}

const subject_execution_id = "fd7577a1-0780-400a-a828-5d4ec886108f";
const workspace_path = "./moira-ws/execution-retrospective-fd7577a1-20260818-2239";
const report_path = workspace_path + "/retrospective.md";
const review_question = "Which source did the agent use after replanning?";
const ready = { subject_outcome: "ready", subject_execution_id, workspace_path, review_question };
const reviewed = { issues_count: 0, review_sha256: "a".repeat(64) };
const rejected = { issues_count: 1, review_sha256: "b".repeat(64) };
const accepted = {
  issues_count: 0,
  review_sha256: "c".repeat(64),
  evidence_limits: "The revised decision is supported by the recorded read.",
  recovery_owner: "No recovery needed for this question.",
};
const limited = {
  ...accepted,
  evidence_limits: "Only the second attempt was recorded.",
  recovery_owner: "The run owner could supply the earlier decision.",
};
const unavailable = {
  ...accepted,
  evidence_limits: "Only the run identity could be verified.",
  recovery_owner: "The archive owner could provide the decision log.",
};
type Evidence = "sufficient" | "partial" | "unavailable";
function scenario(
  name: string,
  evidence: Evidence,
  overrides: Record<string, MockInput> = {},
  avoids: string[] = [],
): TestScenario {
  return {
    name,
    mockInputs: {
      "resolve-subject-and-workspace": ready,
      "materialize-retrospective-bootstrap": {},
      "acquire-and-reconstruct-evidence": { evidence_state: evidence },
      "write-no-data-report": {},
      "evaluate-and-diagnose": {},
      "review-analysis": reviewed,
      "synthesize-retrospective": {},
      "review-final-report": { sufficient: accepted, partial: limited, unavailable }[evidence],
      "present-retrospective": { report_path },
      ...overrides,
    },
    expect: {
      status: "completed",
      reaches: ["review-final-report", "present-retrospective", "end"],
      avoids,
    },
  };
}
const run = (item: TestScenario) =>
  runScenario(workflow, item, { engineSetup: useMaterializeGrant });

describe("execution-retrospective", () => {
  test("covers every branch including a change to the evidence basis", async () => {
    const clarification = "Which run should be examined?";
    const work: TestScenario[] = [
      scenario(
        "clarify the subject before a clean no-change review",
        "sufficient",
        {
          "resolve-subject-and-workspace": [
            { subject_outcome: "clarify", question: clarification },
            ready,
          ],
          "clarify-subject": ({ directive }) => {
            expect(directive).toContain(clarification);
            return { answer: subject_execution_id };
          },
        },
        ["write-no-data-report", "repair-analysis", "repair-final-report"],
      ),
      scenario("repair a diagnosis of a failed check under unchanged evidence", "sufficient", {
        "review-analysis": [rejected, reviewed],
        "repair-analysis": { repair_reach: "contained" },
      }),
      scenario("the evidence behind a reported retry can no longer be verified", "partial", {
        "review-analysis": [rejected, reviewed],
        "repair-analysis": { repair_reach: "spreading" },
        "acquire-and-reconstruct-evidence": [
          { evidence_state: "sufficient" },
          { evidence_state: "partial" },
        ],
      }),
      scenario("correct wording under a verified unchanged privacy decision", "partial", {
        "review-final-report": [rejected, limited],
        "repair-final-report": { repair_reach: "contained" },
      }),
      scenario(
        "a wording edit with uncertain disclosure scope needs reclassification",
        "unavailable",
        {
          "acquire-and-reconstruct-evidence": [
            { evidence_state: "sufficient" },
            { evidence_state: "unavailable" },
          ],
          "review-final-report": [rejected, unavailable],
          "repair-final-report": { repair_reach: "spreading" },
        },
      ),
      {
        ...scenario("a changed question invalidates a prepared synthesis", "partial", {
          "revise-evidence": { revision_reason: "The owner now asks about the first attempt too." },
          "acquire-and-reconstruct-evidence": [
            { evidence_state: "sufficient" },
            { evidence_state: "partial" },
          ],
        }),
        teleportAfter: { afterNode: "synthesize-retrospective", teleportTo: "revise-evidence" },
      },
    ];
    const results = [];
    for (const item of work) results.push(await run(item));
    expect(results.filter((result) => !result.passed)).toEqual([]);
    const coverage = calculateCoverage(workflow, results, { includeGapAnalysis: true });
    expect(coverage.unvisitedNodes).toEqual([]);
    expect(coverage.uncoveredBranches).toEqual([]);
    const acquisitions = results.map((result) =>
      result.visits
        .filter((v) => v.nodeId === "acquire-and-reconstruct-evidence" && v.exitKey != null)
        .map((v) => v.exitKey),
    );
    expect(acquisitions).toEqual([
      ["success"],
      ["success"],
      ["success", "success"],
      ["success"],
      ["success", "unavailable"],
      ["success", "success"],
    ]);
    expect(
      results.map((r) => (r.finalContext.end as Record<string, unknown>).evidence_state),
    ).toEqual(["sufficient", "sufficient", "partial", "partial", "unavailable", "partial"]);
  });

  test("a direct no-data report receives the question and returns the verified limits without analysis", async () => {
    const result = await run(
      scenario(
        "no authorized outcome or process evidence",
        "unavailable",
        {
          "review-final-report": ({ directive }) => {
            expect(directive).toContain(review_question);
            expect(directive).toContain(subject_execution_id);
            return unavailable;
          },
          "present-retrospective": ({ directive }) => {
            expect(directive).toContain(unavailable.review_sha256);
            expect(directive).toContain(unavailable.recovery_owner);
            return { report_path };
          },
        },
        ["evaluate-and-diagnose", "review-analysis", "synthesize-retrospective"],
      ),
    );
    expect(result.passed).toBe(true);
    expect(result.finalContext.end).toEqual({
      subject_execution_id,
      report_path,
      evidence_state: "unavailable",
      evidence_limits: unavailable.evidence_limits,
      recovery_owner: unavailable.recovery_owner,
    });
  });

  test("a later finding withdraws the earlier diagnosis before the report can be presented", async () => {
    const seen: string[] = [];
    const result = await run(
      scenario(
        "a source is withdrawn while reviewing the analysis",
        "sufficient",
        {
          "acquire-and-reconstruct-evidence": [
            { evidence_state: "sufficient" },
            { evidence_state: "unavailable" },
          ],
          "review-analysis": ({ directive }) => {
            expect(directive).toContain(review_question);
            seen.push("analysis");
            return rejected;
          },
          "repair-analysis": ({ directive }) => {
            expect(directive).toContain(rejected.review_sha256);
            return { repair_reach: "spreading" };
          },
          "write-no-data-report": ({ directive }) => {
            expect(directive).toContain(review_question);
            seen.push("no-data");
            return {};
          },
          "review-final-report": ({ variables }) => {
            seen.push(String(variables.evidence_state));
            return unavailable;
          },
        },
        ["synthesize-retrospective"],
      ),
    );
    expect(result.passed).toBe(true);
    expect(seen).toEqual(["analysis", "no-data", "unavailable"]);
    expect(result.finalContext.end).toEqual({
      subject_execution_id,
      report_path,
      evidence_state: "unavailable",
      evidence_limits: unavailable.evidence_limits,
      recovery_owner: unavailable.recovery_owner,
    });
  });

  test("reassessment replaces a clean review after a user correction", async () => {
    const changed = { ...limited, review_sha256: "d".repeat(64) };
    const result = await run({
      ...scenario("a correction before presentation", "sufficient", {
        "acquire-and-reconstruct-evidence": [
          { evidence_state: "sufficient" },
          { evidence_state: "partial" },
        ],
        "review-final-report": [accepted, changed],
        "revise-evidence": {
          revision_reason: "The earlier reply referred to a different edition.",
        },
        "present-retrospective": ({ directive }) => {
          expect(directive).toContain(changed.review_sha256);
          expect(directive).toContain(changed.evidence_limits);
          expect(directive).not.toContain(accepted.evidence_limits);
          return { report_path };
        },
      }),
      teleportAfter: { afterNode: "present-retrospective", teleportTo: "revise-evidence" },
    });
    expect(result.passed).toBe(true);
    expect(result.finalContext.end).toEqual({
      subject_execution_id,
      report_path,
      evidence_state: "partial",
      evidence_limits: changed.evidence_limits,
      recovery_owner: changed.recovery_owner,
    });
  });

  test.each([
    ["resolve-subject-and-workspace", { ...ready, review_question: " " }],
    ["review-analysis", { issues_count: 0 }],
    ["review-final-report", reviewed],
    ["review-final-report", { ...accepted, issues_count: 1 }],
    ["present-retrospective", { report_path: workspace_path + "-other/retrospective.md" }],
  ] as const)("rejects an inconsistent handoff at %s", async (target, input) => {
    const result = await run(scenario("invalid handoff", "partial", { [target]: input }));
    expect(result.error).toContain("Input validation failed for node '" + target + "'");
  });

  test("exact registry defaults render to authorized text files without entering the directive body", async () => {
    const materialize = workflow.nodes.find(
      (node) => node.id === "materialize-retrospective-bootstrap",
    ) as MaterializeNode;
    const context: ExecutionContext = {
      executionId: "execution-validation-packet",
      workflowId: workflow.id ?? "execution-retrospective",
      userId: "validation-user",
      variables: { workspace_path: "./moira-ws/execution-retrospective-validation" },
      nodeStates: {},
    };
    const rendered = await renderMaterializeFiles(
      materialize,
      workflow.variableRegistry ?? {},
      context,
    );
    expect(rendered.map((entry) => entry.path)).toEqual([
      "process-id.txt",
      "retrospective-reference.md",
    ]);
    expect(rendered[0].content).toBe(context.executionId);
    expect(rendered[1].content).toBe(reference);
    for (const field of canonicalCandidateKeys) expect(rendered[1].content).toContain(field);
    const queue = new AgentMessageQueue();
    const handler = new MaterializeHandler(
      { createMaterializeToken: () => "exact-candidate-token" },
      () => "https://moira.example",
    );
    await handler.execute(
      materialize,
      context,
      queue,
      {} as never,
      {} as never,
      undefined,
      workflow.variableRegistry ?? {},
    );
    const message = queue.flush(context.executionId).messages[0];
    expect(message.type).toBe("directive");
    if (message.type !== "directive") throw new Error("Expected materialize directive");
    expect(message.directive).toContain("Materialize 2 files into");
    expect(message.directive).not.toContain(reference.slice(0, 80));
    expect(message.inputSchema).toEqual({
      type: ["object", "null"],
      additionalProperties: false,
      maxProperties: 0,
    });
    await expect(
      handler.execute(
        materialize,
        context,
        new AgentMessageQueue(),
        {} as never,
        {} as never,
        null,
        workflow.variableRegistry ?? {},
      ),
    ).resolves.toMatchObject({ action: "continue", outputPath: "success" });
    const objectContext = { ...context, nodeStates: {} };
    await handler.execute(
      materialize,
      objectContext,
      new AgentMessageQueue(),
      {} as never,
      {} as never,
      undefined,
      workflow.variableRegistry ?? {},
    );
    await expect(
      handler.execute(
        materialize,
        objectContext,
        new AgentMessageQueue(),
        {} as never,
        {} as never,
        {},
        workflow.variableRegistry ?? {},
      ),
    ).resolves.toMatchObject({ action: "continue", outputPath: "success" });
  });
});
