/**
 * Every line an SDF notification writes from the run comes from a field the step writes for a
 * person, and the step cannot skip it: each source of a gate's reason, the unit result, the final
 * report's link and summaries, and the goal after a requirements revision. Checked on each node's
 * own schema, as the agent's answer is validated.
 */

import { describe, expect, test } from "@jest/globals";
import { inlineGlobalInputs, type AgentDirectiveNode } from "@mcp-moira/workflow-engine";
import { SchemaValidator } from "../../../packages/workflow-engine/src/utils/schema-validator.js";
import { systemCatalogGraph } from "../../helpers/catalog-graphs.js";

const sdf = systemCatalogGraph("software-development-flow", "public");

type JsonSchema = {
  type?: string;
  enum?: unknown[];
  minimum?: number;
  pattern?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  allOf?: Array<{
    if: { properties: Record<string, { const?: unknown; enum?: unknown[] }> };
    then: { required?: string[] };
    else?: { required?: string[] };
  }>;
};

function schemaOf(nodeId: string): JsonSchema {
  const node = sdf.nodes.find((candidate) => candidate.id === nodeId)!;
  return (inlineGlobalInputs(node, sdf.variableRegistry) as AgentDirectiveNode)
    .inputSchema as JsonSchema;
}

/** A plausible value for a field, enough for its type, enum, bound and URL or file pattern. */
function sample(name: string, field: JsonSchema): unknown {
  if (field.enum) return field.enum[0];
  if (field.type === "integer" || field.type === "number") return field.minimum ?? 0;
  if (field.type === "boolean") return false;
  if (field.type === "array") return [{ title: "Implement the change" }];
  if (field.pattern?.includes("https")) return "https://report.example/";
  if (field.pattern?.includes("review")) return "./moira-ws/x/final-reviews/001/review.md";
  return `${name} value`;
}

/** A complete answer with `chosen` values, every field its schema then requires filled in. */
function answer(nodeId: string, chosen: Record<string, unknown>): Record<string, unknown> {
  const schema = schemaOf(nodeId);
  const result: Record<string, unknown> = { ...chosen };
  const fill = (names: string[]) => {
    for (const name of names) {
      if (!(name in result)) result[name] = sample(name, schema.properties?.[name] ?? {});
    }
  };
  fill(schema.required ?? []);
  for (const rule of schema.allOf ?? []) {
    const holds = Object.entries(rule.if.properties).every(([name, condition]) =>
      "const" in condition
        ? result[name] === condition.const
        : condition.enum?.includes(result[name]),
    );
    fill((holds ? rule.then : rule.else)?.required ?? []);
  }
  return result;
}

const accepts = (nodeId: string, value: Record<string, unknown>) =>
  SchemaValidator.validate(value, schemaOf(nodeId) as Record<string, unknown>, {
    plan_units: [{ title: "Implement the change" }],
    completed_units: 0,
  }).isValid;

const without = (value: Record<string, unknown>, field: string) => {
  const copy = { ...value };
  delete copy[field];
  return copy;
};

describe("SDF's reader fields are required where a message reads them", () => {
  test.each([
    ["assess-project-health", "health_outcome", "external_blocker"],
    ["validate-runtime", "validation_outcome", "external_blocker"],
    ["validate-feature-wide", "validation_outcome", "external_blocker"],
    ["finalize-feature", "finalization_outcome", "external_blocker"],
    ["prepare-plan-unit-implementation", "preparation_outcome", "replan"],
    ["complete-plan-unit", "completion_outcome", "replan"],
    ["repair-cheap-validation", "repair_outcome", "replan"],
    ["review-test-adequacy", "review_outcome", "replan"],
    ["repair-test-adequacy", "repair_outcome", "replan"],
    ["repair-runtime", "repair_outcome", "replan"],
    ["update-unit-documentation", "documentation_outcome", "replan"],
    ["repair-unit-completeness", "repair_outcome", "replan"],
    ["repair-unit-completeness", "repair_outcome", "redesign"],
    ["checkpoint-plan-unit", "checkpoint_outcome", "replan"],
    ["checkpoint-plan-unit", "checkpoint_outcome", "correction"],
    ["diagnose-systemic-defect", "diagnosis_outcome", "replan"],
    ["diagnose-systemic-defect", "diagnosis_outcome", "redesign"],
    ["diagnose-systemic-defect", "diagnosis_outcome", "correction"],
  ])("%s gives the reason when %s is %s", (nodeId, field, value) => {
    const complete = answer(nodeId, { [field]: value, blocker_summary: "The registry is down" });
    expect(accepts(nodeId, complete)).toBe(true);
    expect(accepts(nodeId, without(complete, "blocker_summary"))).toBe(false);
  });

  test.each([
    ["create-final-report", { final_disposition: "owner" }, "final_report_url"],
    ["create-final-report", { final_disposition: "owner" }, "outcome_summary"],
    ["create-final-report", { final_disposition: "owner" }, "limitations_summary"],
    ["capture-task-and-context", {}, "goal_summary"],
    ["revise-requirements", {}, "goal_summary"],
    ["assemble-revised-plan", {}, "goal_summary"],
    ["assemble-revised-plan", {}, "plan_units"],
    ["review-plan", { review_outcome: "pass" }, "goal_summary"],
    ["approve-current-unit-closure", { closure_decision: "approved" }, "closure_summary"],
    ["wait-for-runtime-state-change", { blocker_decision: "retry" }, "retry_summary"],
    ["create-plan", {}, "plan_units"],
  ] as const)("%s cannot leave out %s", (nodeId, chosen, field) => {
    const complete = answer(nodeId, { ...chosen });
    expect(accepts(nodeId, complete)).toBe(true);
    expect(accepts(nodeId, without(complete, field))).toBe(false);
  });

  test("a disputed handoff cannot include a report link or claim a previous approval", () => {
    const nodeId = "create-final-report";
    const recheck = answer(nodeId, { final_disposition: "recheck" });
    expect(accepts(nodeId, recheck)).toBe(true);
    expect(accepts(nodeId, { ...recheck, final_report_url: "https://report.example/" })).toBe(
      false,
    );
    expect(accepts(nodeId, { ...recheck, retained_approval_ref: "finalization.md#accepted" })).toBe(
      false,
    );
  });

  test.each([
    "revise-plan-for-teleport",
    "revise-plan-for-replan",
    "revise-plan-after-feedback",
    "revise-plan-after-rejection",
  ])("%s cannot publish a replacement list before design review", (nodeId) => {
    const basis = answer(nodeId, {});
    expect(accepts(nodeId, basis)).toBe(true);
    expect(accepts(nodeId, { ...basis, plan_units: [{ title: "Premature assignment" }] })).toBe(
      false,
    );
  });

  test("assembling a revised plan requires refreshing all progress conclusions", () => {
    const nodeId = "assemble-revised-plan";
    const complete = answer(nodeId, {});
    expect(accepts(nodeId, complete)).toBe(true);
    for (const field of [
      "progress_intake_outcome",
      "progress_plan_outcome",
      "progress_implementation_outcome",
      "progress_tests_outcome",
      "progress_review_outcome",
      "progress_checkpoint_outcome",
      "progress_finalize_outcome",
    ]) {
      expect(accepts(nodeId, without(complete, field))).toBe(false);
    }
  });

  test("intake accepts an omitted or arbitrary bounded note independently of the mandatory goal", () => {
    const nodeId = "capture-task-and-context";
    const complete = answer(nodeId, { goal_summary: "Users can export their data" });
    expect(complete).not.toHaveProperty("execution_note");
    expect(accepts(nodeId, complete)).toBe(true);
    for (const execution_note of [
      "The test environment differs from production",
      "N",
      "N".repeat(120),
    ]) {
      expect(accepts(nodeId, { ...complete, execution_note })).toBe(true);
    }
    expect(accepts(nodeId, without(complete, "goal_summary"))).toBe(false);
  });

  test.each([
    ["non-string", 17],
    ["empty", ""],
    ["over maximum", "N".repeat(121)],
  ])("intake still rejects a supplied %s note", (_kind, execution_note) => {
    const nodeId = "capture-task-and-context";
    expect(accepts(nodeId, { ...answer(nodeId, {}), execution_note })).toBe(false);
  });
});

const unitReview = "review-unit-completeness";
const finalReview = "review-final-semantics";

function passingReview(nodeId: string) {
  const passed = (basis: string) => ({ status: "pass", basis });
  return {
    review_outcome: "pass",
    review_reason: "none",
    ...(nodeId === unitReview
      ? {
          approval_required: false,
          unit_result_summary: "The export is ready",
          progress_review_outcome: "Export checked against the approved plan",
        }
      : {
          review_file: "./moira-ws/x/final-reviews/001/review.md",
          gaps_count: 0,
          progress_finalize_outcome: "The complete export passed",
        }),
    coverage: {
      [nodeId === unitReview ? "unit_dod" : "overall_dod"]: passed(
        "Export meets the approved criteria",
      ),
      obligations_and_exceptions: passed("Local export only"),
      use_and_failures: passed("Invalid input rejected"),
      joins_and_returns: passed("Export round trip verified"),
      interface_and_first_use: passed("Example reproduced"),
    },
    architecture: {
      ownership_and_boundaries: passed("Encoder owns escaping"),
      dependencies_and_cycles: passed("No dependencies"),
      contracts_and_consumers: passed("Consumer reads the output"),
      complexity_and_evolution: passed("New columns use the same encoder"),
      compatibility_data_and_recovery: passed("Existing rows preserved"),
      permissions_and_risks: passed("Local writes only"),
    },
    verification: {
      tests_and_regressions: passed("Regression reproduced before fix"),
      current_evidence_and_limits: passed("Native checks passed locally"),
      documentation: passed("Example matches output"),
      consent_and_decisions: passed("No external effects"),
    },
  };
}

describe.each([unitReview, finalReview])("%s unified verdict", (nodeId) => {
  const valid = passingReview(nodeId);
  const unit = nodeId === unitReview;
  test("requires the current verdict, disposition and applicable definition of done", () => {
    expect(accepts(nodeId, valid)).toBe(true);
    for (const key of [
      "review_reason",
      ...(unit ? ["approval_required", "unit_result_summary"] : ["review_file", "gaps_count"]),
    ])
      expect(accepts(nodeId, without(valid, key))).toBe(false);
    expect(
      accepts(nodeId, {
        ...valid,
        coverage: {
          ...valid.coverage,
          [unit ? "unit_dod" : "overall_dod"]: { status: "not_applicable", basis: "Skipped" },
        },
      }),
    ).toBe(false);
    expect(accepts(nodeId, { ...valid, review_reason: "local" })).toBe(false);
    expect(accepts(nodeId, { ...valid, review_outcome: "replan" })).toBe(false);
  });
  test.each(["coverage", "architecture", "verification"] as const)(
    "rejects incomplete, blank and failed %s on pass",
    (group) => {
      expect(accepts(nodeId, without(valid, group))).toBe(false);
      const fields = valid[group];
      for (const name of Object.keys(fields)) {
        expect(accepts(nodeId, { ...valid, [group]: without(fields, name) })).toBe(false);
        for (const invalid of [
          { status: "pass" },
          { status: "pass", basis: "  " },
          { status: "fail", basis: "Missing proof" },
          { basis: "No verdict" },
        ]) {
          expect(accepts(nodeId, { ...valid, [group]: { ...fields, [name]: invalid } })).toBe(
            false,
          );
        }
      }
    },
  );
  test.each(["local", "evidence", "systemic_repair", "redesign", "correction", "replan"])(
    "requires the disposition for %s and an actual failure",
    (reason) => {
      const revise = ["redesign", "correction", "replan"].includes(reason);
      const returned = {
        ...(unit
          ? without(without(valid, "approval_required"), "unit_result_summary")
          : { ...valid, gaps_count: 1 }),
        review_outcome: revise ? "revise" : "repair",
        review_reason: reason,
        ...(unit && revise ? { blocker_summary: "The export contract changed" } : {}),
        verification: {
          ...valid.verification,
          documentation: { status: "fail", basis: "Outdated example" },
        },
      };
      expect(accepts(nodeId, returned)).toBe(true);
      expect(accepts(nodeId, { ...returned, verification: valid.verification })).toBe(false);
      expect(accepts(nodeId, { ...returned, review_outcome: revise ? "repair" : "revise" })).toBe(
        false,
      );
      const inconsistent = unit
        ? revise
          ? without(returned, "blocker_summary")
          : { ...returned, blocker_summary: "Stale reason" }
        : { ...returned, gaps_count: 0 };
      expect(accepts(nodeId, inconsistent)).toBe(false);
      expect(accepts(nodeId, { ...returned, approval_required: true })).toBe(false);
    },
  );
});

test("plan activation and completion cannot restore superseded routing inputs", () => {
  for (const [node, chosen, obsolete] of [
    ["activate-reviewed-plan", { current_step_index: 1 }, { vcs_commits_authorized: true }],
    ["complete-plan-unit", { completion_outcome: "ready" }, { mutation_scope: "product" }],
  ] as const) {
    const valid = answer(node, chosen);
    expect(accepts(node, valid)).toBe(true);
    expect(accepts(node, { ...valid, ...obsolete })).toBe(false);
  }
});

test.each([true, false, null])(
  "a passing unit with approval_required=%s needs its own summary",
  (approval_required) => {
    const complete = { ...passingReview(unitReview), approval_required };
    expect(accepts(unitReview, complete)).toBe(true);
    expect(accepts(unitReview, without(complete, "unit_result_summary"))).toBe(false);
  },
);

test("final acceptance cannot retain outstanding gaps", () => {
  expect(accepts(finalReview, { ...passingReview(finalReview), gaps_count: 1 })).toBe(false);
});
