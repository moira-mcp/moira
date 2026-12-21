/**
 * The engine presents guidance, checks answer shapes and projects decisions.
 * Researchers and independent reviewers verify the actual sources and report.
 */
import { DatabaseError } from "@mcp-moira/shared";
import {
  GraphExecutionEngine,
  GraphValidator,
  MaterializeHandler,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { runNotificationScenario } from "../../helpers/notification-scenario.js";
import {
  runScenario,
  type MockInput,
  type MockInputContext,
  type ScenarioResult,
  type TestScenario,
} from "../../helpers/scenario-runner.js";

const workflow = () => catalogGraph("verified-research");
const workspace = (executionId: string) => `./moira-ws/verified-research-${executionId}`;

const contract = {
  output_language: "English",
  target_audience: "Platform engineers choosing a production architecture.",
  confidentiality_ceiling: "Public sources only; no personal data; licences permitting quotation.",
};

const actionable = {
  intake_outcome: "actionable",
  research_question: "Which API rate-limiting approach fits a multi-region service?",
  research_use: "Choose a production architecture with explicit trade-offs.",
  research_scope: ["HTTP APIs", "multi-region consistency", "current primary sources"],
  operating_mode: "autonomous",
  ...contract,
};
const interactive = { ...actionable, operating_mode: "interactive" };
const clarify = {
  intake_outcome: "clarify",
  clarification_request: "Which jurisdiction controls applicability?",
  operating_mode: "interactive",
};
const clarified = {
  clarification_outcome: "ready",
  research_question: actionable.research_question,
  research_use: actionable.research_use,
  research_scope: ["HTTP APIs", "multi-region consistency", "EU"],
  ...contract,
};

const sourcePlan =
  "Vendor documentation, RFCs and public engineering posts, fetched read-only without credentials.";

const exhaustedReason = "The repair budget was exhausted without independent acceptance.";
const evidenceLimit = "The register does not cover cross-region latency.";

function terminal(status: "complete" | "limited", reason?: string) {
  return ({ executionId, variables }: Pick<MockInputContext, "executionId" | "variables">) => ({
    ...(variables.storage_mode === "workspace"
      ? { artifact_path: `${workspace(executionId)}/final-report.md` }
      : {}),
    terminal_status: status,
    ...(status === "complete" ? {} : { terminal_reason: reason ?? variables.terminal_reason }),
  });
}

const summaries = {
  answer_summary: "A regional token bucket can enforce per-region quotas.",
  limitation_summary: "Regional quotas do not guarantee a precise global limit.",
};
const readyCompletion = { completion_outcome: "ready", ...summaries };
const policyPass = { policy_review_outcome: "pass", current_findings: "" };
const packagePass = { validation_outcome: "pass", current_findings: "" };
const packageRepair = { validation_outcome: "package_repair", current_findings: "" };
const reviewPass = { review_outcome: "pass", current_findings: "" };
const answerFinding = { review_outcome: "repair", repair_owner: "answer", current_findings: "" };
const contractPass = { contract_review_outcome: "pass", current_findings: "" };

const defaults = {
  intake: actionable,
  "clarify-question": clarified,
  "materialize-workspace": {},
  "set-scope-initial": { storage_mode: "workspace" },
  "fallback-to-memory": { memory_permitted: true },
  "frame-research": { framing_outcome: "ready", source_policy: sourcePlan },
  "review-source-policy": policyPass,
  "ask-review-limit": { limit_decision: "finish" },
  "research-evidence": { evidence_status: "ready" },
  "synthesize-answer": { synthesis_outcome: "ready" },
  "package-completion": readyCompletion,
  "validate-package": packagePass,
  "semantic-review": reviewPass,
  "repair-answer": {
    repair_outcome: "changed",
    changed_knowledge: "The answer now separates inference from sourced facts.",
  },
  "reassess-contract": {
    reassessment_outcome: "corrected",
    changed_knowledge: "The criterion now has a discriminating observation.",
  },
  "corrected-contract-review": contractPass,
  "interactive-acceptance": { user_decision: "accept" },
  "finalize-result": terminal("complete"),
  "finalize-limited": terminal("limited", evidenceLimit),
  "finalize-review-exhausted": terminal("limited", exhaustedReason),
};

function inputs(overrides: Record<string, MockInput> = {}): Record<string, MockInput> {
  return { ...defaults, ...overrides };
}

const notifications = {
  unsent: {
    outputPath: "default",
    data: { deliveredChannels: 0, userNotificationStatus: "no_configured_channels" },
  },
  error: { outputPath: "error", data: { reason: "delivery_failed" } },
};
type NotificationMode = keyof typeof notifications;

function configureHandlers(
  engine: GraphExecutionEngine,
  error = false,
  notification: NotificationMode = "unsent",
): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, unknown> }).nodeHandlers;
  handlers.set("user-notification", {
    getNodeType: () => "user-notification",
    execute: async (current: { id: string }) => ({
      nodeId: current.id,
      action: "continue",
      ...notifications[notification],
    }),
  });
  handlers.set(
    "materialize",
    new MaterializeHandler(
      {
        createMaterializeToken: () => {
          if (error) throw new DatabaseError("Materialize grant unavailable.");
          return "scenario-token";
        },
      },
      () => "https://moira.example",
    ),
  );
}

async function run(
  scenario: TestScenario,
  materializeError = false,
  notification: NotificationMode = "unsent",
): Promise<ScenarioResult> {
  return runScenario(workflow(), scenario, {
    engineSetup: (engine) => configureHandlers(engine, materializeError, notification),
  });
}

describe("verified-research", () => {
  test("validates the executable research graph", async () => {
    const graph = workflow();
    expect(await new GraphValidator().validateWorkflow(graph)).toMatchObject({
      valid: true,
      errors: [],
    });
    expect(graph.nodes.some((candidate) => candidate.type === "telegram-notification")).toBe(false);
  });

  test.each<[string, string, MockInput, Record<string, MockInput>]>([
    [
      "autonomous clarification",
      "intake",
      {
        intake_outcome: "clarify",
        clarification_request: "Which jurisdiction?",
        operating_mode: "autonomous",
      },
      {},
    ],
    [
      "storage declaration at a blocked intake",
      "intake",
      {
        intake_outcome: "blocked",
        operating_mode: "autonomous",
        terminal_reason: "No consent.",
        without_workspace: true,
      },
      {},
    ],
    [
      "storage refusal cannot select a workspace",
      "set-scope-initial",
      { storage_unavailable: true, storage_mode: "workspace" },
      {},
    ],
    [
      "storage refusal cannot imply retention",
      "set-scope-initial",
      { storage_unavailable: true, storage_limitation: "Work in memory." },
      {},
    ],
    [
      "false refusal does not establish a location",
      "set-scope-initial",
      { storage_unavailable: false },
      {},
    ],
    ["context delivery alone cannot select storage", "set-scope-initial", {}, {}],
    ["memory without a storage limitation", "set-scope-initial", { storage_mode: "memory" }, {}],
    [
      "blank storage limitation",
      "set-scope-initial",
      { storage_mode: "memory", storage_limitation: "   " },
      {},
    ],
    [
      "workspace with a contradictory storage limit",
      "set-scope-initial",
      { storage_mode: "workspace", storage_limitation: "No disk." },
      {},
    ],
    ["actionable intake without question", "intake", { intake_outcome: "actionable" }, {}],
    [
      "blocked intake without a reason",
      "intake",
      { intake_outcome: "blocked", operating_mode: "autonomous" },
      {},
    ],
    [
      "blocked intake with a blank reason",
      "intake",
      { intake_outcome: "blocked", operating_mode: "autonomous", terminal_reason: "   " },
      {},
    ],
    [
      "blocked intake with a draft question",
      "intake",
      {
        intake_outcome: "blocked",
        operating_mode: "interactive",
        terminal_reason: "No authority.",
        research_question: "Draft?",
      },
      {},
    ],
    ["actionable intake with a blocker", "intake", { ...actionable, terminal_reason: "No." }, {}],
    ["clarification request with a blocker", "intake", { ...clarify, terminal_reason: "No." }, {}],
    [
      "actionable intake without an access boundary",
      "intake",
      { ...actionable, confidentiality_ceiling: "   " },
      {},
    ],
    [
      "blocked clarification with a blank reason",
      "clarify-question",
      { clarification_outcome: "blocked", terminal_reason: "   " },
      { intake: clarify },
    ],
    [
      "blocked clarification with a partial contract",
      "clarify-question",
      { clarification_outcome: "blocked", terminal_reason: "No authority.", ...contract },
      { intake: clarify },
    ],
    [
      "ready clarification with a blocker",
      "clarify-question",
      { ...clarified, terminal_reason: "No authority." },
      { intake: clarify },
    ],
    [
      "policy passed with a violation",
      "review-source-policy",
      { ...policyPass, policy_violation: "Requires credentials." },
      {},
    ],
    [
      "policy repair without a violation",
      "review-source-policy",
      { policy_review_outcome: "repair", current_findings: "" },
      {},
    ],
    [
      "policy repair with a terminal blocker",
      "review-source-policy",
      {
        policy_review_outcome: "repair",
        current_findings: "",
        policy_violation: "Requires credentials.",
        terminal_reason: "No source permitted.",
      },
      {},
    ],
    [
      "policy blocked without a reason",
      "review-source-policy",
      {
        policy_review_outcome: "blocked",
        current_findings: "",
        policy_violation: "Requires credentials.",
      },
      {},
    ],
    [
      "rework without a request",
      "interactive-acceptance",
      { user_decision: "rework", rework_owner: "answer" },
      { intake: interactive },
    ],
    [
      "rework with a blank request",
      "interactive-acceptance",
      { user_decision: "rework", rework_owner: "answer", rework_request: "   " },
      { intake: interactive },
    ],
    [
      "rework without an owner",
      "interactive-acceptance",
      { user_decision: "rework", rework_request: "Clarify the latency assumption." },
      { intake: interactive },
    ],
    [
      "acceptance with a rework request",
      "interactive-acceptance",
      { user_decision: "accept", rework_request: "Clarify the latency assumption." },
      { intake: interactive },
    ],
    [
      "abort with a rework owner",
      "interactive-acceptance",
      { user_decision: "abort", rework_owner: "answer" },
      { intake: interactive },
    ],
    [
      "acceptance changing the reviewed language",
      "interactive-acceptance",
      { user_decision: "accept", output_language: "French" },
      { intake: interactive },
    ],
    [
      "cancellation changing the audience",
      "interactive-acceptance",
      { user_decision: "abort", target_audience: "Customer support" },
      { intake: interactive },
    ],
    [
      "blocked reassessment changing the audience",
      "reassess-contract",
      {
        reassessment_outcome: "blocked",
        terminal_reason: "The new audience is not authorized.",
        target_audience: "Customer support",
      },
      { "frame-research": { framing_outcome: "replan", outcome_reason: "Verify disclosure." } },
    ],
    [
      "usable evidence with blocker",
      "research-evidence",
      { evidence_status: "limited", terminal_reason: "contradictory" },
      {},
    ],
    [
      "blocked evidence with replan reason",
      "research-evidence",
      { evidence_status: "blocked", outcome_reason: "contradictory" },
      {},
    ],
    [
      "semantic repair without owner",
      "semantic-review",
      { review_outcome: "repair", current_findings: "" },
      {},
    ],
    [
      "changed answer without knowledge",
      "repair-answer",
      { repair_outcome: "changed" },
      {
        "validate-package": packageRepair,
      },
    ],
    [
      "package replan with stale summary",
      "package-completion",
      {
        completion_outcome: "replan",
        outcome_reason: "Invalid criterion.",
        answer_summary: "stale",
      },
      {},
    ],
    [
      "complete answer without a report path",
      "finalize-result",
      { terminal_status: "complete" },
      {},
    ],
    [
      "complete answer with a blank report path",
      "finalize-result",
      { terminal_status: "complete", artifact_path: "   " },
      {},
    ],
    [
      "wrong complete terminal status",
      "finalize-result",
      ({ executionId }: { executionId: string }) => ({
        artifact_path: `${workspace(executionId)}/final-report.md`,
        terminal_status: "limited",
      }),
      {},
    ],
    [
      "wrong limited terminal status",
      "finalize-limited",
      ({ executionId }: { executionId: string }) => ({
        artifact_path: `${workspace(executionId)}/final-report.md`,
        terminal_status: "complete",
      }),
      { "research-evidence": { evidence_status: "limited" } },
    ],
    [
      "contract blocked without reason",
      "corrected-contract-review",
      { contract_review_outcome: "blocked", current_findings: "" },
      { "frame-research": { framing_outcome: "replan", outcome_reason: "Invalid." } },
    ],
  ])("rejects a contradictory strict response: %s", async (name, target, invalid, setup) => {
    const result = await run({
      name,
      mockInputs: inputs({ ...setup, [target]: invalid }),
      expect: { status: "failed" },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain(`Input validation failed for node '${target}'`);
  });

  test("a second policy refusal cannot reuse the previous finding in memory", async () => {
    const firstFinding = "The vendor benchmark requires an account.";
    const result = await run(
      {
        name: "replacement source rejected without current findings",
        mockInputs: inputs({
          "frame-research": [
            { framing_outcome: "ready", source_policy: "Account-only vendor benchmark." },
            { framing_outcome: "ready", source_policy: "Public archive of the benchmark." },
          ],
          "review-source-policy": [
            {
              policy_review_outcome: "repair",
              policy_violation: firstFinding,
              current_findings: firstFinding,
            },
            {
              policy_review_outcome: "blocked",
              policy_violation: "The archive licence prohibits quotation.",
              terminal_reason: "No permitted source remains.",
            },
          ],
        }),
        expect: { status: "failed" },
      },
      true,
    );
    expect(result.inputSubmissionCounts["review-source-policy"]).toBe(2);
    expect(result.error).toContain("Input validation failed for node 'review-source-policy'");
    expect(result.visitedNodes).not.toContain("research-evidence");
  });

  test("review receives both summaries again after an overstatement is corrected", async () => {
    const draft = {
      completion_outcome: "ready",
      answer_summary: "A regional token bucket enforces a global limit.",
      limitation_summary: "All regions share the same quota.",
    };
    const presented: Array<string | undefined> = [];
    const result = await run({
      name: "repair an overstatement",
      mockInputs: inputs({
        "package-completion": [draft, readyCompletion],
        "semantic-review": ({ directive, visitCount }) => {
          presented.push(directive);
          return visitCount === 0 ? answerFinding : reviewPass;
        },
      }),
      expect: { status: "completed", reaches: ["repair-answer", "end"] },
    });
    expect(result.passed).toBe(true);
    expect(presented).toHaveLength(2);
    expect(presented[0]).toContain(draft.answer_summary);
    expect(presented[0]).toContain(draft.limitation_summary);
    expect(presented[1]).toContain(summaries.answer_summary);
    expect(presented[1]).toContain(summaries.limitation_summary);
    expect(presented[1]).toContain(defaults["repair-answer"].changed_knowledge);
    expect(result.finalContext.end).toMatchObject({ ...summaries, review_status: "accepted" });
  });

  test.each([
    { mode: "workspace", missingStorage: false },
    { mode: "memory", missingStorage: true },
  ])(
    "$mode supplies each role's guidance and keeps evidence and storage limits distinct",
    async ({ missingStorage }) => {
      const prompts = new Map<string, string>();
      let directory = "";
      const observe =
        (answer: Record<string, unknown>) =>
        ({ nodeId, directive }: MockInputContext) => {
          prompts.set(nodeId, directive ?? "");
          return answer;
        };
      const reason = missingStorage ? `${evidenceLimit} No writable workspace.` : evidenceLimit;
      const result = await run(
        {
          name: "deliver a limited answer",
          mockInputs: inputs({
            "materialize-workspace": ({ executionId, directive }) => {
              directory = workspace(executionId);
              prompts.set("materialize-workspace", directive ?? "");
              return {};
            },
            "set-scope-initial": observe(defaults["set-scope-initial"]),
            "fallback-to-memory": observe(defaults["fallback-to-memory"]),
            "frame-research": observe(defaults["frame-research"]),
            "review-source-policy": observe(policyPass),
            "research-evidence": observe({ evidence_status: "limited" }),
            "synthesize-answer": observe(defaults["synthesize-answer"]),
            "package-completion": observe(readyCompletion),
            "semantic-review": observe(reviewPass),
            "finalize-limited": (context) => {
              prompts.set(context.nodeId, context.directive ?? "");
              return terminal("limited", reason)(context);
            },
          }),
          expect: { status: "completed", reaches: ["end-limited"] },
        },
        missingStorage,
      );
      expect(result.error).toBeUndefined();
      expect(result.passed).toBe(true);
      const topics = {
        "guides/sources.md": result.finalContext.source_guide,
        "guides/evidence.md": result.finalContext.evidence_guide,
        "guides/synthesis.md": result.finalContext.synthesis_guide,
        "guides/review.md": result.finalContext.review_guide,
      };
      expect(topics["guides/sources.md"]).toContain(
        "identical plan, sources, method and boundaries",
      );
      expect(topics["guides/evidence.md"]).toContain("independence and fit for the actual use");
      expect(topics["guides/review.md"]).toContain("did not produce or repair the work");
      expect(topics["guides/review.md"]).toContain("access to the primary materials");
      const delivery = prompts.get("materialize-workspace") ?? "";
      expect(delivery.includes("process-id.txt")).toBe(!missingStorage);
      expect(delivery.includes("./moira-ws/verified-research-")).toBe(!missingStorage);
      for (const path of Object.keys(topics)) {
        expect(delivery.includes(path)).toBe(!missingStorage);
      }
      const selection = prompts.get(missingStorage ? "fallback-to-memory" : "set-scope-initial");
      expect(selection).toContain(contract.confidentiality_ceiling);
      expect(selection).toContain(
        missingStorage ? "verified authority" : "preserving all research records",
      );
      const expected = {
        "frame-research": ["guides/sources.md"],
        "review-source-policy": ["guides/sources.md"],
        "research-evidence": ["guides/sources.md", "guides/evidence.md"],
        "synthesize-answer": ["guides/synthesis.md"],
        "package-completion": ["guides/synthesis.md"],
        "semantic-review": ["guides/review.md", "guides/evidence.md", "guides/synthesis.md"],
      };
      for (const [role, guides] of Object.entries(expected)) {
        const prompt = prompts.get(role)!;
        for (const [path, text] of Object.entries(topics)) {
          expect(prompt.includes(path)).toBe(!missingStorage && guides.includes(path));
          expect(prompt.includes(String(text))).toBe(missingStorage && guides.includes(path));
        }
      }
      expect(prompts.get("review-source-policy")).toContain(sourcePlan);
      expect(prompts.get("review-source-policy")).toContain(contract.confidentiality_ceiling);
      expect(prompts.get("review-source-policy")).toContain(
        missingStorage ? "only the plan and ceiling" : "independent reviewer must also read",
      );
      expect(prompts.get("research-evidence")).toContain(sourcePlan);
      expect(prompts.get("semantic-review")).toContain("primary evidence");
      expect(prompts.get("semantic-review")).toContain("evidence_status limited");

      const report = prompts.get("finalize-limited")!;
      expect(report.includes("write final-report.md")).toBe(!missingStorage);
      expect(report.includes("./moira-ws/verified-research-")).toBe(!missingStorage);
      expect(report.includes("omit artifact_path")).toBe(missingStorage);
      expect(report.includes("No writable workspace")).toBe(missingStorage);
      expect(result.inputSubmissionCounts["finalize-limited"]).toBe(1);
      expect(result.finalContext["end-limited"]).toStrictEqual({
        terminal_status: "limited",
        terminal_reason: reason,
        review_status: "accepted",
        notification_status: "unsent",
        storage_limitation: missingStorage ? expect.stringContaining("No writable workspace") : "",
        ...(missingStorage ? {} : { artifact_path: `${directory}/final-report.md` }),
        ...summaries,
      });
    },
  );

  test("memory rework retains each request at its own acceptance visit", async () => {
    const first = "Adapt the spelling for the UK.";
    const second = "Show the quota limits in a table.";
    const synthesis: Array<string | undefined> = [];
    const result = await run(
      {
        name: "two requests for the same owner without a workspace",
        mockInputs: inputs({
          intake: interactive,
          "interactive-acceptance": [
            {
              user_decision: "rework",
              rework_owner: "answer",
              rework_request: first,
              output_language: "en-GB",
            },
            { user_decision: "rework", rework_owner: "answer", rework_request: second },
            { user_decision: "accept" },
          ],
          "synthesize-answer": ({ directive }) => {
            synthesis.push(directive);
            return defaults["synthesize-answer"];
          },
          "finalize-limited": terminal("limited", "No writable workspace."),
        }),
        expect: { status: "completed", reaches: ["fallback-to-memory", "end-limited"] },
      },
      true,
    );
    expect(result.passed).toBe(true);
    expect(
      result.visits
        .filter(({ nodeId, waited }) => nodeId === "interactive-acceptance" && !waited)
        .map(({ changes }) => changes["interactive-acceptance.rework_request"]),
    ).toEqual([first, second, undefined]);
    expect(result.inputSubmissionCounts["synthesize-answer"]).toBe(3);
    expect(synthesis[0]).toContain(contract.output_language);
    expect(synthesis[1]).toContain(first);
    expect(synthesis[1]).toContain("en-GB");
    expect(synthesis[2]).toContain(second);
    expect(synthesis[2]).not.toContain(first);
    expect(synthesis[2]).toContain("en-GB");
    expect(synthesis[2]).toContain(contract.target_audience);
  });

  test.each([
    {
      mode: "interactive",
      overrides: { intake: clarify, "research-evidence": { evidence_status: "limited" } },
      waits: ["clarify-question", "interactive-acceptance"],
      wording: "passed independent review with limits",
    },
    {
      mode: "interactive at the limit",
      overrides: { intake: interactive, "semantic-review": answerFinding },
      waits: ["ask-review-limit"],
      wording: "Independent review did not accept the answer",
    },
    {
      mode: "autonomous at the limit",
      overrides: { "semantic-review": answerFinding },
      waits: [],
      wording: "Independent review did not accept the answer",
    },
  ])(
    "$mode sends only the review disposition and marks actual waits",
    async ({ overrides, waits, wording }) => {
      const run = await runNotificationScenario(workflow(), {
        taskTitle: { atNode: "intake", title: "Check quota options" },
        mockInputs: { ...defaults, ...overrides },
      });
      expect(run.pauses.filter((pause) => pause.gateWaiting).map((pause) => pause.nodeId)).toEqual(
        waits,
      );
      expect(run.notifications).toHaveLength(1);
      const message = run.notifications[0].text;
      expect(message).toContain(wording);
      expect(message).toContain("Check quota options");
      expect(message).not.toContain(clarify.clarification_request);
      expect(message).not.toContain(actionable.research_question);
      expect(message).not.toContain(summaries.answer_summary);
      expect(message).not.toContain(summaries.limitation_summary);
      expect(message).not.toContain(sourcePlan);
      expect(run.variables["end-limited"]).toMatchObject({ notification_status: "delivered" });
    },
  );

  test("contract review sees the corrected audience instead of the original one", async () => {
    const result = await run({
      name: "framing replan then corrected",
      mockInputs: inputs({
        "frame-research": [
          { framing_outcome: "replan", outcome_reason: "Criterion is ambiguous." },
          { framing_outcome: "ready", source_policy: sourcePlan },
        ],
        "reassess-contract": {
          reassessment_outcome: "corrected",
          changed_knowledge: "The requester confirmed the actual decision makers.",
          target_audience: "Regional operations leads",
        },
        "corrected-contract-review": ({ directive }) => {
          expect(directive).toContain("Regional operations leads");
          expect(directive).not.toContain(contract.target_audience);
          return contractPass;
        },
      }),
      expect: {
        status: "completed",
        reaches: ["reassess-contract", "corrected-contract-review", "end"],
      },
    });
    expect(result.passed).toBe(true);
  });

  test("a failed workspace grant leaves an accepted in-memory report without a path", async () => {
    const result = await run(
      {
        name: "no workspace continues from memory with a limited result",
        mockInputs: inputs({ "finalize-limited": terminal("limited", "No writable workspace.") }),
        expect: {
          status: "completed",
          reaches: ["fallback-to-memory", "finalize-limited", "end-limited"],
          contextContains: { storage_mode: "memory", terminal_status: "limited" },
        },
      },
      true,
    );
    expect(result.passed).toBe(true);
    const { finalContext } = result;
    expect(finalContext["end-limited"]).toStrictEqual({
      ...summaries,
      terminal_status: "limited",
      terminal_reason: "No writable workspace.",
      review_status: "accepted",
      storage_limitation: expect.stringContaining("No writable workspace"),
      notification_status: "unsent",
    });
  });

  test("continuing resets the repair counter and finishing grants no more repairs", async () => {
    const repairRounds: unknown[] = [];
    const result = await run(
      {
        name: "continue once and then finish",
        mockInputs: inputs({
          intake: interactive,
          "semantic-review": answerFinding,
          "repair-answer": ({ variables }) => {
            repairRounds.push(variables.review_round);
            return defaults["repair-answer"];
          },
          "ask-review-limit": [{ limit_decision: "continue" }, { limit_decision: "finish" }],
        }),
        expect: {
          status: "completed",
          reaches: ["finalize-review-exhausted", "end-limited"],
          avoids: ["interactive-acceptance"],
        },
      },
      false,
      "error",
    );
    expect(result.passed).toBe(true);
    expect(
      result.visits
        .filter(
          ({ nodeId, waited }) => !waited && ["repair-answer", "ask-review-limit"].includes(nodeId),
        )
        .map(({ nodeId, changes }) =>
          nodeId === "ask-review-limit" ? changes["ask-review-limit.limit_decision"] : nodeId,
        ),
    ).toEqual([
      "repair-answer",
      "repair-answer",
      "repair-answer",
      "continue",
      "repair-answer",
      "repair-answer",
      "repair-answer",
      "finish",
    ]);
    expect(repairRounds).toEqual([1, 2, 3, 1, 2, 3]);
    expect(result.finalContext.review_round).toBe(3);
  });
});
