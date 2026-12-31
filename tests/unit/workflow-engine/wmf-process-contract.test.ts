/**
 * Check the authoring references as delivered to the workspace and the directives
 * that point designers, builders and reviewers at those references.
 */

import { beforeAll, describe, expect, test } from "@jest/globals";
import {
  deriveProcess,
  renderMaterializeFiles,
  type MaterializeNode,
  type ProcessDiagnosticCode,
} from "@mcp-moira/workflow-engine";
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
  // Authors need the action that prevents each diagnostic, even without a code glossary.
  const rules = {
    "unowned-node":
      /Each primary graph node[^.]*including routing, notices and terminals[^.]*sets `progressNodeId`/u,
    "unknown-block": /`progress.nodes`.*`add-block`[^.]*`set-block <node> <block>`/u,
    "empty-block": /each block[^.]*`content\.summary` and at least one node/u,
    "empty-description": /each block[^.]*plain-language `content\.summary`/u,
    "unlabeled-edge":
      /each boundary edge and internal return[^.]*`connectionLabels` like `connections`/u,
    "unexplained-cycle":
      /returns within a block or to an earlier block[^.]*"cycle":\{"cause":.*?"exit":/u,
    "outcome-duplicate": /each `\{\{progress_\*_outcome\}\}` template on one block/u,
    "outcome-unowned":
      /one block containing a node that writes the variable through `globalInputs`/u,
    "unconnected-block": /except the start block needs a transition to or from another block/u,
    "no-start":
      /Without a start node[^.]*`derive` reports `no-start`[^.]*cannot detect internal returns/u,
  } satisfies Record<ProcessDiagnosticCode, RegExp>;

  test("WMF itself satisfies the block rules before completion", () => {
    expect(guide("progress")).toMatch(/Inspect `derive`[^.]*diagnostics/u);
    expect(deriveProcess(wmf)?.diagnostics).toEqual([]);
  });

  test.each(Object.entries(rules))(
    "the process view gives authoring guidance for %s",
    (_, rule) => {
      const view = guide("progress").split("## The process view")[1].split("## ")[0];
      expect(view.replace(/\s+/gu, " ")).toMatch(rule);
    },
  );

  test.each([
    "set-block",
    "add-block",
    "edit-block",
    "set-label",
    "clear-label",
    "derive",
    "repeated",
    "skipped",
    "routeRecorded: false",
    "Resolve diagnostics before completing",
    "process order in `progress.nodes` (maximum 18)",
    "`connections.default` on a block must reference an existing block",
    "does not set display order",
    "Unvisited blocks before the furthest visited block",
    "are skipped, later ones pending",
    "Routing alone counts as work only in a routing-only block",
  ])("the materialised progress reference states %s", (fact) => {
    expect(guide("progress").replace(/\s+/gu, " ")).toContain(fact);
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
    expect(patterns).toMatch(/deciding node\.[^.]*`cases` for\s+exceptions/u);
    expect(antipatterns).toMatch(
      /preceding answer[^.]*put `cases` and local\s+`expressions` on the deciding node/u,
    );
  });

  test("bind tracked items or counts without requiring an execution plan", () => {
    const list = guide("progress")
      .split("## What the list means")[1]
      .split("## ")[0]
      .replace(/\s+/gu, " ");
    expect(list).toMatch(/tracks items or counts, bind[^.]*edit-block <id> --list/u);
    expect(list).toContain("--list none");
    for (const field of ["items", "title", "current", "done", "total", "indexBase"]) {
      expect(list).toContain(`\`${field}\``);
    }
    expect(list).toContain("Paths start at a declared global or node");
    expect(list).toContain("title requires items");
    expect(list).toContain("Current and total alone can show progress");
    expect(list).toContain("A repeated decision needs no list");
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

  test("the repair owner chooses the earliest affected check after editing", () => {
    const repair = guide("review-repair").replace(/\s+/gu, " ");
    expect(repair).toMatch(/return to the earliest check[^.]*correction could invalidate/u);
    expect(repair).toContain("repair owner assesses reach after editing");
    expect(repair).toMatch(/initial estimate[^.]*severity[^.]*cannot establish that reach/u);
    expect(repair).toContain("single return when the same checks apply");
    expect(repair).not.toContain("A condition placed after that node");
  });

  test.each([
    ["fix-light-review-findings", "escalate"],
    ["fix-create-design", "reassess"],
    ["fix-edit-plan", "reassess"],
    ["fix-quality-issues", "reassess"],
  ])("%s routes on its own required repair outcome", (id, escalation) => {
    const node = wmf.nodes.find((candidate) => candidate.id === id);
    expect(node).toMatchObject({
      inputSchema: {
        required: expect.arrayContaining(["repair_outcome"]),
        properties: {
          repair_outcome: {
            enum: expect.arrayContaining(["changed", "not_reproduced", escalation]),
          },
        },
      },
      cases: expect.arrayContaining([
        expect.objectContaining({
          when: expect.objectContaining({ left: { contextPath: `${id}.repair_outcome` } }),
        }),
      ]),
    });
  });

  test("the quality gate names the references that define scaffolding instead of restating them", () => {
    expect(directive("review-workflow-quality")).toContain(
      "{{workspace_path}}/reference/antipatterns.md → Avoidable routing scaffolding",
    );
  });
});

describe("Resumable work within one assignment", () => {
  test("delegation leaves execution mechanics to Moira and checks the actual result", () => {
    const handoff = guide("programs").split("## Separate assignments")[1].split("\n## ")[0];
    expect(handoff).toContain("Start the selected child workflow with its assignment.");
    expect(handoff).toContain("checks the actual result against the current assignment");
    expect(handoff).not.toMatch(
      /parentExecutionId|startAttemptId|execution_context|expected_id|observed_id/u,
    );
  });

  test.each(["checklist", "approval-gate", "do-check-redo"])(
    "%s uses the task without requiring the runtime protocol",
    (name) => {
      const source = references.get(`reference/templates/${name}.json`)!;
      expect(JSON.parse(source).nodes.length).toBeGreaterThan(2);
      expect(source).not.toMatch(
        /expectedTaskIdentityRevision|metadataOnly|startAttemptId|parentExecutionId/u,
      );
      expect(source).toContain("findings.md");
    },
  );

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
    expect(review).toMatch(/Return a bounded correction[^.]*critic who raised the finding/u);
    expect(review).toContain("intervening changes across handoffs and pauses");
    expect(review).toContain("Check the cumulative change");
    expect(review).toMatch(/Return new contrary evidence on unchanged work to that critic/u);
    expect(review).toMatch(/new fact distinguishes the competing accounts/u);
    expect(review).toContain("Withdraw only refuted findings");
    expect(review).toMatch(
      /fresh independent critic[^.]*full applicable scope if the basis changed/u,
    );
    expect(review).toMatch(/new judgment of the whole apply Check the original assignment/u);
    expect(review).toMatch(
      /examine the result before consulting[^.]*previous findings or verdicts/u,
    );
    expect(review).toMatch(/Split disclosure only when[^.]*bias the observation/u);
    expect(review).not.toContain(
      "one fresh independent critic for each review, including a return",
    );
  });

  test.each(["review-workflow-minimum", "review-workflow-design", "review-workflow-quality"])(
    "%s requires a fresh review and returns bounded changes to the finding author",
    (id) => {
      const text = directive(id);
      expect(text).toContain(
        "{{workspace_path}}/reference/review.md → Check the original assignment and Checking a correction",
      );
      expect(text).toMatch(
        /bounded correction or new counterevidence[^.]*return to the finding author[^.]*full affected delta/u,
      );
      const restart = text.match(/Restore fresh full review if [^.]*/u)?.[0];
      for (const reason of [
        "basis changed",
        "reach is uncertain",
        "context or independence is lost",
        "critic is unavailable",
        "either side requests it",
      ]) {
        expect(restart).toContain(reason);
      }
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
      expect(text).toMatch(
        /“Response fields and file paths” in `artifacts\.md`|artifacts\.md → Response fields and file paths/u,
      );
    }
    const body = guide("artifacts").split(`### ${section}\n`)[1].split("\n### ")[0];
    const fields = body.replace(/\s+/gu, " ");
    expect(fields).toMatch(/Keep a field when[^.]*or captures a necessary observation/u);
    expect(fields).toContain("Ask for the observed value");
    expect(fields).toMatch(/“checked” flag cannot show[^.]*original value intact/u);
    expect(fields).toContain("resolvable path with its base, edition and access limits");
    expect(fields).toMatch(
      /recipient opens the actual source and checks it against the assignment/u,
    );
  });

  test.each(["review-workflow-minimum", "review-workflow-design", "review-workflow-quality"])(
    "%s directs the independent reviewer to the review and artifact guides",
    (id) => {
      const text = directive(id);
      expect(text).toContain("{{workspace_path}}/reference/review.md");
      expect(text).toContain("{{workspace_path}}/reference/artifacts.md");
      expect(text).toContain("one independent assignment by default");
      expect(text).toMatch(/original request, current terms and fixed subject together/u);
      expect(text).toMatch(/Separate exchanges only when[^.]*bias the observation/u);
      expect(text).toContain("judge before weighing prior conclusions");
      expect(text).toContain("Hold for missing access or independence");
      expect(text).toMatch(/reachable example or reliable evidence before demanding a fix/u);
      expect(text).not.toContain("wait for expectations");
    },
  );
});
