/**
 * Check the authoring references as delivered to the workspace and the directives
 * that point designers, builders and reviewers at those references.
 */

import { beforeAll, describe, expect, test } from "@jest/globals";
import { renderMaterializeFiles, type MaterializeNode } from "@mcp-moira/workflow-engine";
import { systemCatalogGraph } from "../../helpers/catalog-graphs.js";

const wmf = systemCatalogGraph("workflow-management-flow", "public");
const references = new Map<string, string>();
beforeAll(async () => {
  const bootstrap = wmf.nodes.find(
    (node) => node.id === "materialize-workspace-bootstrap",
  ) as MaterializeNode;
  const files = await renderMaterializeFiles(bootstrap, wmf.variableRegistry ?? {}, {
    executionId: "wmf-process",
    workflowId: wmf.id ?? "workflow-management-flow",
    userId: "author",
    variables: { workspace_path: "./moira-ws/authoring" },
    nodeStates: {},
  });
  for (const file of files) references.set(file.path, file.content.toString());
});

const guide = (name: string): string => {
  const text = references.get(`reference/${name}.md`);
  if (!text) throw new Error(`Missing authoring guide: ${name}`);
  return text;
};

const directive = (id: string): string =>
  (wmf.nodes.find((node) => node.id === id) as { directive: string }).directive;

describe("Workflow Management Flow carries the process block contract", () => {
  test.each([
    "progressNodeId",
    "content.summary",
    "connectionLabels",
    "cycle",
    "unowned-node",
    "unknown-block",
    "empty-block",
    "empty-description",
    "unlabeled-edge",
    "unexplained-cycle",
    "outcome-duplicate",
    "outcome-unowned",
    "unconnected-block",
    "**Every block is connected.**",
    "set-block",
    "add-block",
    "edit-block",
    "set-label",
    "clear-label",
    "derive",
    "repeated",
    "skipped",
    "routeRecorded: false",
    // Derivation, frontier, routing and legacy connection facts belong to the same reference.
    "`no-start`, which only\n`derive` reports",
    "before the furthest visited block in process order",
    "routing nodes alone",
    "`progress.nodes[].connections.default`, is still\n  accepted",
    "`maxItems`, 18 today",
  ])("the materialised progress reference states %s", (fact) => {
    expect(guide("progress")).toContain(fact);
  });

  test("the progress reference no longer describes the retired model", () => {
    for (const retired of ["milestone", "display connection", "observable waiting node"]) {
      expect(guide("progress").toLowerCase()).not.toContain(retired);
    }
  });

  test.each([
    ["design-workflow-structure", "process view"],
    ["create-edit-plan", "process view"],
    ["review-workflow-design", "process view"],
    ["review-workflow-quality", "derive"],
    ["create-workflow-json", "derive"],
    ["apply-workflow-changes", "derive"],
  ])("%s demands the contract and points at the reference", (id, marker) => {
    const text = directive(id);
    expect(text).toContain(marker);
    expect(text).toContain("{{workspace_path}}/reference/progress.md → The process view");
  });

  test("the quality repair step completes a process-view repair only with derive clean", () => {
    expect(directive("fix-quality-issues")).toContain(
      "run the CLI `derive` on the changed artifact: the repair completes only when it reports no diagnostic",
    );
  });

  test("the design repair owners read the reference when a finding concerns the process view", () => {
    for (const id of ["fix-create-design", "fix-edit-plan"]) {
      expect(directive(id)).toContain("{{workspace_path}}/reference/design.md");
      expect(directive(id)).toContain("Apply the relevant authoring rules");
      expect(guide("design")).toContain(
        "Stages or visible progress | `progress.md` → The process view",
      );
    }
  });
});

describe("Workflow Management Flow prefers routing on the deciding node", () => {
  test("the engine reference states the current routing contract and none of the retired one", () => {
    const engine = guide("engine").replace(/\s+/gu, " ");
    for (const fact of [
      "`cases: [{ when, output }]`",
      "required `default`",
      "routes on its own validated answer",
      "`unreachable-output`",
      "`metadata.schemaVersion`",
      // Severities exactly as the validator emits them.
      "rejects cases that name absent connections or the reserved control outputs `error` and `timeout`",
      "warns on redundant cases selecting `default` on a condition or `success` on a directive",
    ]) {
      expect(engine).toContain(fact);
    }
    for (const retired of ["only `true`/`false`", "input-retry-exhaustion", "maxRetries"]) {
      expect(engine).not.toContain(retired);
    }
  });

  test("the design reference carries the preference as an outcome with its reason and the rule for a separate node", () => {
    const design = guide("design");
    expect(design).toContain("### Decide on the node that has the evidence");
    expect(design).toContain("put `cases` on that node");
    expect(design).toMatch(/avoids an extra\s+hop or a stale copy/u);
    expect(design).toMatch(/Keep a separate condition or expression for a\s+shared decision/u);
  });

  test("the patterns and antipatterns references name routing on the answer and avoidable routing scaffolding", () => {
    const patterns = guide("patterns");
    const antipatterns = guide("antipatterns");
    expect(patterns).toContain("### Routing on the answer");
    expect(antipatterns).toContain("### Avoidable routing scaffolding");
    expect(antipatterns).toMatch(/deciding node carries the `cases`\s+\(and the `expressions`\)/u);
  });

  test("the progress reference states the list binding as an outcome with its reason", () => {
    const reference = guide("progress");
    expect(reference).toContain("**A block that works through a list binds it.**");
    expect(reference).toContain("`list: { items?, title?, current?, done?, total?, indexBase? }`");
    expect(reference).toContain("edit-block <id> --list");
    expect(reference).toContain("Nothing in the binding names a plan or a checklist");
  });

  test.each([
    ["design-workflow-structure", "Decide on the node that has the evidence"],
    ["create-edit-plan", "Decide on the node that has the evidence"],
    ["create-workflow-json", "cases and folded expressions on deciding nodes"],
    ["apply-workflow-changes", "cases and folded expressions on deciding nodes"],
    ["review-workflow-design", "Decide on the node that has the evidence"],
    ["review-workflow-quality", "Decide on the node that has the evidence"],
  ])("%s demands the routing shape", (id, marker) => {
    expect(directive(id)).toContain(marker);
  });

  test("design covers working lists and the build and quality gates require list bindings", () => {
    for (const id of ["design-workflow-structure", "create-edit-plan", "review-workflow-design"]) {
      expect(directive(id)).toMatch(/progress\.md → The process view.*order.*lists/u);
    }
    for (const id of [
      "create-workflow-json",
      "apply-workflow-changes",
      "review-workflow-quality",
    ]) {
      expect(directive(id)).toMatch(/Bind working lists|Block diagnostics, unbound working lists/u);
    }
  });

  test("the review-repair reference routes a repair's reach on the node that gives the answer", () => {
    const reviewRepair = guide("review-repair");
    expect(reviewRepair).toContain("a required enum on the repair node");
    expect(reviewRepair).toContain("Route on the current answer.");
    expect(reviewRepair).not.toContain("A condition placed after that node");
  });

  test("the quality gate names the references that define scaffolding instead of restating them", () => {
    expect(directive("review-workflow-quality")).toContain(
      "{{workspace_path}}/reference/antipatterns.md → Avoidable routing scaffolding",
    );
  });
});

describe("Resumable work within one assignment", () => {
  test("full reviews can follow the handoff reference even without a delegated program", () => {
    const heading = "Work that exceeds one context";
    expect(guide("programs")).toContain(`## ${heading}`);
    for (const role of ["review-workflow-design", "review-workflow-quality"]) {
      expect(directive(role)).toContain(`programs.md → ${heading}`);
    }
  });

  test.each([
    "gather-workflow-requirements",
    "gather-edit-requirements",
    "design-workflow-structure",
    "create-edit-plan",
    "create-workflow-json",
    "apply-workflow-changes",
    "review-workflow-minimum",
    "fix-quality-issues",
    "revise-edit-requirements",
  ])("%s covers large investigations even without delegated work", (id) => {
    const text = directive(id);
    expect(text).toMatch(
      /\{\{workspace_path\}\}\/reference\/(?:programs\.md → Work that exceeds one context|design\.md → [^\n]*Apply the relevant authoring rules)/u,
    );
    expect(guide("design")).toContain("In `programs.md` use Work that exceeds one context");
  });
});

describe("Review after correction or counterevidence", () => {
  test("the delivered policy distinguishes a bounded return, a dispute and a fresh assessment", () => {
    const review = guide("review").replace(/\s+/gu, " ");
    expect(review).toContain("## Checking a correction");
    expect(review).toContain(
      "return to the critic who raised the finding if the impact is demonstrably bounded",
    );
    expect(review).toContain("cumulative change since the edition they examined");
    expect(review).toContain(
      "For an objection on unchanged work, give that critic the disputed premise and new discriminating evidence",
    );
    expect(review).toContain("Restart Check the original assignment from the first exchange");
    expect(review).toContain("Withhold previous conclusions, replies and findings until the third");
    expect(review).not.toContain(
      "one fresh independent critic for each review, including a return",
    );
  });

  test.each(["review-workflow-minimum", "review-workflow-design", "review-workflow-quality"])(
    "%s stages a fresh review and returns bounded changes to the finding author",
    (id) => {
      const text = directive(id);
      expect(text).toContain(
        "{{workspace_path}}/reference/review.md → Check the original assignment and Checking a correction",
      );
      expect(text).toContain(
        "On a bounded correction or new counterevidence return to the finding author with the full affected delta",
      );
      expect(text).toContain(
        "Restore fresh full review if the basis changed, reach is uncertain, context or independence is lost, the critic is unavailable or either side requests it",
      );
    },
  );

  test.each([
    "fix-light-review-findings",
    "fix-create-design",
    "fix-edit-plan",
    "fix-quality-issues",
  ])("%s uses the same policy for returns", (id) => {
    expect(directive(id)).toContain(
      "{{workspace_path}}/reference/review.md → Checking a correction",
    );
  });
});

describe("Response fields in design, review and repair", () => {
  test("each role points to the same delivered section for fields without a downstream reader", () => {
    const section = "Response fields and file paths";
    expect(guide("design")).toContain(`\`artifacts.md\` → ${section}`);
    for (const topic of ["antipatterns", "review", "review-repair"]) {
      const text = guide(topic).replace(/\s+/gu, " ");
      expect(text).toContain(`“${section}” in \`artifacts.md\``);
    }
    const body = guide("artifacts").split(`### ${section}\n`)[1].split("\n### ")[0];
    expect(body).toMatch(/record the observation.*no later node reads the field/su);
    expect(body).toMatch(/recipient to open the file and check/su);
  });

  test.each(["review-workflow-minimum", "review-workflow-design", "review-workflow-quality"])(
    "%s directs the independent reviewer to the review and artifact guides",
    (id) => {
      const text = directive(id);
      expect(text).toContain("{{workspace_path}}/reference/");
      expect(text).toContain("review.md");
      expect(text).toContain("artifacts.md");
      expect(text).toContain(
        "For a fresh independent review wait for expectations, then investigation of the fixed subject, before sharing reports",
      );
    },
  );
});
