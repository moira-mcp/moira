/** Contract and route scenarios for moira/smart-purchase-assistant. */
import {
  GraphExecutionEngine,
  GraphValidator,
  MaterializeHandler,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import {
  runScenario,
  type MockInput,
  type ScenarioResult,
  type TestScenario,
} from "../../helpers/scenario-runner.js";

const graph = () => catalogGraph("smart-purchase-assistant");
const workspace = (executionId: string) => `./moira-ws/smart-purchase-assistant-${executionId}`;

const noUpload = { publication_authorized: false, publication_status: "not_requested" };
const noNotification = { notification_authorized: false, notification_status: "not_requested" };
const local = { ...noUpload, ...noNotification };
const notify = {
  notification_authorized: true,
  notification_summary: "The shortlist is ready. Prices may change.",
};
const publish = { publication_authorized: true };
const publishOnly = { review_outcome: "pass", ...publish, ...noNotification };
const both = { review_outcome: "pass", ...publish, ...notify };
const localReview = { review_outcome: "pass", ...local };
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
    "reassess-contract": {
      reassessment_outcome: "eligible",
      changed_knowledge:
        "The corrected evidence method now distinguishes current and stale prices.",
    },
    "finalize-result": finalInput(),
    "finalize-notification-unsent": finalInput("not_sent"),
    "finalize-notification-error": finalInput("failed"),
    ...overrides,
  };
}

type NotificationMode = "default" | "partial" | "unsent" | "error";

function configureHandlers(engine: GraphExecutionEngine, notificationMode: NotificationMode): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, unknown> }).nodeHandlers;
  handlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "smart-purchase-token" },
      () => "https://moira.example",
    ),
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
  notificationMode: NotificationMode = "default",
): Promise<ScenarioResult> {
  return runScenario(graph(), scenario, {
    engineSetup: (engine) => configureHandlers(engine, notificationMode),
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

  test("the independent reviewer receives the invalid criterion and its correction", async () => {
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
    expect(reassessment.passed).toBe(true);
  });

  test("the public result can retain a link when only notification was withdrawn", async () => {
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
    expect(revoked.passed).toBe(true);
    expect(revoked.finalContext["end-success"]).toMatchObject({
      ...publication,
      notification_status: "declined",
    });
  });

  test.each([
    ["default", "finalize-result", "declined"],
    ["partial", "finalize-notified", "sent"],
    ["unsent", "finalize-notification-unsent", "not_sent"],
    ["error", "finalize-notification-error", "failed"],
  ] as const)(
    "withholding the URL excludes it from the %s notification result",
    async (mode, finalNode, status) => {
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
        mode,
      );
      expect(result.passed).toBe(true);
      const output = result.finalContext["end-withheld"];
      expect(output).toMatchObject({
        result_class: "complete",
        publication_status: "succeeded",
        notification_status: status,
      });
      expect(output).not.toHaveProperty("public_url");
    },
  );
});
