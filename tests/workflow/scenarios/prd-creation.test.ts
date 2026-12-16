/**
 * The engine checks references and routes decisions. The reviewer checks the actual
 * PRD and the authority for withdrawals. An accepted PRD can still hold all work.
 */

import {
  GraphValidator,
  MaterializeHandler,
  type GraphExecutionEngine,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { calculateCoverage } from "../../helpers/coverage-calculator.js";
import {
  runScenario,
  type MockInputContext,
  type ScenarioResult,
  type TestScenario,
} from "../../helpers/scenario-runner.js";

const workflow = catalogGraph("prd-creation");

function configureMaterialize(engine: GraphExecutionEngine): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, MaterializeHandler> })
    .nodeHandlers;
  handlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "prd-scenario-token" },
      () => "https://moira.example",
    ),
  );
}

const workspace = (executionId: string) => `./moira-ws/prd-creation-${executionId}`;
const documentPath = (executionId: string) => `${workspace(executionId)}/prd.md`;

const ready = {
  author_outcome: "draft",
  prd_path: documentPath("checkout"),
  readiness: "ready",
  handoff: {
    eligible_ids: ["REQ-1"],
    held_ids: [],
    question_ids: [],
    gap_ids: [],
    limitation_ids: [],
    withdrawal_ids: ["D3"],
    return_owner: "Checkout lead",
  },
};

const held = {
  ...ready,
  readiness: "not-ready",
  handoff: {
    ...ready.handoff,
    eligible_ids: [],
    held_ids: ["REQ-1"],
    question_ids: ["Q-retention"],
    gap_ids: ["G-provider-terms"],
    limitation_ids: ["L-retry-window"],
  },
};

const limited = {
  ...held,
  readiness: "ready-with-limitations",
  handoff: { ...held.handoff, eligible_ids: ["REQ-2"] },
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
  prd_path: held.prd_path,
  readiness: held.readiness,
  handoff: held.handoff,
};

async function expectInvalid(node: string, mockInputs: TestScenario["mockInputs"]) {
  const result = await runScenario(
    workflow,
    { name: `invalid ${node} answer`, mockInputs, expect: { status: "failed" } },
    { engineSetup: configureMaterialize },
  );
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
    "./moira-ws/prd-creation-../../tmp/prd.md",
    "./moira-ws/prd-creation-./prd.md",
    "./moira-ws/prd-creation-a//prd.md",
    "./moira-ws/prd-creation-a/other/prd.md",
    "./moira-ws/prd-creation-a/review.md",
  ])("rejects a path outside the canonical PRD location %s", async (prdPath) => {
    await expectInvalid("author", { author: { ...ready, prd_path: prdPath } });
  });

  test.each([
    { return_owner: " " },
    { withdrawal_ids: [{ id: "D3", authority_ref: "Owner decision" }] },
    { question_ids: ["How long does the provider retain a checkout key?"] },
    { eligible_ids: ["REQ-2", "REQ-2"] },
    { eligible_ids: ["1"] },
    { readiness: "ready" },
    { contract_sha256: "a".repeat(64) },
  ])("rejects a malformed handoff %j", async (change) => {
    await expectInvalid("author", {
      author: { ...limited, handoff: { ...limited.handoff, ...change } },
    });
  });

  test.each([
    { draft: ready, change: { eligible_ids: [] } },
    { draft: ready, change: { held_ids: ["REQ-2"] } },
    { draft: ready, change: { question_ids: ["Q-retention"] } },
    { draft: ready, change: { gap_ids: ["G-provider-terms"] } },
    { draft: ready, change: { limitation_ids: ["L-retry-window"] } },
    { draft: limited, change: { eligible_ids: [] } },
    { draft: limited, change: { limitation_ids: [] } },
    { draft: held, change: { eligible_ids: ["REQ-2"] } },
    { draft: held, change: { held_ids: [] } },
  ])("rejects $draft.readiness with $change", async ({ draft, change }) => {
    await expectInvalid("author", {
      author: { ...draft, handoff: { ...draft.handoff, ...change } },
    });
  });

  test("a draft cannot carry a second PRD in the answer", async () => {
    await expectInvalid("author", {
      author: { ...ready, prd_contract: { title: "Idempotent checkout retries" } },
    });
  });

  test.each(["prd_path", "readiness", "handoff"] as const)(
    "a draft requires %s and a source gap excludes it",
    async (field) => {
      const draft = { ...ready };
      Reflect.deleteProperty(draft, field);
      await expectInvalid("author", { author: draft });
      await expectInvalid("author", { author: { ...gap, [field]: ready[field] } });
    },
  );

  test.each(["prd_path", "readiness", "handoff", "root_cause_class", "changed_knowledge"])(
    "a correction requires %s even with a previous draft",
    async (field) => {
      const change = { ...corrected };
      Reflect.deleteProperty(change, field);
      await expectInvalid("repair", { author: ready, review: repair, repair: change });
    },
  );

  test("repair must retain the withdrawal list even when eligible work changes", async () => {
    const change = structuredClone(corrected);
    Reflect.deleteProperty(change.handoff, "withdrawal_ids");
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
      result_summary: summary,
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
      result_summary: onHold.result_summary,
      readiness: "not-ready",
      handoff: held.handoff,
    };
    const draft = ({ executionId }: MockInputContext) => ({
      ...ready,
      prd_path: documentPath(executionId),
    });
    const cases: {
      name: string;
      mockInputs: TestScenario["mockInputs"];
      steps: string[];
      terminal: string;
      output: Record<string, unknown>;
    }[] = [
      {
        name: "an accepted ready PRD preserves its scope and withdrawal decision",
        mockInputs: { author: draft, review: pass, present: presented },
        steps: ["author", "review", "present"],
        terminal: "end",
        output: {
          document_status: "accepted",
          result_summary: presented.result_summary,
          readiness: "ready",
          handoff: ready.handoff,
        },
      },
      {
        name: "an open implementation question can be documented and accepted on first review",
        mockInputs: {
          author: ({ executionId }) => ({ ...held, prd_path: documentPath(executionId) }),
          review: pass,
          present: onHold,
        },
        steps: ["author", "review", "present"],
        terminal: "end",
        output: acceptedHold,
      },
      {
        name: "a corrected PRD needs a new review and may hold all implementation",
        mockInputs: {
          author: draft,
          review: ({ directive, variables, executionId, visitCount }) => {
            expect(directive).toContain(documentPath(executionId));
            const edition = visitCount === 0 ? ready : held;
            expect(variables.readiness).toBe(edition.readiness);
            expect(variables.handoff).toStrictEqual(edition.handoff);
            return visitCount === 0 ? repair : pass;
          },
          repair: ({ executionId }) => ({ ...corrected, prd_path: documentPath(executionId) }),
          present: onHold,
        },
        steps: ["author", "review", "repair", "review", "present"],
        terminal: "end",
        output: acceptedHold,
      },
      {
        name: "a missing source can block the document before a PRD exists",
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
          author: draft,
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
          author: ({ executionId, visitCount }) => ({
            ...(visitCount === 0 ? ready : limited),
            prd_path: documentPath(executionId),
          }),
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
          result_summary: restricted.result_summary,
          readiness: "ready-with-limitations",
          handoff: limited.handoff,
        },
      },
      {
        name: "a changed source after review blocks handoff even after an earlier resolution",
        mockInputs: {
          author: (context) => (context.visitCount === 0 ? gap : draft(context)),
          "resolve-source": ({ directive, variables, visitCount }) => {
            const issue = visitCount === 0 ? gap : stale;
            expect(visitCount === 0 ? variables.author : variables.present).toStrictEqual(issue);
            expect(directive).toContain(issue.source_issue);
            return visitCount === 0
              ? { source_outcome: "resolved", changed_knowledge: "Signed brief D3 is available." }
              : { source_outcome: "blocked", ...disputed };
          },
          review: pass,
          present: stale,
        },
        steps: ["author", "resolve-source", "author", "review", "present", "resolve-source"],
        terminal: "end-blocked",
        output: { document_status: "blocked", ...disputed },
      },
    ];

    const results = new Map<string, ScenarioResult>();
    const paths = new Map<string, string>();
    beforeAll(async () => {
      for (const { name, mockInputs, terminal } of cases) {
        const result = await runScenario(
          workflow,
          {
            name,
            mockInputs: {
              "materialize-workspace": ({ directive, executionId }) => {
                expect(directive).toContain(workspace(executionId));
                expect(directive).toContain("quality.md");
                expect(directive).toContain("readiness.md");
                expect(directive).toContain("handoff.md");
                paths.set(name, documentPath(executionId));
                return {};
              },
              ...mockInputs,
            },
            expect: { status: "completed", reaches: [terminal] },
          },
          { engineSetup: configureMaterialize },
        );
        results.set(name, result);
      }
    });

    test.each(cases)("$name", ({ name, steps, terminal, output }) => {
      const result = results.get(name)!;
      expect(result.error).toBeUndefined();
      expect(result.passed).toBe(true);
      const waits = result.visits.filter((visit) => visit.waited);
      expect(waits.map((visit) => visit.nodeId)).toEqual(["materialize-workspace", ...steps]);
      expect(result.finalContext[terminal]).toStrictEqual(
        terminal === "end" ? { ...output, prd_path: paths.get(name) } : output,
      );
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
