/** Behavioral contracts for moira/architecture-design-flow. */
import { findCatalogEntryBySlug } from "@mcp-moira/shared";
import {
  GraphExecutionEngine,
  GraphValidator,
  MaterializeHandler,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import {
  runScenario,
  type MockInput,
  type ScenarioResult,
  type TestScenario,
} from "../../helpers/scenario-runner.js";

const entry = findCatalogEntryBySlug("architecture-design-flow")!;
const workflow = (): WorkflowGraph => structuredClone(entry.graph) as unknown as WorkflowGraph;
const sentinel = "No active revision request.";
const eq = (path: string, right: string) => ({
  operator: "eq",
  left: { contextPath: path },
  right,
});
const ownerCase = (nodeId: string, verdictField: string, ownerField: string, owner: string) => ({
  when: {
    operator: "and",
    conditions: [
      eq(`${nodeId}.${verdictField}`, nodeId === "interactive-acceptance" ? "rework" : "repair"),
      eq(`${nodeId}.${ownerField}`, owner),
    ],
  },
  output: owner,
});
const reviewed = { review_outcome: "pass" };
const changed = {
  repair_outcome: "changed",
  changed_knowledge: "The reproduced owner-local class changed.",
};
const completion = {
  completion_outcome: "ready",
  result_status: "complete",
  architecture_summary: "The accepted package supports the stated architecture decision.",
  limitation_summary: "No material limitations remain beyond those stated in the package.",
};

function terminal(status: "complete" | "limited" | "blocked" | "aborted") {
  return { report_status: "written", terminal_status: status };
}

function inputs(overrides: Record<string, MockInput> = {}): Record<string, MockInput> {
  return {
    intake: {
      intake_outcome: "ready",
      operating_mode: "autonomous",
      scenario_type: "new",
      architecture_goal: "Design a maintainable order-tracking architecture.",
      decision_use: "Approve system boundaries and significant decisions.",
      architecture_scope: ["Order tracking", "Operational reliability"],
      delivery_scope: "workspace",
    },
    "initialize-contract": ({ executionId }) => ({
      contract_outcome: "ready",
      artifact_path: `./moira-ws/architecture-design-flow-${executionId}/final-report.md`,
      package_path: `./moira-ws/architecture-design-flow-${executionId}/package`,
    }),
    "discover-new-system": {
      discovery_outcome: "ready",
      discovery_status: "ready",
    },
    "discover-existing-system": {
      discovery_outcome: "ready",
      discovery_status: "ready",
    },
    "design-architecture": { architecture_outcome: "ready" },
    "create-architecture-package": { package_outcome: "ready" },
    "complete-architecture-package": completion,
    "validate-architecture-package": { validation_outcome: "pass" },
    "architecture-review": reviewed,
    "repair-package-validation": changed,
    "repair-package-semantic": changed,
    "repair-architecture-validation": changed,
    "repair-architecture-semantic": changed,
    "repair-discovery-validation": changed,
    "repair-discovery-semantic": changed,
    "repair-validation-mechanical": changed,
    "repair-validation-semantic": changed,
    "reassess-contract": {
      reassessment_outcome: "corrected",
      changed_knowledge: "The bounded cumulative correction preserves originating authority.",
      reentry_owner: "completion",
    },
    "corrected-contract-review": { contract_review_outcome: "pass" },
    "interactive-acceptance": { user_decision: "accept" },
    "deliver-package": { delivery_outcome: "delivered", delivery_status: "delivered" },
    "finalize-complete": terminal("complete"),
    "finalize-limited": terminal("limited"),
    "finalize-complete-delivered": terminal("complete"),
    "finalize-limited-delivered": terminal("limited"),
    "finalize-blocked": terminal("blocked"),
    "finalize-aborted": terminal("aborted"),
    "finalize-workspace-blocked": {
      terminal_reason: "Workspace unavailable.",
      terminal_status: "blocked",
    },
    "finalize-intake-blocked": { terminal_status: "blocked" },
    "revise-process": { process_issue: "The architecture evidence criterion is invalid." },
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
  return runScenario(workflow(), scenario, {
    engineSetup: (engine) => configureMaterialize(engine, materializeError),
  });
}

function routeVisits(result: ScenarioResult): string[] {
  return result.visitedNodes.filter(
    (node, index, visits) => index === 0 || node !== visits[index - 1],
  );
}

describe("architecture-design-flow", () => {
  test("validates the executable architecture workflow", async () => {
    const graph = workflow();
    expect(graph.metadata.version).toBe("4.1.1");
    expect(await new GraphValidator().validateWorkflow(graph)).toMatchObject({
      valid: true,
      errors: [],
    });
    expect(graph.nodes.some((node) => node.type === "telegram-notification")).toBe(false);
    expect(JSON.stringify(graph)).not.toContain("campaign method");
    expect(JSON.stringify(graph)).not.toContain("issues_count");
    expect(JSON.stringify(graph)).not.toContain("max_fix_iterations");
    expect(graph.nodes.filter((node) => node.type === "condition").map((node) => node.id)).toEqual([
      "route-scenario",
      "route-reentry-discovery",
      "route-mode",
      "route-delivery-scope",
      "route-final-status",
      "route-final-status-delivered",
    ]);
  });

  test("routes each validated answer directly and preserves shared decision gates", () => {
    const graph = workflow();
    const expectedRoutes: Array<{
      id: string;
      cases: unknown[];
      connections: Record<string, string>;
    }> = [
      {
        id: "intake",
        cases: [
          { when: eq("intake.intake_outcome", "blocked"), output: "blocked" },
          { when: eq("intake.intake_outcome", "clarify"), output: "clarify" },
        ],
        connections: {
          success: "materialize-workspace",
          blocked: "finalize-intake-blocked",
          clarify: "clarify-intake",
        },
      },
      {
        id: "initialize-contract",
        cases: [
          { when: eq("initialize-contract.contract_outcome", "blocked"), output: "blocked" },
          {
            when: eq("initialize-contract.contract_outcome", "unavailable"),
            output: "unavailable",
          },
        ],
        connections: {
          success: "route-scenario",
          blocked: "finalize-blocked",
          unavailable: "finalize-workspace-blocked",
        },
      },
      ...(
        [
          ["discover-new-system", "discovery_outcome", "design-architecture"],
          ["discover-existing-system", "discovery_outcome", "design-architecture"],
          ["design-architecture", "architecture_outcome", "create-architecture-package"],
          ["create-architecture-package", "package_outcome", "complete-architecture-package"],
          ["complete-architecture-package", "completion_outcome", "validate-architecture-package"],
        ] as const
      ).map(([id, field, next]) => ({
        id,
        cases: [
          { when: eq(`${id}.${field}`, "replan"), output: "replan" },
          { when: eq(`${id}.${field}`, "blocked"), output: "blocked" },
        ],
        connections: { success: next, replan: "reassess-contract", blocked: "finalize-blocked" },
      })),
      ...(
        [
          [
            "validate-architecture-package",
            "validation_outcome",
            "architecture-review",
            "validation",
          ],
          ["architecture-review", "review_outcome", "route-mode", "semantic"],
        ] as const
      ).map(([id, field, next, source]) => ({
        id,
        cases: [
          ...(["validation", "completion", "package", "architecture", "discovery"] as const).map(
            (owner) => ownerCase(id, field, "repair_owner", owner),
          ),
          { when: eq(`${id}.${field}`, "replan"), output: "replan" },
          { when: eq(`${id}.${field}`, "blocked"), output: "blocked" },
        ],
        connections: {
          success: next,
          validation: `repair-validation-${source === "validation" ? "mechanical" : "semantic"}`,
          completion: "complete-architecture-package",
          package: `repair-package-${source}`,
          architecture: `repair-architecture-${source}`,
          discovery: `repair-discovery-${source}`,
          replan: "reassess-contract",
          blocked: "finalize-blocked",
        },
      })),
      ...(
        [
          ["repair-package-validation", "complete-architecture-package"],
          ["repair-package-semantic", "complete-architecture-package"],
          ["repair-architecture-validation", "create-architecture-package"],
          ["repair-architecture-semantic", "create-architecture-package"],
          ["repair-discovery-validation", "route-scenario"],
          ["repair-discovery-semantic", "route-scenario"],
          ["repair-validation-mechanical", "validate-architecture-package"],
          ["repair-validation-semantic", "validate-architecture-package"],
        ] as const
      ).map(([id, next]) => ({
        id,
        cases: [
          { when: eq(`${id}.repair_outcome`, "reassess"), output: "reassess" },
          { when: eq(`${id}.repair_outcome`, "blocked"), output: "blocked" },
        ],
        connections: { success: next, reassess: "reassess-contract", blocked: "finalize-blocked" },
      })),
      {
        id: "reassess-contract",
        cases: [
          { when: eq("reassess-contract.reassessment_outcome", "blocked"), output: "blocked" },
        ],
        connections: { success: "corrected-contract-review", blocked: "finalize-blocked" },
      },
      {
        id: "corrected-contract-review",
        cases: [
          {
            when: eq("corrected-contract-review.contract_review_outcome", "replan"),
            output: "replan",
          },
          {
            when: eq("corrected-contract-review.contract_review_outcome", "blocked"),
            output: "blocked",
          },
        ],
        connections: {
          success: "route-reentry-discovery",
          replan: "reassess-contract",
          blocked: "finalize-blocked",
        },
      },
      {
        id: "route-reentry-discovery",
        cases: (["discovery", "architecture", "package", "validation"] as const).map((owner) => ({
          when: eq("reentry_owner", owner),
          output: owner,
        })),
        connections: {
          discovery: "route-scenario",
          architecture: "design-architecture",
          package: "create-architecture-package",
          validation: "validate-architecture-package",
          default: "complete-architecture-package",
        },
      },
      {
        id: "interactive-acceptance",
        cases: [
          { when: eq("interactive-acceptance.user_decision", "abort"), output: "abort" },
          ...(
            [
              "discovery",
              "architecture",
              "package",
              "validation",
              "completion",
              "contract",
            ] as const
          ).map((owner) =>
            ownerCase("interactive-acceptance", "user_decision", "rework_owner", owner),
          ),
          { when: eq("interactive-acceptance.user_decision", "stale"), output: "stale" },
        ],
        connections: {
          success: "route-delivery-scope",
          abort: "finalize-aborted",
          discovery: "route-scenario",
          architecture: "design-architecture",
          package: "create-architecture-package",
          validation: "validate-architecture-package",
          completion: "complete-architecture-package",
          contract: "reassess-contract",
          stale: "finalize-blocked",
        },
      },
      {
        id: "deliver-package",
        cases: [
          { when: eq("deliver-package.delivery_outcome", "replan"), output: "replan" },
          { when: eq("deliver-package.delivery_outcome", "blocked"), output: "blocked" },
        ],
        connections: {
          success: "route-final-status-delivered",
          replan: "reassess-contract",
          blocked: "finalize-blocked",
        },
      },
    ];
    for (const expected of expectedRoutes) {
      const node = graph.nodes.find((item) => item.id === expected.id) as any;
      expect(node).toBeDefined();
      expect(node.cases).toEqual(expected.cases);
      expect(node.connections).toEqual(expected.connections);
    }
  });

  test.each([
    [
      "existing scenario without source",
      "intake",
      {
        intake_outcome: "ready",
        operating_mode: "autonomous",
        scenario_type: "existing",
        architecture_goal: "Analyze",
        decision_use: "Decide",
        architecture_scope: ["Boundaries"],
        delivery_scope: "workspace",
      },
    ],
    [
      "project delivery without target",
      "intake",
      {
        intake_outcome: "ready",
        operating_mode: "autonomous",
        scenario_type: "new",
        architecture_goal: "Design",
        decision_use: "Decide",
        architecture_scope: ["Boundaries"],
        delivery_scope: "project",
      },
    ],
    [
      "discovery attempts to clear a pending revision",
      "discover-new-system",
      {
        discovery_outcome: "ready",
        discovery_status: "ready",
        revision_request: sentinel,
      },
    ],
    [
      "validation repair without owner",
      "validate-architecture-package",
      {
        validation_outcome: "repair",
      },
    ],
    [
      "completion without summaries",
      "complete-architecture-package",
      {
        completion_outcome: "ready",
        result_status: "complete",
      },
    ],
    [
      "delivery success without observed status",
      "deliver-package",
      { delivery_outcome: "delivered" },
    ],
    [
      "workspace finalizer invents project delivery",
      "finalize-complete",
      {
        report_status: "written",
        terminal_status: "complete",
        delivery_status: "delivered",
      },
    ],
    [
      "project finalizer erases observed delivery",
      "finalize-complete-delivered",
      {
        report_status: "written",
        terminal_status: "complete",
        delivery_status: "workspace",
      },
    ],
  ])("rejects contradictory response: %s", async (_name, target, invalid) => {
    const routeSetup: Record<string, MockInput> =
      target === "deliver-package" || target === "finalize-complete-delivered"
        ? {
            intake: {
              intake_outcome: "ready",
              operating_mode: "autonomous",
              scenario_type: "new",
              architecture_goal: "Design",
              decision_use: "Decide",
              architecture_scope: ["Boundaries"],
              delivery_scope: "project",
              delivery_target: "/workspace/project/docs/architecture",
            },
          }
        : {};
    const result = await run({
      name: String(_name),
      mockInputs: inputs({ ...routeSetup, [String(target)]: invalid as MockInput }),
      expect: { status: "failed" },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain(`Input validation failed for node '${String(target)}'`);
  });

  test("rejects rework and teleport without an active cause", async () => {
    const rework = await run({
      name: "rework without request",
      mockInputs: inputs({
        intake: {
          intake_outcome: "ready",
          operating_mode: "interactive",
          scenario_type: "new",
          architecture_goal: "Design",
          decision_use: "Decide",
          architecture_scope: ["Boundaries"],
          delivery_scope: "workspace",
        },
        "interactive-acceptance": { user_decision: "rework", rework_owner: "completion" },
      }),
      expect: { status: "failed" },
    });
    expect(rework.error).toContain("Input validation failed for node 'interactive-acceptance'");

    const teleport = await run({
      name: "teleport sentinel",
      mockInputs: inputs({ "revise-process": { process_issue: sentinel } }),
      teleportAfter: { afterNode: "discover-new-system", teleportTo: "revise-process" },
      expect: { status: "failed" },
    });
    expect(teleport.error).toContain("Input validation failed for node 'revise-process'");
  });

  test.each([
    ["discovery", "route-scenario"],
    ["architecture", "design-architecture"],
    ["package", "create-architecture-package"],
    ["validation", "validate-architecture-package"],
    ["completion", "complete-architecture-package"],
  ] as const)("re-enters %s only after corrected-contract review", async (owner, target) => {
    const result = await run({
      name: `${owner} accepted correction`,
      mockInputs: inputs({
        "reassess-contract": {
          reassessment_outcome: "corrected",
          changed_knowledge: `The accepted correction changes ${owner} knowledge.`,
          reentry_owner: owner,
        },
      }),
      teleportAfter: { afterNode: "architecture-review", teleportTo: "revise-process" },
      expect: {
        status: "completed",
        reaches: ["corrected-contract-review", "route-reentry-discovery", "end"],
      },
    });
    if (!result.passed) {
      throw new Error(
        `${owner}: ${JSON.stringify({ status: result.status, error: result.error, failedExpectations: result.failedExpectations, route: routeVisits(result).slice(-12) })}`,
      );
    }
    const route = routeVisits(result);
    const reviewVisit = route.indexOf("corrected-contract-review");
    expect(reviewVisit).toBeGreaterThanOrEqual(0);
    expect(route[reviewVisit + 1]).toBe("route-reentry-discovery");
    expect(route[reviewVisit + 2]).toBe(target);
  });

  test("executes scenario, outcome, delivery, rework, and revision routes", async () => {
    const cases: Array<{ scenario: TestScenario; materializeError?: boolean }> = [
      {
        scenario: {
          name: "new system complete in workspace",
          mockInputs: inputs(),
          expect: {
            status: "completed",
            reaches: ["discover-new-system", "end"],
            avoids: ["deliver-package"],
          },
        },
      },
      {
        scenario: {
          name: "existing system complete",
          mockInputs: inputs({
            intake: {
              intake_outcome: "ready",
              operating_mode: "autonomous",
              scenario_type: "existing",
              architecture_goal: "Analyze the billing architecture.",
              decision_use: "Prioritize incremental improvements.",
              architecture_scope: ["Current boundaries", "Operational risks"],
              source_path: "/workspace/billing",
              delivery_scope: "workspace",
            },
          }),
          expect: { status: "completed", reaches: ["discover-existing-system", "end"] },
        },
      },
      {
        scenario: {
          name: "reviewed limited",
          mockInputs: inputs({
            "discover-new-system": {
              discovery_outcome: "ready",
              discovery_status: "limited",
            },
            "complete-architecture-package": { ...completion, result_status: "limited" },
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
              terminal_reason: "Required source authority is missing.",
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
          name: "authorized project delivery",
          mockInputs: inputs({
            intake: {
              intake_outcome: "ready",
              operating_mode: "autonomous",
              scenario_type: "new",
              architecture_goal: "Design",
              decision_use: "Decide",
              architecture_scope: ["Boundaries"],
              delivery_scope: "project",
              delivery_target: "/workspace/project/docs/architecture",
            },
          }),
          expect: { status: "completed", reaches: ["deliver-package", "end"] },
        },
      },
      {
        scenario: {
          name: "project delivery blocked",
          mockInputs: inputs({
            intake: {
              intake_outcome: "ready",
              operating_mode: "autonomous",
              scenario_type: "new",
              architecture_goal: "Design",
              decision_use: "Decide",
              architecture_scope: ["Boundaries"],
              delivery_scope: "project",
              delivery_target: "/workspace/project/docs/architecture",
            },
            "deliver-package": {
              delivery_outcome: "blocked",
              delivery_status: "unconfirmed",
              terminal_reason: "Destination is not writable.",
            },
          }),
          expect: { status: "completed", reaches: ["deliver-package", "end-blocked"] },
        },
      },
      {
        scenario: {
          name: "project delivery criterion corrected and retried",
          mockInputs: inputs({
            intake: {
              intake_outcome: "ready",
              operating_mode: "autonomous",
              scenario_type: "new",
              architecture_goal: "Design",
              decision_use: "Decide",
              architecture_scope: ["Boundaries"],
              delivery_scope: "project",
              delivery_target: "/workspace/project/docs/architecture",
            },
            "deliver-package": [
              {
                delivery_outcome: "replan",
                process_issue: "Clarify which diagrams the recipient must be able to open.",
                delivery_status: "unconfirmed",
              },
              { delivery_outcome: "delivered", delivery_status: "delivered" },
            ],
          }),
          expect: {
            status: "completed",
            reaches: ["reassess-contract", "route-reentry-discovery", "end"],
          },
        },
      },
      {
        scenario: {
          name: "interactive abort",
          mockInputs: inputs({
            intake: {
              intake_outcome: "ready",
              operating_mode: "interactive",
              scenario_type: "new",
              architecture_goal: "Design",
              decision_use: "Decide",
              architecture_scope: ["Boundaries"],
              delivery_scope: "workspace",
            },
            "interactive-acceptance": {
              user_decision: "abort",
              terminal_reason: "Owner declined.",
            },
          }),
          expect: { status: "completed", reaches: ["end-aborted"] },
        },
      },
      {
        scenario: {
          name: "guarded process revision",
          mockInputs: inputs({
            "reassess-contract": {
              reassessment_outcome: "corrected",
              changed_knowledge: "The architecture evidence method changed.",
              reentry_owner: "discovery",
            },
          }),
          teleportAfter: { afterNode: "discover-new-system", teleportTo: "revise-process" },
          expect: {
            status: "completed",
            reaches: ["revise-process", "corrected-contract-review", "route-scenario", "end"],
          },
        },
      },
    ];

    for (const current of cases) {
      const result = await run(current.scenario, current.materializeError);
      if (!result.passed) throw new Error(`${current.scenario.name}: ${JSON.stringify(result)}`);
      if (current.scenario.name === "project delivery criterion corrected and retried") {
        expect(routeVisits(result).filter((node) => node === "deliver-package")).toHaveLength(2);
      }
    }
  });

  test.each(["completion", "validation"] as const)(
    "keeps the owner's %s request through review and retires it only on pass",
    async (owner) => {
      const request = "repair-account.md#owner-evidence-links";
      const revised = "Links resolve in a standalone copy. The system itself was not tested.";
      const seen: Array<[string, unknown, string | undefined]> = [];
      const result = await run({
        name: "Recheck the evidence and correct the limitation",
        mockInputs: inputs({
          intake: { ...inputs().intake, operating_mode: "interactive" },
          "interactive-acceptance": ({ visitCount, variables }) => {
            if (!visitCount)
              return { user_decision: "rework", rework_owner: owner, revision_request: request };
            seen.push(["return", variables.revision_request, undefined]);
            return { user_decision: "accept" };
          },
          "complete-architecture-package": ({ variables, directive, visitCount }) => {
            if (!visitCount) return completion;
            seen.push(["completion", variables.revision_request, directive]);
            return { ...completion, limitation_summary: revised };
          },
          "validate-architecture-package": ({ variables, directive, visitCount }) => {
            if (visitCount) seen.push(["validation", variables.revision_request, directive]);
            if (owner === "validation" && visitCount === 1)
              return { validation_outcome: "repair", repair_owner: "completion" };
            return { validation_outcome: "pass" };
          },
          "architecture-review": ({ variables, directive, visitCount }) => {
            if (!visitCount) return reviewed;
            seen.push(["review", variables.revision_request, directive]);
            return reviewed;
          },
        }),
        expect: { status: "completed", reaches: ["end"] },
      });
      expect(result.error).toBeUndefined();
      expect(result.passed).toBe(true);
      expect(seen).toEqual([
        ...(owner === "validation"
          ? [["validation", request, expect.stringContaining(request)]]
          : []),
        ["completion", request, expect.stringContaining(request)],
        ["validation", request, expect.stringContaining(request)],
        ["review", request, expect.stringContaining(request)],
        ["return", sentinel, undefined],
      ]);
      expect(result.finalContext.end).toEqual({
        terminal_status: "complete",
        artifact_path: result.finalContext.artifact_path,
        package_path: result.finalContext.package_path,
        architecture_summary: completion.architecture_summary,
        limitation_summary: revised,
        delivery_status: "workspace",
      });
    },
  );

  test("a stale reviewed package blocks project delivery even after a passing review", async () => {
    const reason = "The diagrams changed after the independent review.";
    const result = await run({
      name: "Change before approval",
      mockInputs: inputs({
        intake: {
          ...inputs().intake,
          operating_mode: "interactive",
          delivery_scope: "project",
          delivery_target: "/workspace/project/docs",
        },
        "interactive-acceptance": { user_decision: "stale", terminal_reason: reason },
      }),
      expect: {
        status: "completed",
        reaches: ["architecture-review", "end-blocked"],
        avoids: ["deliver-package", "end"],
      },
    });
    expect(result.passed).toBe(true);
    expect(result.finalContext["end-blocked"]).toMatchObject({
      terminal_status: "blocked",
      terminal_reason: reason,
    });
  });

  test("a missing report cannot erase delivery or expose an unverified path", async () => {
    const result = await run({
      name: "The local directory is lost after verified project delivery",
      mockInputs: inputs({
        intake: {
          ...inputs().intake,
          delivery_scope: "project",
          delivery_target: "/workspace/project/docs",
        },
        "finalize-complete-delivered": {
          report_status: "unavailable",
          terminal_status: "blocked",
          terminal_reason: "Report directory lost after delivery.",
        },
      }),
      expect: { status: "completed", reaches: ["end-without-report"], avoids: ["end"] },
    });
    expect(result.passed).toBe(true);
    expect(result.finalContext["end-without-report"]).toEqual({
      terminal_status: "blocked",
      terminal_reason: "Report directory lost after delivery.",
      delivery_status: "delivered",
    });
  });

  test("one clarification can establish a mode before the first product decision", async () => {
    const question = "Should I wait for your acceptance before handing over the package?";
    const result = await run({
      name: "Clarification leads to interactive acceptance",
      mockInputs: inputs({
        intake: ({ visitCount }) =>
          visitCount
            ? { ...inputs().intake, operating_mode: "interactive" }
            : { intake_outcome: "clarify", question },
        "clarify-intake": ({ directive }) => {
          expect(directive).toContain(question);
          return { decision: "answer", answer: "Yes, let me decide." };
        },
      }),
      expect: { status: "completed", reaches: ["clarify-intake", "interactive-acceptance", "end"] },
    });
    expect(result.error).toBeUndefined();
    expect(result.passed).toBe(true);
  });

  test("completion sees only the incoming package correction after two different reviews", async () => {
    const link = "The index now points to the reviewed component diagram.";
    const scope = "The diagram now labels the external billing service as out of scope.";
    const completions: Array<string | undefined> = [];
    const result = await run({
      name: "Repair package links, then correct the system boundary",
      mockInputs: inputs({
        "complete-architecture-package": ({ directive }) => {
          completions.push(directive);
          return completion;
        },
        "validate-architecture-package": [
          { validation_outcome: "repair", repair_owner: "package" },
          { validation_outcome: "pass" },
          { validation_outcome: "pass" },
        ],
        "architecture-review": [{ review_outcome: "repair", repair_owner: "package" }, reviewed],
        "repair-package-validation": { ...changed, changed_knowledge: link },
        "repair-package-semantic": { ...changed, changed_knowledge: scope },
      }),
      expect: { status: "completed", reaches: ["end"] },
    });
    expect(result.error).toBeUndefined();
    expect(result.passed).toBe(true);
    expect(completions).toHaveLength(3);
    expect(completions[1]).toContain(link);
    expect(completions[2]).toContain(scope);
    expect(completions[2]).not.toContain(link);
  });

  test("executes every deterministic and semantic repair owner", async () => {
    const owners = ["package", "architecture", "discovery", "validation", "completion"] as const;
    for (const owner of owners) {
      for (const source of ["validation", "semantic"] as const) {
        const repairNode =
          owner === "completion"
            ? "complete-architecture-package"
            : owner === "validation"
              ? `repair-validation-${source === "validation" ? "mechanical" : "semantic"}`
              : `repair-${owner}-${source}`;
        const overrides: Record<string, MockInput> = {};
        if (source === "validation") {
          overrides["validate-architecture-package"] = [
            { validation_outcome: "repair", repair_owner: owner },
            { validation_outcome: "pass" },
          ];
        } else {
          overrides["validate-architecture-package"] = [
            { validation_outcome: "pass" },
            { validation_outcome: "pass" },
          ];
          overrides["architecture-review"] = [
            { review_outcome: "repair", repair_owner: owner },
            reviewed,
          ];
        }
        if (owner === "completion")
          overrides["complete-architecture-package"] = [completion, completion];
        const result = await run({
          name: `${source} repair owned by ${owner}`,
          mockInputs: inputs(overrides),
          expect: {
            status: "completed",
            reaches: [repairNode, "validate-architecture-package", "end"],
          },
        });
        if (!result.passed) throw new Error(`${source}/${owner}: ${JSON.stringify(result)}`);
      }
    }
  });
});
