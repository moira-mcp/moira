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
const changed = { repair_outcome: "changed", changed_knowledge: "The reproduced class changed." };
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

function terminal(status: "complete" | "limited" | "blocked" | "aborted", disclose = false) {
  return ({ executionId }: { executionId: string }) => ({
    artifact_path: `./moira-ws/content-creation-${executionId}/final-report.md`,
    terminal_status: status,
    ...((status === "complete" || status === "limited") && { disclose_url: disclose }),
  });
}

function inputs(overrides: Record<string, MockInput> = {}): Record<string, MockInput> {
  return {
    intake,
    ...preparation,
    "semantic-review": { review_outcome: "pass", question_notice: false },
    "repair-content-validation": changed,
    "repair-content-semantic": changed,
    "repair-evidence-validation": changed,
    "repair-evidence-semantic": changed,
    "repair-brief-validation": changed,
    "repair-brief-semantic": changed,
    "reassess-contract": {
      reassessment_outcome: "corrected",
      changed_knowledge: "The cumulative supplement preserves prior accepted corrections.",
      reentry_owner: "completion",
    },
    "corrected-contract-review": { contract_review_outcome: "pass", revision_request: sentinel },
    "interactive-acceptance": { user_decision: "accept" },
    "publish-content": published,
    "send-notification": { notification_status: "sent" },
    "finalize-complete": terminal("complete"),
    "finalize-limited": terminal("limited"),
    "finalize-blocked": terminal("blocked"),
    "finalize-aborted": terminal("aborted"),
    "finalize-workspace-blocked": {
      terminal_reason: "Workspace unavailable.",
      terminal_status: "blocked",
    },
    "finalize-intake-blocked": { terminal_status: "blocked" },
    "revise-process": { revision_request: "The campaign criterion cannot distinguish states." },
    ...overrides,
  };
}

function configureMaterialize(engine: GraphExecutionEngine, error = false): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, any> }).nodeHandlers;
  if (error) {
    handlers.set("materialize", {
      getNodeType: () => "materialize",
      execute: async (current: { id: string }) => ({
        nodeId: current.id,
        action: "continue",
        outputPath: "error",
        data: {},
      }),
    });
    return;
  }
  handlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "token" },
      () => "https://moira.example",
    ),
  );
}

async function run(scenario: TestScenario, materializeError = false): Promise<ScenarioResult> {
  return runScenario(workflow, scenario, {
    engineSetup: (engine) => configureMaterialize(engine, materializeError),
  });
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

  test.each<[string, string, MockInput, Record<string, MockInput>]>([
    ["brief replan without active cause", "frame-brief", { brief_outcome: "replan" }, {}],
    ["evidence success without reset", "build-evidence", { evidence_status: "ready" }, {}],
    [
      "misquoted deadline without an observation",
      "repair-content-validation",
      { repair_outcome: "evidence" },
      { "validate-package": { validation_outcome: "repair", repair_owner: "content" } },
    ],
    [
      "semantic repair without owner",
      "semantic-review",
      { review_outcome: "repair", question_notice: false },
      {},
    ],
    [
      "interactive rework without active request",
      "interactive-acceptance",
      { user_decision: "rework", rework_owner: "evidence" },
      { intake: interactive, "semantic-review": { review_outcome: "pass", question_notice: true } },
    ],
    [
      "withdrawn publication with a URL",
      "publish-content",
      { ...published, publication_status: "declined", publication_failure_reason: "Withdrawn." },
      { intake: authorized },
    ],
    [
      "withdrawn notification without a reason",
      "send-notification",
      { notification_status: "declined" },
      { intake: authorized },
    ],
  ])("rejects contradictory response: %s", async (name, target, invalid, setup) => {
    const result = await run({
      name,
      mockInputs: inputs({ ...setup, [target]: invalid }),
      expect: { status: "failed" },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain(`Input validation failed for node '${target}'`);
  });

  test("withdrawing publication leaves the separate notification intact without a URL", async () => {
    const declined = {
      publication_status: "declined",
      publication_failure_reason: "The owner withdrew publication before the upload.",
    };
    let notification: string | undefined;
    const result = await run({
      name: "withdraw publication",
      mockInputs: inputs({
        intake: authorized,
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
          intake: authorized,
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

  test("rejects the neutral sentinel as a teleport cause", async () => {
    const result = await run({
      name: "teleport sentinel",
      mockInputs: inputs({ "revise-process": { revision_request: sentinel } }),
      teleportAfter: { afterNode: "frame-brief", teleportTo: "revise-process" },
      expect: { status: "failed" },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Input validation failed for node 'revise-process'");
  });

  test.each(["validation", "semantic"] as const)(
    "a deadline error found during %s repair returns to its source without changing the assignment",
    async (source) => {
      const text = `repair-content-${source}`;
      const records = `repair-evidence-${source}`;
      const brief = `repair-brief-${source}`;
      const pass = { review_outcome: "pass", question_notice: false };
      const result = await run({
        name: "trace the wrong deadline to the brief",
        mockInputs: inputs({
          ...(source === "validation"
            ? {
                "validate-package": [
                  { validation_outcome: "repair", repair_owner: "content" },
                  { validation_outcome: "pass" },
                ],
              }
            : {
                "semantic-review": [
                  { ...pass, review_outcome: "repair", repair_owner: "content" },
                  pass,
                ],
              }),
          [text]: {
            repair_outcome: "evidence",
            changed_knowledge: "The register cites an expired policy.",
          },
          [records]: {
            repair_outcome: "brief",
            changed_knowledge: "The brief selected last year's terms.",
          },
          [brief]: {
            repair_outcome: "changed",
            changed_knowledge: "The brief now uses the current terms.",
          },
        }),
        expect: {
          status: "completed",
          reaches: [text, records, brief, "end"],
          avoids: ["reassess-contract", "publish-content", "send-notification"],
        },
      });
      expect(result.passed).toBe(true);
      expect(result.inputSubmissionCounts).toMatchObject({
        "build-evidence": 2,
        "create-content": 2,
        "complete-content": 2,
        "validate-package": 2,
        "semantic-review": source === "validation" ? 1 : 2,
      });
    },
  );

  test("executes principal outcomes and repair cones", async () => {
    const cases: Array<{ scenario: TestScenario; materializeError?: boolean }> = [
      {
        scenario: {
          name: "complete",
          mockInputs: inputs(),
          expect: { status: "completed", reaches: ["end"] },
        },
      },
      {
        scenario: {
          name: "limited",
          mockInputs: inputs({
            "build-evidence": { evidence_status: "limited", revision_request: sentinel },
            "complete-content": { ...completion, result_status: "limited" },
          }),
          expect: { status: "completed", reaches: ["end-limited"] },
        },
      },
      {
        scenario: {
          name: "pre-workspace blocked",
          mockInputs: inputs({
            intake: {
              intake_outcome: "blocked",
              operating_mode: "autonomous",
              terminal_reason: "Authority missing.",
            },
          }),
          expect: {
            status: "completed",
            reaches: ["end-intake-blocked"],
            avoids: ["materialize-workspace", "finalize-blocked"],
          },
        },
      },
      {
        materializeError: true,
        scenario: {
          name: "workspace blocked",
          mockInputs: inputs(),
          expect: { status: "completed", reaches: ["end-workspace-blocked"] },
        },
      },
      {
        scenario: {
          name: "process revision",
          mockInputs: inputs({
            "reassess-contract": {
              reassessment_outcome: "corrected",
              changed_knowledge: "The cumulative method changed.",
              reentry_owner: "brief",
            },
          }),
          teleportAfter: { afterNode: "frame-brief", teleportTo: "revise-process" },
          expect: {
            status: "completed",
            reaches: ["revise-process", "corrected-contract-review", "end"],
          },
        },
      },
    ];

    cases.push(
      {
        scenario: {
          name: "authorized effects",
          mockInputs: inputs({
            intake: authorized,
            "finalize-complete": terminal("complete", true),
          }),
          expect: { status: "completed", reaches: ["publish-content", "send-notification", "end"] },
        },
      },
      {
        scenario: {
          name: "declined effects",
          mockInputs: inputs({
            intake: {
              ...intake,
              publication_authority: "declined",
              notification_authority: "declined",
            },
          }),
          expect: {
            status: "completed",
            reaches: ["set-publication-declined", "set-notification-declined", "end"],
          },
        },
      },
    );

    for (const owner of ["content", "evidence", "brief"] as const) {
      for (const source of ["validation", "semantic"] as const) {
        const repair = `repair-${owner}-${source}`;
        cases.push({
          scenario: {
            name: `${repair} changed`,
            mockInputs: inputs(
              source === "validation"
                ? {
                    "validate-package": [
                      { validation_outcome: "repair", repair_owner: owner },
                      { validation_outcome: "pass" },
                    ],
                  }
                : {
                    "validate-package": [
                      { validation_outcome: "pass" },
                      { validation_outcome: "pass" },
                    ],
                    "semantic-review": [
                      { review_outcome: "repair", repair_owner: owner, question_notice: false },
                      { review_outcome: "pass", question_notice: false },
                    ],
                  },
            ),
            expect: { status: "completed", reaches: [repair, "complete-content", "end"] },
          },
        });
      }
    }

    for (const current of cases) {
      const result = await run(current.scenario, current.materializeError);
      if (!result.passed) throw new Error(`${current.scenario.name}: ${JSON.stringify(result)}`);
    }
  });
});
