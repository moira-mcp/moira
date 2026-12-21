/** Contract and route scenarios for moira/startup-idea-validation. */
import {
  GraphExecutionEngine,
  GraphValidator,
  MaterializeHandler,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { loadCases, runCase } from "../../helpers/simulation-cases.js";
import { runScenario, type MockInput, type TestScenario } from "../../helpers/scenario-runner.js";

const workflow = () => catalogGraph("startup-idea-validation");
const suite = loadCases("tests/workflow/cases/startup-idea-validation.yaml");

async function instruction(id: string, nodeId: string) {
  const example = suite.cases.find((item) => item.id === id);
  if (!example) throw new Error(`Missing startup validation case: ${id}`);
  const result = await runCase(workflow(), example, true);
  if (!result.passed) throw new Error(`${id}: ${result.error}`);
  const request = result.frames!.find((frame) => frame.nodeId === nodeId);
  return request?.directive;
}

const decision_basis =
  "Founder brief: assess clinic scheduling software using public data only. No wait signals.";
const authorized = {
  decision_basis,
  intake_outcome: "actionable",
  operating_mode: "autonomous",
  publication_authority: "authorized",
  notification_authority: "authorized",
};
const public_url = "https://example.static.moira-mcp.com/";

function inputs(overrides: Record<string, MockInput> = {}): Record<string, MockInput> {
  return {
    intake: {
      decision_basis,
      intake_outcome: "actionable",
      operating_mode: "autonomous",
      publication_authority: "declined",
      notification_authority: "declined",
    },
    "materialize-workspace": {},
    "frame-idea": { framing_outcome: "ready" },
    "research-evidence": { research_outcome: "ready" },
    "analyze-feasibility": {},
    "synthesize-package": {},
    "package-completion": {
      completion_outcome: "ready",
      recommendation_summary: "Run the named evidence-reducing experiment.",
      limitations_summary: "Material uncertainty remains explicit.",
    },
    "validate-package": { validation_outcome: "pass" },
    "semantic-review": { review_outcome: "pass" },
    "publish-artifact": {
      publication_status: "succeeded",
      public_url,
    },
    ...overrides,
  };
}

function configureMaterialize(engine: GraphExecutionEngine): void {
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

function run(scenario: TestScenario) {
  return runScenario(workflow(), scenario, { engineSetup: configureMaterialize });
}

describe("startup-idea-validation", () => {
  test("validates the executable graph and provider-neutral notification boundary", async () => {
    const graph = workflow();
    expect(await new GraphValidator().validateWorkflow(graph)).toMatchObject({
      valid: true,
      errors: [],
    });
    expect(graph.nodes.some((candidate) => candidate.type === "telegram-notification")).toBe(false);
  });

  test.each([
    [
      "clarify without reason",
      "intake",
      {
        decision_basis,
        intake_outcome: "clarify",
        operating_mode: "interactive",
        publication_authority: "declined",
        notification_authority: "declined",
      },
    ],
    ["clarification update without feedback", "clarify-idea", { decision: "update" }],
    ["semantic repair without owner", "semantic-review", { review_outcome: "repair" }],
    [
      "package replan with stale summary",
      "package-completion",
      {
        completion_outcome: "replan",
        outcome_reason: "Contract invalid.",
        recommendation_summary: "stale",
      },
    ],
    [
      "package reassess with changed knowledge",
      "repair-package",
      { repair_outcome: "reassess", changed_knowledge: "contradictory" },
    ],
    [
      "evidence blocked with changed knowledge",
      "repair-evidence",
      {
        repair_outcome: "blocked",
        blocker_reason: "Source unavailable.",
        changed_knowledge: "contradictory",
      },
    ],
    [
      "eligible reassessment with failure reason",
      "reassess-contract",
      {
        reassessment_outcome: "eligible",
        changed_knowledge: "Criterion corrected.",
        outcome_reason: "contradictory",
      },
    ],
    ["publication success without URL", "publish-artifact", { publication_status: "succeeded" }],
    [
      "declined upload with URL",
      "publish-artifact",
      {
        publication_status: "declined",
        failure_reason: "Publication permission withdrawn.",
        public_url,
      },
    ],
    ["unexplained notification failure", "send-notification", { notification_status: "failed" }],
    [
      "publication failure with URL",
      "publish-artifact",
      {
        publication_status: "failed",
        public_url: "https://wrong.example/",
        failure_reason: "Upload failed.",
      },
    ],
  ])("rejects a contradictory strict response: %s", async (_name, target, invalid) => {
    const interactive = target === "clarify-idea";
    const published = target === "publish-artifact" || target === "send-notification";
    const packageRepair = target === "repair-package";
    const evidenceRepair = target === "repair-evidence";
    const reassessment = target === "reassess-contract";
    const result = await run({
      name: String(_name),
      mockInputs: inputs({
        ...(interactive
          ? {
              intake: {
                decision_basis,
                intake_outcome: "clarify",
                outcome_reason: "Geography changes the analysis.",
                operating_mode: "interactive",
                publication_authority: "declined",
                notification_authority: "declined",
              },
            }
          : {}),
        ...(published ? { intake: authorized } : {}),
        ...(packageRepair
          ? {
              "validate-package": {
                validation_outcome: "package_repair",
                cause_summary: "Package defect.",
              },
            }
          : {}),
        ...(evidenceRepair
          ? {
              "semantic-review": { review_outcome: "repair", repair_owner: "evidence" },
            }
          : {}),
        ...(reassessment
          ? {
              "frame-idea": {
                framing_outcome: "replan",
                outcome_reason: "Contract invalid.",
              },
            }
          : {}),
        [String(target)]: invalid as MockInput,
      }),
      expect: { status: "failed" },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain(`Input validation failed for node '${String(target)}'`);
  });

  test("evidence repair names the review and the repair record", async () => {
    const directive = await instruction("semantic-evidence-repair", "repair-evidence");
    expect(directive).toContain("semantic-review.md");
    expect(directive).toContain("repair-account.md");
  });

  test("notification receives only the authorized publication details", async () => {
    const published = await instruction(
      "authorized-publication-and-notification",
      "send-notification",
    );
    expect(published).toContain(decision_basis);
    expect(published).toContain(public_url);
    const local = await instruction("withdraw-publication-at-acceptance", "send-notification");
    expect(local).not.toContain(public_url);
    expect(local).toContain("without implying access to a local path");
  });

  test("the final disclosure decision receives the partial delivery receipt", async () => {
    const directive = await instruction(
      "withdrawal-of-disclosure-after-upload-preserves-the-receipt-and-partial-delivery",
      "finalize-result",
    );
    expect(directive).toContain("Only the first channel accepted the message.");
    expect(directive).toContain("disclose_url");
  });
});
