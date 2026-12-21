/** Behavioral contracts for moira/content-creation. */
import {
  GraphExecutionEngine,
  GraphValidator,
  MaterializeHandler,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { runNotificationScenario } from "../../helpers/notification-scenario.js";
import { resumeEarlierQuestion } from "../../helpers/resume-earlier-question.js";
import {
  runScenario,
  type MockInput,
  type ScenarioResult,
  type TestScenario,
} from "../../helpers/scenario-runner.js";

const workflow = catalogGraph("content-creation");
const sentinel = "No active revision request.";
const completion = {
  completion_outcome: "ready",
  result_status: "complete",
  content_summary: "The reviewed text deliverable supports the stated audience use.",
  limitation_summary: "Evidence and applicability limits remain explicit.",
  revision_request: sentinel,
};

const intake = {
  intake_outcome: "ready",
  operating_mode: "autonomous",
  content_goal: "Launch the authorized offer to the stated audience.",
  content_use: "Generate qualified demo requests.",
  content_scope: ["Landing page", "Email"],
};
const interactive = {
  ...intake,
  operating_mode: "interactive",
  content_scope: [
    "Email",
    "Owner permits a private acceptance signal with a neutral title and link.",
  ],
};
const authorized = {
  ...intake,
  publication_authority: "authorized",
  publication_target: "Authorized site/account",
  notification_authority: "authorized",
};
const published = { publication_status: "succeeded", public_url: "https://example.test/content" };
const preparation = {
  "initialize-contract": { contract_outcome: "ready" },
  "frame-brief": { brief_outcome: "ready", revision_request: sentinel },
  "build-evidence": { evidence_status: "ready", revision_request: sentinel },
  "create-content": { package_outcome: "ready", revision_request: sentinel },
  "complete-content": completion,
  "validate-package": { validation_outcome: "pass" },
};

function terminal(status: "complete" | "limited", disclose = false) {
  return ({ executionId }: { executionId: string }) => ({
    artifact_path: `./moira-ws/content-creation-${executionId}/final-report.md`,
    terminal_status: status,
    disclose_url: disclose,
  });
}

function inputs(overrides: Record<string, MockInput>): Record<string, MockInput> {
  return {
    intake: authorized,
    ...preparation,
    "semantic-review": { review_outcome: "pass", question_notice: false },
    "publish-content": published,
    "finalize-complete": terminal("complete"),
    ...overrides,
  };
}

function configureMaterialize(engine: GraphExecutionEngine): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, MaterializeHandler> })
    .nodeHandlers;
  handlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "token" },
      () => "https://moira.example",
    ),
  );
}

async function run(scenario: TestScenario): Promise<ScenarioResult> {
  return runScenario(workflow, scenario, { engineSetup: configureMaterialize });
}

describe("content-creation", () => {
  test("validates the executable graph and provider-neutral notification boundary", async () => {
    expect(await new GraphValidator().validateWorkflow(workflow)).toMatchObject({
      valid: true,
      errors: [],
    });
    expect(workflow.nodes.some((node) => node.type === "telegram-notification")).toBe(false);
  });

  test("a 2.2.1 acceptance pause takes rework on the same visit without a new reminder", async () => {
    const request = "Separate customer assertions from verified claims.";
    const { question, next, resumed, step, read } = await resumeEarlierQuestion(workflow, {
      fixture: "content-creation-2.2.1",
      nodeId: "interactive-acceptance",
      gateWaitingAfterUpdate: true,
      engineSetup: configureMaterialize,
      answers: [interactive, undefined, ...Object.values(preparation), { review_outcome: "pass" }],
      response: { user_decision: "rework", rework_owner: "evidence", revision_request: request },
    });
    expect(question).toContain(completion.content_summary);
    expect(question).toContain("delivery-rules.md");
    const gate = workflow.nodes.find((node) => node.id === "interactive-acceptance");
    expect(gate?.type === "agent-directive" && gate.humanGate).toEqual({
      label: expect.any(String),
      notify: "off",
    });
    expect(resumed.currentNodeId).toBe("build-evidence");
    expect(next).toContain(request);
    await step(preparation["build-evidence"]);
    await step(preparation["create-content"]);
    await step({ ...completion, content_summary: "Only verified claims remain in the email." });
    await step(preparation["validate-package"]);
    await step({ review_outcome: "pass", question_notice: true });
    const reopened = await read();
    expect(reopened).toMatchObject({
      currentNodeId: "interactive-acceptance",
      gateWaiting: true,
    });
    expect(reopened.visits?.slice(-2)).toMatchObject([
      { nodeId: "notify-interactive-acceptance" },
      { nodeId: "interactive-acceptance" },
    ]);
  });

  test.each([true, false])(
    "interactive rework asks again with current notice permission %s",
    async (notice) => {
      const revised = "The revised package distinguishes verified facts from customer assertions.";
      const result = await runNotificationScenario(workflow, {
        mockInputs: {
          intake: interactive,
          ...preparation,
          "semantic-review": [
            { review_outcome: "pass", question_notice: true },
            { review_outcome: "pass", question_notice: notice },
          ],
          "interactive-acceptance": [
            {
              user_decision: "rework",
              rework_owner: "evidence",
              revision_request: "Separate customer assertions.",
            },
            { user_decision: "accept" },
          ],
          "complete-content": [completion, { ...completion, content_summary: revised }],
          "finalize-complete": terminal("complete"),
        },
      });
      expect(result.pauses.filter((pause) => pause.nodeId === "interactive-acceptance")).toEqual([
        { nodeId: "interactive-acceptance", visit: 1, gateWaiting: true },
        { nodeId: "interactive-acceptance", visit: 2, gateWaiting: true },
      ]);
      expect(result.notifications.map((message) => message.nodeId)).toEqual(
        notice
          ? ["notify-interactive-acceptance", "notify-interactive-acceptance"]
          : ["notify-interactive-acceptance"],
      );
      const repeated = [
        "build-evidence",
        "validate-package",
        "semantic-review",
        "interactive-acceptance",
      ];
      expect(result.route.filter((id) => repeated.includes(id))).toEqual([
        ...repeated,
        ...repeated,
      ]);
      expect(result.variables.end).toMatchObject({ content_summary: revised });
    },
  );

  test("withdrawing publication leaves the separate notification intact without a URL", async () => {
    const declined = {
      publication_status: "declined",
      publication_failure_reason: "The owner withdrew publication before the upload.",
    };
    let notification: string | undefined;
    const result = await run({
      name: "withdraw publication",
      mockInputs: inputs({
        "publish-content": declined,
        "send-notification": ({ directive }) => {
          notification = directive;
          return { notification_status: "sent" };
        },
      }),
      expect: { status: "completed", reaches: ["publish-content", "send-notification", "end"] },
    });
    expect(result.passed).toBe(true);
    expect(notification).toContain("declined");
    expect(notification).not.toContain(published.public_url);
    expect(result.finalContext.end).toMatchObject({ ...declined, notification_status: "sent" });
    expect(result.finalContext.end).not.toHaveProperty("public_url");
  });

  test.each<["complete" | "limited", boolean, string]>([
    ["complete", true, "end"],
    ["limited", true, "end-limited"],
    ["complete", false, "end-withheld"],
    ["limited", false, "end-withheld"],
  ])(
    "after publication a withdrawn notification preserves the %s result with disclosure %s",
    async (status, disclose, end) => {
      const declined = {
        notification_status: "declined",
        notification_failure_reason: `The owner withdrew the message about ${published.public_url} before sending.`,
      };
      let finalization: string | undefined;
      const result = await run({
        name: "withdraw notification",
        mockInputs: inputs({
          "build-evidence": {
            evidence_status: status === "limited" ? "limited" : "ready",
            revision_request: sentinel,
          },
          "complete-content": { ...completion, result_status: status },
          "send-notification": declined,
          [`finalize-${status}`]: ({ directive, executionId }) => {
            finalization = directive;
            return terminal(status, disclose)({ executionId });
          },
        }),
        expect: { status: "completed", reaches: ["publish-content", "send-notification", end] },
      });
      expect(result.passed).toBe(true);
      expect(finalization).toContain(declined.notification_failure_reason);
      expect(result.inputSubmissionCounts["publish-content"]).toBe(1);
      expect(result.finalContext.public_url).toBe(published.public_url);
      expect(result.finalContext[end]).toEqual({
        terminal_status: status,
        artifact_path: expect.stringMatching(/\/final-report\.md$/),
        publication_status: "succeeded",
        notification_status: "declined",
        ...(disclose && {
          public_url: published.public_url,
          content_summary: completion.content_summary,
          limitation_summary: completion.limitation_summary,
          notification_failure_reason: declined.notification_failure_reason,
        }),
      });
    },
  );
});
