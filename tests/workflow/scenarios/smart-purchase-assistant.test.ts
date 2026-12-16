/** Contract and route scenarios for moira/smart-purchase-assistant. */
import { findCatalogEntryBySlug } from "@mcp-moira/shared";
import {
  GraphExecutionEngine,
  GraphValidator,
  MaterializeHandler,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { calculateCoverage } from "../../helpers/coverage-calculator.js";
import {
  runScenario,
  type MockInput,
  type ScenarioResult,
  type TestScenario,
} from "../../helpers/scenario-runner.js";

const entry = findCatalogEntryBySlug("smart-purchase-assistant")!;
const graph = (): WorkflowGraph => structuredClone(entry.graph) as unknown as WorkflowGraph;
const workspace = (executionId: string) => `./moira-ws/smart-purchase-assistant-${executionId}`;

const noUpload = { publication_authorized: false, publication_status: "not_requested" };
const noNotification = { notification_authorized: false, notification_status: "not_requested" };
const local = { ...noUpload, ...noNotification };
const notify = {
  notification_authorized: true,
  notification_summary: "The shortlist is ready. Prices may change.",
};
const publish = { publication_authorized: true };
const notifyOnly = { review_outcome: "pass", ...noUpload, ...notify };
const publishOnly = { review_outcome: "pass", ...publish, ...noNotification };
const both = { review_outcome: "pass", ...publish, ...notify };
const localReview = { review_outcome: "pass", ...local };
const localAcceptance = { decision: "accept", ...local };
const publication = {
  publication_status: "succeeded",
  public_url: "https://purchase.static.moira-mcp.com/",
};
const deliveryIntake = {
  intake_outcome: "actionable",
  filesystem_available: true,
  operating_mode: "autonomous",
  publication_authorized: true,
  notification_authorized: true,
  purchase_request: "Choose an evidence-backed laptop under EUR 1800 in Germany.",
};
const reassess = {
  review_outcome: "reassess",
  outcome_reason: "The price criterion accepts outdated offers.",
};

function finalInput(status?: "sent" | "not_sent" | "failed", disclose_url = false): MockInput {
  return ({ executionId, variables }) => ({
    disclose_url,
    artifact_path: `${workspace(executionId)}/final-report.md`,
    summary: `Accepted purchase result with notification status ${status ?? variables.notification_status}.`,
    ...(status && { notification_status: status }),
  });
}

function baseInputs(overrides: Record<string, MockInput> = {}): Record<string, MockInput> {
  return {
    intake: {
      intake_outcome: "actionable",
      filesystem_available: true,
      operating_mode: "autonomous",
      publication_authorized: false,
      notification_authorized: false,
      purchase_request:
        "Choose a current evidence-backed laptop for software development in Germany under EUR 1800.",
    },
    "materialize-workspace": {},
    "frame-contract": { contract_outcome: "ready" },
    "research-evidence": { research_outcome: "ready", evidence_status: "sufficient" },
    "produce-report": {
      production_outcome: "ready",
      result_class: "complete",
      recommendation_summary: "Two current laptops fit the stated development use and budget.",
      limitations_summary: "Prices and stock remain time-sensitive until checkout.",
    },
    "semantic-review": localReview,
    "repair-evidence": {
      repair_outcome: "changed",
      changed_knowledge: "Current seller terms and observed dates now support the affected claims.",
    },
    "repair-report": {
      repair_outcome: "changed",
      changed_knowledge: "The report and HTML now match the accepted evidence and authority.",
      result_class: "complete",
      recommendation_summary: "Two reviewed laptops fit the stated use and budget.",
      limitations_summary: "Live price and availability remain time-sensitive.",
    },
    "reassess-contract": {
      reassessment_outcome: "eligible",
      changed_knowledge:
        "The corrected evidence method now distinguishes current and stale prices.",
    },
    "review-corrected-contract": { contract_review_outcome: "pass" },
    "present-result": localAcceptance,
    "rework-result": { rework_owner: "report" },
    "publish-artifact": {
      ...publication,
      ...notify,
    },
    "finalize-result": finalInput(),
    "finalize-notified": finalInput("sent"),
    "finalize-notification-unsent": finalInput("not_sent"),
    "finalize-notification-error": finalInput("failed"),
    "finalize-blocked": ({ executionId }) => ({
      result_class: "blocked",
      artifact_path: `${workspace(executionId)}/final-report.md`,
      summary: "Purchase analysis is blocked by a factual evidence or repair prerequisite.",
    }),
    "finalize-aborted": ({ executionId }) => ({
      result_class: "aborted",
      artifact_path: `${workspace(executionId)}/final-report.md`,
      summary: "The interactive user explicitly aborted the purchase analysis.",
    }),
    "finalize-no-workspace": {
      result_class: "blocked",
      summary: "The required safe filesystem workspace is unavailable.",
    },
    "teleport-revise-process": { outcome_reason: "The owner changed the country of purchase." },
    ...overrides,
  };
}

type MaterializeMode = "success" | "error";
type NotificationMode = "default" | "sent" | "partial" | "unsent" | "error";

function configureHandlers(
  engine: GraphExecutionEngine,
  materializeMode: MaterializeMode,
  notificationMode: NotificationMode,
): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, any> }).nodeHandlers;
  handlers.set(
    "materialize",
    materializeMode === "success"
      ? new MaterializeHandler(
          { createMaterializeToken: () => "smart-purchase-token" },
          () => "https://moira.example",
        )
      : {
          getNodeType: () => "materialize",
          execute: async (current: { id: string }) => ({
            nodeId: current.id,
            action: "continue",
            outputPath: "error",
            data: { errorMessage: "workspace unavailable" },
          }),
        },
  );
  if (notificationMode !== "default") {
    handlers.set("user-notification", {
      getNodeType: () => "user-notification",
      execute: async (current: { id: string }) =>
        notificationMode === "error"
          ? {
              nodeId: current.id,
              action: "continue",
              outputPath: "error",
              data: { reason: "delivery_failed" },
            }
          : {
              nodeId: current.id,
              action: "continue",
              outputPath: "default",
              data: {
                userNotificationStatus: {
                  sent: "delivered",
                  partial: "partial",
                  unsent: "no_configured_channels",
                }[notificationMode],
              },
            },
    });
  }
}

async function run(
  scenario: TestScenario,
  materializeMode: MaterializeMode = "success",
  notificationMode: NotificationMode = "default",
): Promise<ScenarioResult> {
  return runScenario(graph(), scenario, {
    engineSetup: (engine) => configureHandlers(engine, materializeMode, notificationMode),
  });
}

describe("smart-purchase-assistant", () => {
  test("validates the executable graph and provider-neutral notification boundary", async () => {
    const workflow = graph();
    expect(await new GraphValidator().validateWorkflow(workflow)).toMatchObject({
      valid: true,
      errors: [],
    });
    expect(workflow.nodes.filter((candidate) => candidate.type === "write-note")).toHaveLength(0);
  });

  test("rejects contradictory outcome data instead of fabricating evidence", async () => {
    const cases: Array<[string, string, Record<string, unknown>]> = [
      [
        "blocked research with stale evidence status",
        "research-evidence",
        {
          research_outcome: "blocked",
          outcome_reason: "No authorized source is available.",
          evidence_status: "sufficient",
        },
      ],
      [
        "blocked production with accepted summaries",
        "produce-report",
        {
          production_outcome: "blocked",
          outcome_reason: "HTML cannot be produced safely.",
          result_class: "complete",
          recommendation_summary: "stale summary",
          limitations_summary: "stale limits",
        },
      ],
    ];

    for (const [name, targetNode, badInput] of cases) {
      const result = await run({
        name,
        mockInputs: baseInputs({ [targetNode]: badInput }),
        expect: { status: "failed" },
      });
      expect(result.status).toBe("failed");
      expect(result.error).toContain(`Input validation failed for node '${targetNode}'`);
    }

    const badPublication = await run({
      name: "publication not requested on the authorized effect node",
      mockInputs: baseInputs({
        "semantic-review": publishOnly,
        intake: { ...deliveryIntake, notification_authorized: false },
        "publish-artifact": {
          publication_status: "not_requested",
          failure_reason: "not attempted",
          ...noNotification,
        },
      }),
      expect: { status: "failed" },
    });
    const badReassessment = await run({
      name: "autonomous reassessment pretending user abort",
      mockInputs: baseInputs({
        "semantic-review": reassess,
        "reassess-contract": { reassessment_outcome: "aborted", outcome_reason: "agent stopped" },
      }),
      expect: { status: "failed" },
    });
    const badReportRepair = await run({
      name: "report repair without refreshed projections",
      mockInputs: baseInputs({
        "semantic-review": { review_outcome: "repair", repair_owner: "report" },
        "repair-report": { repair_outcome: "changed", changed_knowledge: "HTML changed." },
      }),
      expect: { status: "failed" },
    });
    expect(badPublication.error).toContain("Input validation failed for node 'publish-artifact'");
    expect(badReassessment.error).toContain("Input validation failed for node 'reassess-contract'");
    expect(badReportRepair.error).toContain("Input validation failed for node 'repair-report'");
  });

  test("preserves complete and limited local results while blocking real prerequisites", async () => {
    const complete = await run({
      name: "autonomous complete local result",
      mockInputs: baseInputs(),
      expect: {
        status: "completed",
        reaches: ["semantic-review", "finalize-result", "end-success"],
        avoids: ["present-result", "publish-artifact", "send-notification"],
        contextContains: { result_class: "complete", notification_status: "not_requested" },
      },
    });
    const limited = await run({
      name: "reviewed limited local result",
      mockInputs: baseInputs({
        "research-evidence": { research_outcome: "ready", evidence_status: "limited" },
        "produce-report": {
          production_outcome: "ready",
          result_class: "limited",
          recommendation_summary: "Available evidence supports only a bounded shortlist.",
          limitations_summary: "Current seller terms could not all be verified.",
        },
      }),
      expect: { status: "completed", contextContains: { result_class: "limited" } },
    });
    const noFilesystem = await run({
      name: "known filesystem prerequisite missing",
      mockInputs: baseInputs({
        intake: {
          intake_outcome: "actionable",
          filesystem_available: false,
          operating_mode: "autonomous",
          publication_authorized: false,
          notification_authorized: false,
          purchase_request: "Choose an evidence-backed laptop under EUR 1800 in Germany.",
        },
      }),
      expect: {
        status: "completed",
        reaches: ["finalize-no-workspace", "end-no-workspace"],
        avoids: ["materialize-workspace", "research-evidence"],
      },
    });
    const materializeError = await run(
      {
        name: "server-observed materialize error",
        mockInputs: baseInputs(),
        expect: {
          status: "completed",
          reaches: ["materialize-workspace", "finalize-no-workspace", "end-no-workspace"],
          avoids: ["frame-contract"],
        },
      },
      "error",
    );
    expect(
      [complete, limited, noFilesystem, materializeError].every((result) => result.passed),
    ).toBe(true);
  });

  test("routes review repair and reassessment through the earliest stale owner", async () => {
    const reportRepair = await run({
      name: "report repair and rereview",
      mockInputs: baseInputs({
        "semantic-review": [{ review_outcome: "repair", repair_owner: "report" }, localReview],
      }),
      expect: {
        status: "completed",
        reaches: ["repair-report", "semantic-review", "end-success"],
        avoids: ["reassess-contract"],
      },
    });
    const evidenceRepair = await run({
      name: "evidence repair recomputes dependents",
      mockInputs: baseInputs({
        "semantic-review": [{ review_outcome: "repair", repair_owner: "evidence" }, localReview],
        "research-evidence": [
          { research_outcome: "ready", evidence_status: "sufficient" },
          { research_outcome: "ready", evidence_status: "sufficient" },
        ],
        "produce-report": [
          baseInputs()["produce-report"] as Record<string, unknown>,
          baseInputs()["produce-report"] as Record<string, unknown>,
        ],
      }),
      expect: { status: "completed", reaches: ["repair-evidence", "research-evidence"] },
    });
    const reassessment = await run({
      name: "invalid criterion gets independently reviewed reassessment",
      mockInputs: baseInputs({
        "semantic-review": [reassess, localReview],
        "review-corrected-contract": ({ directive }) => {
          expect(directive).toContain(reassess.outcome_reason);
          expect(directive).toContain(
            "The corrected evidence method now distinguishes current and stale prices.",
          );
          return { contract_review_outcome: "pass" };
        },
        "research-evidence": [
          { research_outcome: "ready", evidence_status: "sufficient" },
          { research_outcome: "ready", evidence_status: "sufficient" },
        ],
        "produce-report": [
          baseInputs()["produce-report"] as Record<string, unknown>,
          baseInputs()["produce-report"] as Record<string, unknown>,
        ],
      }),
      expect: {
        status: "completed",
        reaches: ["reassess-contract", "review-corrected-contract", "end-success"],
      },
    });
    expect(
      [reportRepair, evidenceRepair, reassessment]
        .filter((result) => !result.passed)
        .map((result) => ({
          scenario: result.scenario,
          error: result.error,
          visited: result.visitedNodes,
        })),
    ).toEqual([]);
  });

  test("keeps publication and configured notifications optional with observed transport outcomes", async () => {
    const sent = await run(
      {
        name: "authorized publish and notification sent",
        mockInputs: baseInputs({
          intake: deliveryIntake,
          "semantic-review": both,
          "finalize-notified": finalInput("sent", true),
        }),
        expect: {
          status: "completed",
          reaches: ["publish-artifact", "send-notification", "finalize-notified", "end-success"],
          contextContains: { publication_status: "succeeded", notification_status: "sent" },
        },
      },
      "success",
      "sent",
    );
    const unsent = await run(
      {
        name: "authorized notification default false",
        mockInputs: baseInputs({
          "semantic-review": notifyOnly,
          intake: { ...deliveryIntake, publication_authorized: false },
        }),
        expect: {
          status: "completed",
          reaches: ["finalize-notification-unsent", "end-success"],
          avoids: ["publish-artifact", "finalize-notified"],
          contextContains: { notification_status: "not_sent" },
        },
      },
      "success",
      "unsent",
    );
    const error = await run(
      {
        name: "authorized notification error",
        mockInputs: baseInputs({
          "semantic-review": notifyOnly,
          intake: { ...deliveryIntake, publication_authorized: false },
        }),
        expect: { status: "completed", reaches: ["finalize-notification-error", "end-success"] },
      },
      "success",
      "error",
    );
    const uploadFailure = await run({
      name: "upload failure preserves local result",
      mockInputs: baseInputs({
        "semantic-review": publishOnly,
        intake: { ...deliveryIntake, notification_authorized: false },
        "publish-artifact": {
          publication_status: "failed",
          failure_reason: "Artifact quota is unavailable.",
          ...noNotification,
        },
      }),
      expect: {
        status: "completed",
        reaches: ["publish-artifact", "finalize-result", "end-success"],
        contextContains: { publication_status: "failed", result_class: "complete" },
      },
    });
    const revoked = await run({
      name: "a confirmed upload does not authorize a withdrawn notification",
      mockInputs: baseInputs({
        intake: deliveryIntake,
        "semantic-review": both,
        "finalize-result": finalInput(undefined, true),
        "publish-artifact": {
          ...publication,
          notification_authorized: false,
          notification_status: "declined",
        },
      }),
      expect: {
        status: "completed",
        reaches: ["publish-artifact", "finalize-result", "end-success"],
        avoids: ["send-notification"],
        contextContains: { ...publication, notification_status: "declined" },
      },
    });
    const declined = await run({
      name: "a withdrawal at the upload step preserves the local result without a link",
      mockInputs: baseInputs({
        intake: { ...deliveryIntake, operating_mode: "interactive" },
        "semantic-review": both,
        "present-result": {
          decision: "accept",
          ...publish,
          notification_authorized: false,
          notification_status: "declined",
        },
        "publish-artifact": {
          publication_status: "declined",
          failure_reason: "The buyer withdrew consent before upload.",
          notification_authorized: false,
          notification_status: "declined",
        },
      }),
      expect: {
        status: "completed",
        reaches: ["present-result", "publish-artifact", "finalize-result", "end-success"],
        avoids: ["send-notification"],
        contextContains: {
          publication_status: "declined",
          notification_status: "declined",
          public_url: "",
        },
      },
    });
    expect(
      [sent, unsent, error, uploadFailure, revoked, declined].filter((result) => !result.passed),
    ).toEqual([]);
    expect(revoked.finalContext["end-success"]).toMatchObject({
      ...publication,
      notification_status: "declined",
    });
  });

  test("covers every node and branch including interactive rework, abort and blockers", async () => {
    const scenarios: Array<[TestScenario, MaterializeMode?, NotificationMode?]> = [
      [
        {
          name: "coverage intake blocked",
          mockInputs: baseInputs({
            intake: {
              intake_outcome: "blocked",
              outcome_reason: "The product need is not identifiable.",
              filesystem_available: true,
              operating_mode: "autonomous",
              publication_authorized: false,
              notification_authorized: false,
              purchase_request: "Help with an unspecified purchase that lacks a product category.",
            },
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage filesystem false",
          mockInputs: baseInputs({
            intake: {
              intake_outcome: "actionable",
              filesystem_available: false,
              operating_mode: "autonomous",
              publication_authorized: false,
              notification_authorized: false,
              purchase_request: "Choose an evidence-backed laptop under EUR 1800 in Germany.",
            },
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage materialize error",
          mockInputs: baseInputs(),
          expect: { status: "completed" },
        },
        "error",
      ],
      [
        {
          name: "coverage frame blocked",
          mockInputs: baseInputs({
            "frame-contract": {
              contract_outcome: "blocked",
              outcome_reason: "A material product category is missing.",
            },
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage frame reassessment",
          mockInputs: baseInputs({
            "frame-contract": {
              contract_outcome: "reassess",
              outcome_reason: "The initial market boundary is not evidence-capable.",
            },
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage research blocked",
          mockInputs: baseInputs({
            "research-evidence": {
              research_outcome: "blocked",
              outcome_reason: "No responsible comparison is possible.",
            },
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage research reassessment",
          mockInputs: baseInputs({
            "research-evidence": [
              {
                research_outcome: "reassess",
                outcome_reason: "The evidence geography conflicts with the contract.",
              },
              { research_outcome: "ready", evidence_status: "sufficient" },
            ],
            "produce-report": [
              baseInputs()["produce-report"] as Record<string, unknown>,
              baseInputs()["produce-report"] as Record<string, unknown>,
            ],
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage production blocked",
          mockInputs: baseInputs({
            "produce-report": {
              production_outcome: "blocked",
              outcome_reason: "A safe self-contained report cannot be produced.",
            },
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage production reassessment",
          mockInputs: baseInputs({
            "produce-report": [
              {
                production_outcome: "reassess",
                outcome_reason: "The HTML criterion cannot distinguish a stale report.",
              },
              baseInputs()["produce-report"] as Record<string, unknown>,
            ],
            "research-evidence": [
              { research_outcome: "ready", evidence_status: "sufficient" },
              { research_outcome: "ready", evidence_status: "sufficient" },
            ],
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage semantic blocked",
          mockInputs: baseInputs({
            "semantic-review": {
              review_outcome: "blocked",
              outcome_reason: "No independent reviewer is available.",
            },
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage evidence repair changed",
          mockInputs: baseInputs({
            "semantic-review": [
              { review_outcome: "repair", repair_owner: "evidence" },
              localReview,
            ],
            "research-evidence": [
              { research_outcome: "ready", evidence_status: "sufficient" },
              { research_outcome: "ready", evidence_status: "sufficient" },
            ],
            "produce-report": [
              baseInputs()["produce-report"] as Record<string, unknown>,
              baseInputs()["produce-report"] as Record<string, unknown>,
            ],
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage evidence repair reassess",
          mockInputs: baseInputs({
            "semantic-review": [
              { review_outcome: "repair", repair_owner: "evidence" },
              localReview,
            ],
            "repair-evidence": {
              repair_outcome: "reassess",
              outcome_reason: "Seller data does not cover the contract region.",
            },
            "research-evidence": [
              { research_outcome: "ready", evidence_status: "sufficient" },
              { research_outcome: "ready", evidence_status: "sufficient" },
            ],
            "produce-report": [
              baseInputs()["produce-report"] as Record<string, unknown>,
              baseInputs()["produce-report"] as Record<string, unknown>,
            ],
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage report repair changed",
          mockInputs: baseInputs({
            "semantic-review": [{ review_outcome: "repair", repair_owner: "report" }, localReview],
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage report repair blocked",
          mockInputs: baseInputs({
            "semantic-review": { review_outcome: "repair", repair_owner: "report" },
            "repair-report": {
              repair_outcome: "blocked",
              outcome_reason: "The accepted HTML cannot be rendered in this environment.",
            },
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage evidence repair blocked",
          mockInputs: baseInputs({
            "semantic-review": { review_outcome: "repair", repair_owner: "evidence" },
            "repair-evidence": {
              repair_outcome: "blocked",
              outcome_reason: "Required source access is irreducible.",
            },
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage corrected contract reassess then block",
          mockInputs: baseInputs({
            "semantic-review": reassess,
            "reassess-contract": [
              {
                reassessment_outcome: "eligible",
                changed_knowledge: "A corrected criterion distinguishes current seller terms.",
              },
              {
                reassessment_outcome: "blocked",
                outcome_reason: "No lawful evidence source remains available.",
              },
            ],
            "review-corrected-contract": {
              contract_review_outcome: "reassess",
              outcome_reason: "The revised criterion still accepts expired stock.",
            },
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage report repair reassess",
          mockInputs: baseInputs({
            "semantic-review": [{ review_outcome: "repair", repair_owner: "report" }, localReview],
            "repair-report": {
              repair_outcome: "reassess",
              outcome_reason: "The validation method cannot detect stale prices.",
            },
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage interactive contract rework",
          mockInputs: baseInputs({
            intake: {
              intake_outcome: "actionable",
              filesystem_available: true,
              operating_mode: "interactive",
              publication_authorized: false,
              notification_authorized: false,
              purchase_request: "Choose an evidence-backed laptop under EUR 1800 in Germany.",
            },
            "present-result": [
              { decision: "rework", feedback: "Change the valid decision boundary." },
              localAcceptance,
            ],
            "rework-result": {
              rework_owner: "contract",
              outcome_reason: "The buyer changed the budget.",
            },
            "research-evidence": [
              { research_outcome: "ready", evidence_status: "sufficient" },
              { research_outcome: "ready", evidence_status: "sufficient" },
            ],
            "produce-report": [
              baseInputs()["produce-report"] as Record<string, unknown>,
              baseInputs()["produce-report"] as Record<string, unknown>,
            ],
            "semantic-review": [localReview, localReview],
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage interactive evidence rework",
          mockInputs: baseInputs({
            intake: {
              intake_outcome: "actionable",
              filesystem_available: true,
              operating_mode: "interactive",
              publication_authorized: false,
              notification_authorized: false,
              purchase_request: "Choose an evidence-backed laptop under EUR 1800 in Germany.",
            },
            "present-result": [
              { decision: "rework", feedback: "Refresh one time-sensitive seller term." },
              localAcceptance,
            ],
            "rework-result": { rework_owner: "evidence" },
            "research-evidence": [
              { research_outcome: "ready", evidence_status: "sufficient" },
              { research_outcome: "ready", evidence_status: "sufficient" },
            ],
            "produce-report": [
              baseInputs()["produce-report"] as Record<string, unknown>,
              baseInputs()["produce-report"] as Record<string, unknown>,
            ],
            "semantic-review": [localReview, localReview],
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage corrected contract blocked",
          mockInputs: baseInputs({
            "semantic-review": reassess,
            "review-corrected-contract": {
              contract_review_outcome: "blocked",
              outcome_reason: "No independent reviewer can verify the revised criterion.",
            },
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "disclosure allowed even though no channel was available",
          mockInputs: baseInputs({
            "semantic-review": both,
            intake: deliveryIntake,
            "finalize-notification-unsent": finalInput("not_sent", true),
          }),
          expect: { status: "completed", reaches: ["end-success"] },
        },
        "success",
        "unsent",
      ],
      [
        {
          name: "disclosure allowed after notification failure",
          mockInputs: baseInputs({
            "semantic-review": both,
            intake: deliveryIntake,
            "finalize-notification-error": finalInput("failed", true),
          }),
          expect: { status: "completed", reaches: ["end-success"] },
        },
        "success",
        "error",
      ],
      [
        {
          name: "coverage process teleport",
          mockInputs: baseInputs({
            "research-evidence": [
              { research_outcome: "ready", evidence_status: "sufficient" },
              { research_outcome: "ready", evidence_status: "sufficient" },
            ],
            "produce-report": [
              baseInputs()["produce-report"] as Record<string, unknown>,
              baseInputs()["produce-report"] as Record<string, unknown>,
            ],
          }),
          teleportAfter: {
            afterNode: "frame-contract",
            teleportTo: "teleport-revise-process",
          },
          expect: { status: "completed", reaches: ["teleport-revise-process"] },
        },
      ],
      [
        {
          name: "coverage interactive report rework",
          mockInputs: baseInputs({
            intake: {
              intake_outcome: "actionable",
              filesystem_available: true,
              operating_mode: "interactive",
              publication_authorized: false,
              notification_authorized: false,
              purchase_request: "Choose an evidence-backed laptop under EUR 1800 in Germany.",
            },
            "present-result": [
              { decision: "rework", feedback: "Clarify the display trade-off." },
              localAcceptance,
            ],
            "rework-result": { rework_owner: "report" },
            "produce-report": [
              baseInputs()["produce-report"] as Record<string, unknown>,
              baseInputs()["produce-report"] as Record<string, unknown>,
            ],
            "semantic-review": [localReview, localReview],
          }),
          expect: { status: "completed" },
        },
      ],
      [
        {
          name: "coverage interactive abort",
          mockInputs: baseInputs({
            intake: {
              intake_outcome: "actionable",
              filesystem_available: true,
              operating_mode: "interactive",
              publication_authorized: false,
              notification_authorized: false,
              purchase_request: "Choose an evidence-backed laptop under EUR 1800 in Germany.",
            },
            "present-result": { decision: "abort" },
          }),
          expect: { status: "completed", reaches: ["finalize-aborted", "end-aborted"] },
        },
      ],
      [
        {
          name: "coverage notification sent",
          mockInputs: baseInputs({
            "semantic-review": both,
            intake: deliveryIntake,
            "finalize-notified": finalInput("sent", true),
          }),
          expect: { status: "completed" },
        },
        "success",
        "sent",
      ],
    ];

    const results: ScenarioResult[] = [];
    for (const [mode, finalNode, status] of [
      ["default", "finalize-result", "declined"],
      ["partial", "finalize-notified", "sent"],
      ["unsent", "finalize-notification-unsent", "not_sent"],
      ["error", "finalize-notification-error", "failed"],
    ] as const) {
      const result = await run(
        {
          name: `withdrawn URL disclosure after publication with notification outcome ${status}`,
          mockInputs: baseInputs({
            intake: deliveryIntake,
            "semantic-review": both,
            "publish-artifact":
              mode === "default"
                ? {
                    ...publication,
                    notification_authorized: false,
                    notification_status: "declined",
                  }
                : { ...publication, ...notify },
            "finalize-notified": ({ directive, executionId }) => {
              expect(directive).toContain("observed status partial");
              return {
                artifact_path: `${workspace(executionId)}/final-report.md`,
                summary: "Upload succeeded. One channel accepted the message and another failed.",
                notification_status: "sent",
                disclose_url: false,
              };
            },
          }),
          expect: {
            status: "completed",
            reaches: [finalNode, "end-withheld"],
            avoids: ["end-success"],
            contextContains: publication,
          },
        },
        "success",
        mode,
      );
      results.push(result);
      const output = result.finalContext["end-withheld"];
      expect(output).toMatchObject({
        result_class: "complete",
        publication_status: "succeeded",
        notification_status: status,
      });
      expect(output).not.toHaveProperty("public_url");
    }
    for (const [scenario, materializeMode = "success", notificationMode = "default"] of scenarios) {
      results.push(await run(scenario, materializeMode, notificationMode));
    }
    expect(results.filter((result) => !result.passed)).toEqual([]);
    const coverage = calculateCoverage(graph(), results, { includeGapAnalysis: true });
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
