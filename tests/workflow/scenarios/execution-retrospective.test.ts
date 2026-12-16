import { describe, expect, test } from "@jest/globals";
import {
  AgentMessageQueue,
  GraphExecutionEngine,
  InMemoryRepository,
  MaterializeHandler,
  renderMaterializeFiles,
  type ExecutionContext,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { calculateCoverage } from "../../helpers/coverage-calculator.js";
import { runScenario, type MockInput, type TestScenario } from "../../helpers/scenario-runner.js";

const workflow = catalogGraph("execution-retrospective");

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
const reviewed = { issues_count: 0 };
const rejected = { issues_count: 1 };
const accepted = {
  ...reviewed,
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
        "repair-analysis": {
          repair_reach: "contained",
          revision_reason:
            "The check failed before replanning. Corrected its order against the same log.",
        },
      }),
      scenario("the evidence behind a reported retry can no longer be verified", "partial", {
        "review-analysis": [rejected, reviewed],
        "repair-analysis": {
          repair_reach: "spreading",
          revision_reason: "Review found that the retry record belongs to a different execution.",
        },
        "acquire-and-reconstruct-evidence": [
          { evidence_state: "sufficient" },
          { evidence_state: "partial" },
        ],
      }),
      scenario("correct wording under a verified unchanged privacy decision", "partial", {
        "review-final-report": [rejected, limited],
        "repair-final-report": {
          repair_reach: "contained",
          revision_reason: "Corrected the access label to match the unchanged source manifest.",
        },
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
          "repair-final-report": {
            repair_reach: "spreading",
            revision_reason: "Report review disputed permission to cite the sole source.",
          },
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
    const confirmed = {
      subject_execution_id,
      report_path,
      evidence_state: "sufficient",
      evidence_limits: accepted.evidence_limits,
      recovery_owner: accepted.recovery_owner,
    };
    const bounded = {
      subject_execution_id,
      report_path,
      evidence_state: "partial",
      evidence_limits: limited.evidence_limits,
      recovery_owner: limited.recovery_owner,
    };
    expect(results.map((result) => result.finalContext.end)).toEqual([
      confirmed,
      confirmed,
      bounded,
      bounded,
      {
        subject_execution_id,
        report_path,
        evidence_state: "unavailable",
        evidence_limits: unavailable.evidence_limits,
        recovery_owner: unavailable.recovery_owner,
      },
      bounded,
    ]);
    const reviewRoutes = results.map((result) =>
      result.visits
        .filter(
          (v) =>
            v.exitKey != null && (v.nodeId.startsWith("review-") || v.nodeId.startsWith("repair-")),
        )
        .map((v) => v.nodeId),
    );
    expect(reviewRoutes[1]).toEqual([
      "review-analysis",
      "repair-analysis",
      "review-analysis",
      "review-final-report",
    ]);
    expect(reviewRoutes[3]).toEqual([
      "review-analysis",
      "review-final-report",
      "repair-final-report",
      "review-final-report",
    ]);
  });

  test("a direct no-data report goes to final review against the current sources without analysis", async () => {
    const result = await run(
      scenario(
        "no authorized outcome or process evidence",
        "unavailable",
        {
          "acquire-and-reconstruct-evidence": ({ directive, executionId }) => {
            expect(directive).toContain(review_question);
            expect(directive).toContain(executionId);
            expect(directive).toContain(subject_execution_id);
            expect(directive).toContain("reconstruction.md");
            return { evidence_state: "unavailable" };
          },
          "review-final-report": ({ directive }) => {
            expect(directive).toContain(subject_execution_id);
            expect(directive).toContain("source-manifest.md");
            expect(directive).toContain("evidence.md");
            expect(directive).toContain("review-rules.md");
            expect(directive).toContain("retrospective.md");
            expect(directive).toContain("Evidence: unavailable");
            return unavailable;
          },
          "present-retrospective": ({ directive }) => {
            expect(directive).toContain(unavailable.evidence_limits);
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
    const withdrawal = "The analysis reviewer confirmed withdrawal of the only source.";
    const result = await run(
      scenario(
        "a source is withdrawn while reviewing the analysis",
        "sufficient",
        {
          "acquire-and-reconstruct-evidence": ({ directive, visitCount }) => {
            if (!visitCount) return { evidence_state: "sufficient" };
            expect(directive).toContain(withdrawal);
            return { evidence_state: "unavailable" };
          },
          "review-analysis": ({ directive }) => {
            expect(directive).toContain("source-manifest.md");
            expect(directive).toContain("evidence.md");
            expect(directive).toContain("review-rules.md");
            expect(directive).toContain("analysis.md");
            seen.push("analysis");
            return rejected;
          },
          "repair-analysis": ({ directive, variables }) => {
            expect(directive).toContain("review.md");
            expect(variables.issues_count).toBe(1);
            return { repair_reach: "spreading", revision_reason: withdrawal };
          },
          "write-no-data-report": ({ directive }) => {
            expect(directive).toContain("source-manifest.md");
            expect(directive).toContain("evidence.md");
            seen.push("no-data");
            return {};
          },
          "review-final-report": ({ variables, directive }) => {
            expect(directive).not.toContain(withdrawal);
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
    const correction =
      "Restored the missing date in the caption and verified it against the same record.";
    const amended = "The earlier reply referred to a different edition.";
    const result = await run({
      ...scenario("a correction before presentation", "sufficient", {
        "acquire-and-reconstruct-evidence": [
          { evidence_state: "sufficient" },
          { evidence_state: "partial" },
        ],
        "review-final-report": ({ directive, visitCount }) => {
          if (visitCount === 0) return accepted;
          if (visitCount === 1) return rejected;
          expect(directive).toContain(correction);
          expect(directive).not.toContain(amended);
          return limited;
        },
        "repair-final-report": ({ directive, variables }) => {
          expect(variables.issues_count).toBe(1);
          expect(variables.evidence_state).toBe("partial");
          expect(directive).toContain("review.md");
          return { repair_reach: "contained", revision_reason: correction };
        },
        "revise-evidence": {
          revision_reason: amended,
        },
        "present-retrospective": ({ directive }) => {
          expect(directive).toContain(limited.evidence_limits);
          expect(directive).toContain(limited.recovery_owner);
          expect(directive).not.toContain(accepted.evidence_limits);
          expect(directive).not.toContain(accepted.recovery_owner);
          return { report_path };
        },
      }),
      teleportAfter: { afterNode: "present-retrospective", teleportTo: "revise-evidence" },
    });
    expect(result.passed).toBe(true);
    expect(result.inputSubmissionCounts).toMatchObject({
      "review-analysis": 2,
      "review-final-report": 3,
      "repair-final-report": 1,
      "present-retrospective": 1,
    });
    expect(result.finalContext.end).toEqual({
      subject_execution_id,
      report_path,
      evidence_state: "partial",
      evidence_limits: limited.evidence_limits,
      recovery_owner: limited.recovery_owner,
    });
  });

  test.each([
    ["resolve-subject-and-workspace", { ...ready, review_question: " " }],
    ["review-analysis", { ...reviewed, review_sha256: "a".repeat(64) }],
    ["review-analysis", accepted],
    ["review-final-report", { ...accepted, review_sha256: "c".repeat(64) }],
    ["review-final-report", reviewed],
    ["review-final-report", { ...accepted, issues_count: 1 }],
    ["present-retrospective", { report_path: workspace_path + "-other/retrospective.md" }],
  ] as const)("rejects an inconsistent handoff at %s", async (target, input) => {
    const result = await run(scenario("invalid handoff", "partial", { [target]: input }));
    expect(result.error).toContain("Input validation failed for node '" + target + "'");
  });

  test("delivers this retrospective's identity and six separate guides outside the directive body", async () => {
    const materialize = workflow.nodes.find(
      (node) => node.id === "materialize-retrospective-bootstrap",
    );
    if (materialize?.type !== "materialize") throw new Error("Missing retrospective bootstrap");
    const context: ExecutionContext = {
      executionId: "execution-validation-packet",
      workflowId: workflow.id ?? "execution-retrospective",
      userId: "validation-user",
      variables: { workspace_path, subject_execution_id },
      nodeStates: {},
    };
    const registry = workflow.variableRegistry;
    const rendered = await renderMaterializeFiles(materialize, registry, context);
    const guides = {
      "scope.md": registry?.retrospective_reference.default,
      "reconstruction.md": registry?.reconstruction_guide.default,
      "diagnosis.md": registry?.diagnosis_guide.default,
      "review-rules.md": registry?.review_guide.default,
      "report.md": registry?.report_guide.default,
      "proposals.md": registry?.proposal_guide.default,
    };
    expect(Object.fromEntries(rendered.map(({ path, content }) => [path, content]))).toStrictEqual({
      "process-id.txt": context.executionId,
      ...guides,
    });
    const repository = new InMemoryRepository();
    const engine = new GraphExecutionEngine(repository);
    const queue = new AgentMessageQueue();
    const handler = new MaterializeHandler(
      { createMaterializeToken: () => "exact-candidate-token" },
      () => "https://moira.example",
    );
    await handler.execute(materialize, context, queue, repository, engine, undefined, registry);
    const message = queue.flush(context.executionId).messages[0];
    expect(message.type).toBe("directive");
    if (message.type !== "directive") throw new Error("Expected materialize directive");
    expect(message.directive).toContain(workspace_path);
    for (const { path, content } of rendered) {
      expect(message.directive).toContain(path);
      expect(content).toMatch(/\S/u);
    }
    for (const guide of Object.values(guides)) {
      expect(message.directive).not.toContain(String(guide).slice(0, 80));
    }
    expect(message.inputSchema).toEqual({
      type: ["object", "null"],
      additionalProperties: false,
      maxProperties: 0,
    });
    await expect(
      handler.execute(materialize, context, queue, repository, engine, null, registry),
    ).resolves.toMatchObject({ action: "continue", outputPath: "success" });
    const objectContext = { ...context, nodeStates: {} };
    await handler.execute(
      materialize,
      objectContext,
      queue,
      repository,
      engine,
      undefined,
      registry,
    );
    await expect(
      handler.execute(materialize, objectContext, queue, repository, engine, {}, registry),
    ).resolves.toMatchObject({ action: "continue", outputPath: "success" });
  });
});
