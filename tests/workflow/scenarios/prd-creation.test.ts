/**
 * Contract and behavioral scenarios for moira/prd-creation.
 *
 * The engine validates candidates and routes review decisions. The reviewer checks the
 * actual files and authority for withdrawals. An accepted PRD can still hold all work.
 */

import { GraphValidator } from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { calculateCoverage } from "../../helpers/coverage-calculator.js";
import {
  runScenario,
  type ScenarioResult,
  type TestScenario,
} from "../../helpers/scenario-runner.js";

const workflow = catalogGraph("prd-creation");
const workspace = "./moira-ws/prd-creation-checkout_20260820";

function validContract() {
  return {
    title: "Idempotent checkout retries",
    executive_summary: "Prevent duplicate orders and charges when checkout is retried.",
    evidence_sources: [
      {
        id: "EV-1",
        kind: "code",
        source: "checkout retry handler and incident record",
        finding: "A timeout can trigger a second charge for the same checkout request.",
      },
    ],
    evidence_gaps: [],
    problem: {
      statement: "Checkout retries can create duplicate charges and orders.",
      target_users: [
        {
          id: "USER-1",
          name: "Online shopper",
          role: "Customer",
          context: "Retries checkout after an ambiguous timeout.",
        },
      ],
      urgency: "The failure can cause immediate financial and support impact.",
      cost_of_inaction: "Customers can be charged twice and require manual refunds.",
      evidence_ids: ["EV-1"],
    },
    solution: {
      description: "Use one idempotency key for charge and order creation.",
      rationale: "A durable key makes retries converge on the original result.",
      alternatives: [],
      in_scope: ["Checkout charge and order idempotency"],
      out_of_scope: ["Payment-provider settlement changes"],
      constraints: [],
      dependencies: [],
      previous_attempts: [],
      evidence_ids: ["EV-1"],
    },
    requirements: [
      {
        id: "REQ-1",
        statement: "A repeated checkout key must return the original order without a new charge.",
        priority: "must",
        priority_rationale: "Duplicate charging is release-blocking.",
        evidence_ids: ["EV-1"],
        acceptance_criteria: [
          {
            id: "AC-1",
            statement: "A timeout followed by a retry leaves exactly one charge and one order.",
          },
        ],
      },
    ],
    user_stories: [
      {
        id: "STORY-1",
        actor: "Online shopper",
        goal: "retry checkout safely after a timeout",
        outcome: "receive one order and one charge",
        requirement_ids: ["REQ-1"],
        acceptance_criterion_ids: ["AC-1"],
      },
    ],
    edge_cases: [
      {
        id: "EDGE-1",
        scenario: "The first charge succeeds but its response times out.",
        expected_behavior: "The retry returns the existing order and charge.",
        recovery: "Reconcile the stored idempotency record before returning the result.",
        requirement_ids: ["REQ-1"],
      },
    ],
    metrics: {
      primary: {
        id: "METRIC-1",
        name: "Duplicate charge rate",
        baseline: "Current incident baseline is measured before release.",
        target: "Zero duplicate charges in retry integration scenarios.",
        measurement_method: "Count duplicate charges by idempotency key in tests and monitoring.",
        timeframe: "During release validation and the first 30 production days.",
        evidence_ids: ["EV-1"],
        requirement_ids: ["REQ-1"],
      },
      secondary: [],
    },
    assumptions: [],
    risks: [
      {
        id: "RISK-1",
        description: "A partial write can leave the idempotency record incomplete.",
        likelihood: "medium",
        impact: "high",
        mitigation: "Persist charge, order, and key atomically or reconcile before retry.",
        requirement_ids: ["REQ-1"],
      },
    ],
    applicability_decisions: [],
    open_questions: [],
    limitations: [],
    readiness: "ready",
    readiness_rationale: "The provider supports reusing a checkout key for all retries.",
  };
}

const withdrawal = {
  id: "REQ-3",
  authority_ref: "Checkout brief, owner decision D3",
  impact: "Drop the separate retry receipt and its email delivery criterion.",
};
const ready = {
  author_outcome: "draft",
  workspace_path: workspace,
  prd_contract: validContract(),
  handoff: {
    requirements_sha256: "a".repeat(64),
    contract_sha256: "b".repeat(64),
    eligible_ids: ["REQ-1"],
    held_ids: [],
    open_questions: [],
    withdrawals: [withdrawal],
    return_owner: "Checkout lead",
  },
};

const questions = ["How long does the provider retain a checkout key?"];
const held = {
  ...ready,
  prd_contract: {
    ...validContract(),
    readiness: "not-ready",
    readiness_rationale: "No retry window can be justified without a retention guarantee.",
    open_questions: questions,
    limitations: ["All retries depend on provider retention."],
  },
  handoff: {
    ...ready.handoff,
    requirements_sha256: "c".repeat(64),
    contract_sha256: "d".repeat(64),
    eligible_ids: [],
    held_ids: ["REQ-1"],
    open_questions: questions,
  },
};

const limited = {
  ...held,
  prd_contract: {
    ...held.prd_contract,
    requirements: [
      ...held.prd_contract.requirements,
      {
        id: "REQ-2",
        statement: "Count duplicate charges in historical orders.",
        priority: "should",
        priority_rationale: "Estimate the impact using existing checkout records.",
        evidence_ids: ["EV-1"],
        acceptance_criteria: [
          { id: "AC-2", statement: "Two charges for one key count as one duplicate." },
        ],
      },
    ],
    readiness: "ready-with-limitations",
    readiness_rationale: "Historical analysis requires no provider calls or retry policy.",
  },
  handoff: {
    ...held.handoff,
    requirements_sha256: "e".repeat(64),
    contract_sha256: "f".repeat(64),
    eligible_ids: ["REQ-2"],
  },
};

const gap = { author_outcome: "source_gap", source_issue: "The signed brief is missing." };
const pass = { review_outcome: "pass" };
const repair = { review_outcome: "repair" };
const stale = {
  present_outcome: "stale",
  source_issue: "The owner reopened REQ-3 after review of D3.",
};
const corrected = {
  repair_outcome: "changed",
  root_cause_class: "Unsupported retention claim",
  changed_knowledge: "The provider agreement omits retention. REQ-1 must remain on hold.",
  prd_contract: held.prd_contract,
  handoff: held.handoff,
};

async function expectInvalid(node: string, mockInputs: TestScenario["mockInputs"]) {
  const result = await runScenario(workflow, {
    name: `invalid ${node} answer`,
    mockInputs,
    expect: { status: "failed" },
  });
  expect(result.status).toBe("failed");
  expect(result.error).toContain(`Input validation failed for node '${node}'`);
  expect(result.visitedNodes.at(-1)).toBe(node);
}

describe("prd-creation", () => {
  test("the bundled graph validates", async () => {
    const validation = await new GraphValidator().validateUnified(workflow);
    expect(validation.issues.filter((issue) => issue.severity === "error")).toEqual([]);
  });

  test.each([
    "title",
    "executive_summary",
    "evidence_sources",
    "evidence_gaps",
    "problem",
    "solution",
    "requirements",
    "user_stories",
    "edge_cases",
    "metrics",
    "assumptions",
    "risks",
    "applicability_decisions",
    "open_questions",
    "limitations",
    "readiness",
    "readiness_rationale",
  ])("rejects a contract missing required top-level field %s", async (field) => {
    const contract = validContract();
    Reflect.deleteProperty(contract, field);
    await expectInvalid("author", { author: { ...ready, prd_contract: contract } });
  });

  test("rejects an evidence record without a finding", async () => {
    const contract = validContract();
    Reflect.deleteProperty(contract.evidence_sources[0], "finding");
    await expectInvalid("author", { author: { ...ready, prd_contract: contract } });
  });

  test("rejects an edge case without a recovery path", async () => {
    const contract = validContract();
    Reflect.deleteProperty(contract.edge_cases[0], "recovery");
    await expectInvalid("author", { author: { ...ready, prd_contract: contract } });
  });

  test.each(["measurement_method", "timeframe"])(
    "rejects a primary metric without %s",
    async (field) => {
      const contract = validContract();
      Reflect.deleteProperty(contract.metrics.primary, field);
      await expectInvalid("author", { author: { ...ready, prd_contract: contract } });
    },
  );

  test.each(["requirement_ids", "acceptance_criterion_ids"])(
    "rejects a user story with an empty %s link set",
    async (field) => {
      const contract = validContract();
      contract.user_stories[0] = { ...contract.user_stories[0], [field]: [] };
      await expectInvalid("author", { author: { ...ready, prd_contract: contract } });
    },
  );

  test.each([
    "./moira-ws/prd-creation-../../tmp",
    "./moira-ws/prd-creation-.",
    "./moira-ws/prd-creation-a//b",
    "./moira-ws/prd-creation-a/other",
  ])("rejects unsafe or nested workspace %s", async (workspacePath) => {
    await expectInvalid("author", { author: { ...ready, workspace_path: workspacePath } });
  });

  test.each([
    { requirements_sha256: "a".repeat(63) },
    { contract_sha256: "z".repeat(64) },
    { return_owner: " " },
    { withdrawals: [{ ...withdrawal, authority_ref: "" }] },
    { withdrawals: [{ ...withdrawal, impact: " " }] },
    { eligible_ids: ["REQ-1", "REQ-1"] },
    { eligible_ids: ["1"] },
    { readiness: "ready" },
  ])("rejects a malformed handoff %j", async (change) => {
    await expectInvalid("author", {
      author: { ...ready, handoff: { ...ready.handoff, ...change } },
    });
  });

  test.each([
    { draft: ready, change: { eligible_ids: [] } },
    { draft: ready, change: { held_ids: ["REQ-2"] } },
    { draft: ready, change: { open_questions: questions } },
    { draft: limited, change: { eligible_ids: [] } },
    { draft: held, change: { eligible_ids: ["REQ-2"] } },
    { draft: held, change: { held_ids: [] } },
  ])("rejects $draft.prd_contract.readiness with $change", async ({ draft, change }) => {
    await expectInvalid("author", {
      author: { ...draft, handoff: { ...draft.handoff, ...change } },
    });
  });

  test("limited readiness requires a documented limitation", async () => {
    await expectInvalid("author", {
      author: { ...limited, prd_contract: { ...limited.prd_contract, limitations: [] } },
    });
  });

  test("ready cannot hide an unresolved evidence gap", async () => {
    const evidence = {
      id: "GAP-1",
      question: questions[0],
      decision_impact: "Cannot determine a safe retry window.",
      next_validation: "Read the provider retention agreement.",
    };
    await expectInvalid("author", {
      author: { ...ready, prd_contract: { ...ready.prd_contract, evidence_gaps: [evidence] } },
    });
  });

  test.each(["prd_contract", "handoff", "workspace_path"] as const)(
    "a draft requires %s and a source gap excludes it",
    async (field) => {
      const draft = { ...ready };
      Reflect.deleteProperty(draft, field);
      await expectInvalid("author", { author: draft });
      await expectInvalid("author", { author: { ...gap, [field]: ready[field] } });
    },
  );

  test.each(["prd_contract", "handoff", "root_cause_class", "changed_knowledge"])(
    "a correction requires %s even with a previous draft",
    async (field) => {
      const change = { ...corrected };
      Reflect.deleteProperty(change, field);
      await expectInvalid("repair", { author: ready, review: repair, repair: change });
    },
  );

  test("repair must preserve the strict nested contract", async () => {
    const change = structuredClone(corrected);
    Reflect.deleteProperty(change.prd_contract.metrics.primary, "timeframe");
    await expectInvalid("repair", { author: ready, review: repair, repair: change });
  });

  test("repair cannot mark work eligible in a not-ready correction", async () => {
    await expectInvalid("repair", {
      author: ready,
      review: repair,
      repair: { ...corrected, handoff: { ...held.handoff, eligible_ids: ["REQ-2"] } },
    });
  });

  test("a repair requesting reassessment cannot also replace the handoff", async () => {
    await expectInvalid("repair", {
      author: ready,
      review: repair,
      repair: {
        repair_outcome: "reassess",
        source_issue: "Retention terms are missing.",
        handoff: held.handoff,
      },
    });
  });

  test.each<{ node: string; inputs: TestScenario["mockInputs"] }>([
    { node: "author", inputs: { author: { author_outcome: "source_gap" } } },
    { node: "review", inputs: { author: ready, review: { review_outcome: "replan" } } },
    {
      node: "repair",
      inputs: { author: ready, review: repair, repair: { repair_outcome: "reassess" } },
    },
    {
      node: "present",
      inputs: { author: ready, review: pass, present: { present_outcome: "stale" } },
    },
  ])("$node must explain a return to the source", async ({ node, inputs }) => {
    await expectInvalid(node, inputs);
  });

  test("review cannot pass with an unresolved source issue", async () => {
    await expectInvalid("review", {
      author: ready,
      review: { ...pass, source_issue: "The brief does not authorize withdrawal of REQ-3." },
    });
  });

  test("a stale presentation cannot also supply a result summary", async () => {
    await expectInvalid("present", {
      author: ready,
      review: pass,
      present: { ...stale, result_summary: "Use the old edition." },
    });
  });

  test("a retry needs new knowledge from the requirements owner", async () => {
    await expectInvalid("resolve-source", {
      author: gap,
      "resolve-source": { source_outcome: "resolved" },
    });
  });

  test("a blocked decision needs a return owner", async () => {
    await expectInvalid("resolve-source", {
      author: gap,
      "resolve-source": { source_outcome: "blocked", blocked_reason: "No signed brief." },
    });
  });

  describe("reviewed and blocked editions", () => {
    const current = (summary: string) => ({
      present_outcome: "current",
      result_summary: `${workspace}/prd.md — ${summary}`,
    });
    const presented = current("REQ-1 is ready for separately authorized checkout retry work.");
    const onHold = current("Hold REQ-1 until the provider confirms key retention.");
    const restricted = current("Only historical analysis REQ-2 is independent of key retention.");
    const missingBrief = {
      blocked_reason: "Obtain the signed brief before authoring a PRD.",
      return_owner: "Product owner",
    };
    const disputed = {
      blocked_reason: "Confirm whether the owner withdrew the retry receipt requirement.",
      return_owner: "Receipt owner",
    };
    const acceptedHold = {
      document_status: "accepted",
      workspace_path: workspace,
      result_summary: onHold.result_summary,
      readiness: "not-ready",
      handoff: held.handoff,
    };
    const cases: {
      name: string;
      mockInputs: TestScenario["mockInputs"];
      steps: string[];
      terminal: string;
      output: Record<string, unknown>;
    }[] = [
      {
        name: "an accepted ready PRD preserves its scope and withdrawal decision",
        mockInputs: { author: ready, review: pass, present: presented },
        steps: ["author", "review", "present"],
        terminal: "end",
        output: {
          document_status: "accepted",
          workspace_path: workspace,
          result_summary: presented.result_summary,
          readiness: "ready",
          handoff: ready.handoff,
        },
      },
      {
        name: "an open implementation question can be documented and accepted on first review",
        mockInputs: { author: held, review: pass, present: onHold },
        steps: ["author", "review", "present"],
        terminal: "end",
        output: acceptedHold,
      },
      {
        name: "a corrected PRD needs a new review and may hold all implementation",
        mockInputs: {
          author: ready,
          review: [repair, pass],
          repair: corrected,
          present: onHold,
        },
        steps: ["author", "review", "repair", "review", "present"],
        terminal: "end",
        output: acceptedHold,
      },
      {
        name: "a missing source can block the document before a workspace exists",
        mockInputs: {
          author: gap,
          "resolve-source": { source_outcome: "blocked", ...missingBrief },
        },
        steps: ["author", "resolve-source"],
        terminal: "end-blocked",
        output: { document_status: "blocked", ...missingBrief },
      },
      {
        name: "an unconfirmed withdrawal goes from review to its owner without delivery",
        mockInputs: {
          author: ready,
          review: { review_outcome: "replan", source_issue: "D3 does not withdraw REQ-3." },
          "resolve-source": { source_outcome: "blocked", ...disputed },
        },
        steps: ["author", "review", "resolve-source"],
        terminal: "end-blocked",
        output: { document_status: "blocked", ...disputed },
      },
      {
        name: "a reassessed repair returns to authorship and exposes only the new limited scope",
        mockInputs: {
          author: [ready, limited],
          review: [repair, pass],
          repair: {
            repair_outcome: "reassess",
            source_issue: "The brief and the provider terms disagree on retention.",
          },
          "resolve-source": {
            source_outcome: "resolved",
            changed_knowledge: "Brief D4 holds REQ-1 and adds independent analysis under REQ-2.",
          },
          present: restricted,
        },
        steps: ["author", "review", "repair", "resolve-source", "author", "review", "present"],
        terminal: "end",
        output: {
          document_status: "accepted",
          workspace_path: workspace,
          result_summary: restricted.result_summary,
          readiness: "ready-with-limitations",
          handoff: limited.handoff,
        },
      },
      {
        name: "a changed source after review blocks handoff even after an earlier resolution",
        mockInputs: {
          author: [gap, ready],
          "resolve-source": [
            { source_outcome: "resolved", changed_knowledge: "Signed brief D3 is available." },
            { source_outcome: "blocked", ...disputed },
          ],
          review: pass,
          present: stale,
        },
        steps: ["author", "resolve-source", "author", "review", "present", "resolve-source"],
        terminal: "end-blocked",
        output: { document_status: "blocked", ...disputed },
      },
    ];

    const results = new Map<string, ScenarioResult>();
    beforeAll(async () => {
      for (const { name, mockInputs, terminal } of cases) {
        const result = await runScenario(workflow, {
          name,
          mockInputs,
          expect: { status: "completed", reaches: [terminal] },
        });
        results.set(name, result);
      }
    });

    test.each(cases)("$name", ({ name, steps, terminal, output }) => {
      const result = results.get(name)!;
      expect(result.error).toBeUndefined();
      expect(result.passed).toBe(true);
      const waits = result.visits.filter((visit) => visit.waited);
      expect(waits.map((visit) => visit.nodeId)).toEqual(steps);
      expect(result.finalContext[terminal]).toStrictEqual(output);
      expect(result.finalContext).not.toHaveProperty("prd_contract");
    });

    test("covers every node and branch", () => {
      const coverage = calculateCoverage(workflow, [...results.values()]);
      expect(coverage.unvisitedNodes).toEqual([]);
      expect(coverage.uncoveredBranches).toEqual([]);
      expect(coverage.nodeCoverage).toBe(100);
      expect(coverage.branchCoverage).toBe(100);
    });
  });
});
