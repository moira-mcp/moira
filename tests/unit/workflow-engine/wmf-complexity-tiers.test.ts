/**
 * The Workflow Management Flow teaches a workflow at the complexity it needs. The knowledge is
 * checked the way the agent receives it — the files WMF's bootstrap materializes, rendered through
 * the template processor — not the registry defaults they come from: the conversation reference
 * both requirements owners read, the starting templates (each a valid workflow as delivered), and
 * the tier-specific guides for design and review, and the shared reporting instructions.
 */

import { describe, expect, test } from "@jest/globals";
import {
  GraphTemplateProcessor,
  GraphValidator,
  inlineGlobalInputs,
  renderMaterializeFiles,
  selectOutput,
  type AgentDirectiveNode,
  type ExecutionContext,
  type MaterializeNode,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import AjvModule from "ajv";
import {
  SchemaValidator,
  registerWorkflowSchemaKeywords,
} from "../../../packages/workflow-engine/src/utils/schema-validator.js";
import { systemCatalogGraph } from "../../helpers/catalog-graphs.js";

const wmf = systemCatalogGraph("workflow-management-flow", "public");
const directive = (id: string): string =>
  (wmf.nodes.find((node) => node.id === id) as { directive: string }).directive;

const render = (id: string, variables: Record<string, unknown>): string =>
  new GraphTemplateProcessor().processDirective(directive(id), {
    executionId: "wmf-tier-check",
    workflowId: wmf.id ?? "workflow-management-flow",
    userId: "tier-check",
    variables: { workspace_path: "./moira-ws/tier-check", ...variables },
    nodeStates: {},
  });

async function materialized(): Promise<Map<string, string>> {
  const node = wmf.nodes.find(
    (candidate) => candidate.id === "materialize-workspace-bootstrap",
  ) as MaterializeNode;
  const context: ExecutionContext = {
    executionId: "wmf-tier-check",
    workflowId: wmf.id ?? "workflow-management-flow",
    userId: "tier-check",
    variables: { workspace_path: "./moira-ws/tier-check" },
    nodeStates: {},
  };
  const files = await renderMaterializeFiles(node, wmf.variableRegistry ?? {}, context);
  return new Map(files.map((file) => [file.path, file.content.toString()]));
}

/** Entry titles (`### …`) under each `## <Tier> tier` section of a catalogue. */
function tierSections(text: string): Record<string, string[]> {
  const sections: Record<string, string[]> = {};
  let current: string | null = null;
  for (const line of text.split("\n")) {
    const tier = /^## (Simple|Standard|Complex) tier$/.exec(line);
    if (tier) {
      current = tier[1].toLowerCase();
      sections[current] = [];
    } else if (line.startsWith("### ")) {
      expect(current).not.toBeNull();
      sections[current!].push(line.slice(4).trim());
    }
  }
  return sections;
}

describe("the conversation reference", () => {
  test("is materialized and read by both requirements owners", async () => {
    const files = await materialized();
    expect(files.has("reference/conversation.md")).toBe(true);
    for (const owner of ["gather-workflow-requirements", "gather-edit-requirements"]) {
      expect(directive(owner)).toContain("{{workspace_path}}/reference/conversation.md");
      expect(directive(owner)).toContain("Record the owner's words");
      expect(directive(owner)).not.toContain("Correct obvious typos and grammar");
    }
  });

  test("asks about the goal and success, frames the cost plainly and says a process can be improved later", async () => {
    const files = await materialized();
    const conversation = files.get("reference/conversation.md")!.replace(/\s+/gu, " ");
    expect(conversation).toContain("## Ask about the goal and about success");
    expect(conversation).toMatch(/Identify the recipient.*decision.*what would show success/u);
    expect(conversation).toMatch(/draft.*delivery still requires receipt/u);
    expect(conversation).toMatch(/Translate.*steps and routes yourself/u);
    expect(conversation).toMatch(/Explain the costs and protections.*applicable levels/u);
    expect(conversation).toMatch(/simple workflow can require the full path/u);
    expect(conversation).toMatch(/local edit.*complex workflow keeps its level/u);
    expect(conversation).toMatch(
      /Reuse observations.*basis holds.*wording change.*preserves meaning/u,
    );
    expect(conversation).toMatch(/Expand for architectural consequences or uncertain impact/u);
    expect(conversation).toContain("Honor a clear, applicable choice once");
    expect(conversation).toMatch(/Preserve meaning.*negation.*conditions and exceptions/u);
    expect(conversation).toMatch(/Preserve who decided.*limits of consent/u);
    expect(conversation).toContain("Never present edited wording as a quotation");
    expect(conversation).toMatch(
      /interactive run, propose the level in plain words.*confirm or change/u,
    );
    expect(conversation).toMatch(/autonomous run, decide it yourself.*write down why/u);
    const design = files.get("reference/design.md")!.replace(/\s+/gu, " ");
    expect(design).toMatch(/distinguish success from a plausible wrong result/u);
  });
});

describe("Guidance available at the decision", () => {
  test("direct work and returns use the same delivered topics as full authoring", async () => {
    const files = await materialized();
    const topic = (file: string, heading: string) => {
      const path = `reference/${file}.md`;
      expect(files.get(path)?.split("\n")).toContain(heading);
      return `./moira-ws/tier-check/${path} → ${heading.replace(/^#+ /u, "")}`;
    };
    const terms = topic("conversation", "## Requirements that apply across the work");
    const authoring = topic("design", "### Apply the rules in the resulting workflow");
    const findings = topic("review-repair", "### Findings across the run");
    const closure = topic("reporting", "## Remaining suggestions");
    for (const action_type of ["create", "edit"]) {
      const simple = { action_type, complexity_tier: "simple" };
      const full = { action_type, complexity_tier: "complex" };
      const build = action_type === "create" ? "create-workflow-json" : "apply-workflow-changes";
      expect(render(`revise-${action_type}-requirements`, simple)).toContain(terms);
      for (const context of [simple, full]) {
        expect(render(build, context)).toContain(authoring);
        expect(render(build, context)).toContain(findings);
        expect(render("ask-upload", context)).toContain(closure);
      }
      expect(render("review-workflow-minimum", simple)).toContain(findings);
      expect(render("fix-light-review-findings", simple)).toContain(findings);
      expect(render("review-workflow-design", full)).toContain(findings);
      expect(render("review-workflow-quality", full)).toContain(findings);
      expect(render("user-final-review", full)).toContain(findings);
    }
    // Each of these decisions can end the run without another agent turn.
    for (const id of [
      "save-workflow-to-target",
      "handle-upload-error",
      "reconcile-upload",
      "sync-local-file",
    ]) {
      expect(render(id, { action_type: "edit" })).toContain(closure);
    }
  });
});

describe("the starting templates", () => {
  test("a retry keeps the finding with the worker and gives the lead the revised subject", async () => {
    const files = await materialized();
    const template: WorkflowGraph = JSON.parse(
      files.get("reference/templates/do-check-redo.json")!,
    );
    const renderVisit = (id: string) => {
      const node = template.nodes.find((candidate) => candidate.id === id) as AgentDirectiveNode;
      return new GraphTemplateProcessor().processDirective(node.directive, {
        executionId: "revision",
        workflowId: "redo",
        userId: "author",
        variables: {
          "check-work": { verdict: "redo", findings: "review/previous" },
          "do-work": { result: "edition/revised" },
        },
        nodeStates: {},
      });
    };

    expect(renderVisit("do-work")).toContain("review/previous");
    const handoff = renderVisit("check-work");
    expect(handoff).toContain("edition/revised");
    expect(handoff).not.toContain("review/previous");
    expect(handoff).toMatch(
      /fresh reviewer.*original terms.*criteria.*fixed edition in one assignment/u,
    );
    expect(handoff).toMatch(/Keep prior conclusions and replies out of.*initial assessment/u);
    expect(handoff).toMatch(/Stage access only when.*would bias/u);
    expect(handoff).toMatch(/Return a bounded fix.*reviewer who raised the issue/u);
    expect(handoff).toMatch(/Check all intervening changes.*affected uses.*regressions/u);
    expect(handoff).toMatch(/changed premises.*uncertain impact.*obtain a fresh full review/u);
    expect(handoff).toMatch(
      /redo only for a defect.*real interface.*safe reproduction.*reliable evidence/u,
    );
    expect(handoff).toContain("Hold if there is no basis for another attempt");
    expect(handoff).not.toContain("Require fresh review after correction");
  });

  test("the conversation recommends exactly the templates the bootstrap delivers", async () => {
    const files = await materialized();
    const conversation = files.get("reference/conversation.md")!;
    const delivered = [...files.keys()]
      .filter((path) => path.startsWith("reference/templates/"))
      .map((path) => path.slice("reference/templates/".length));
    expect(delivered.sort()).toEqual([
      "approval-gate.json",
      "checklist.json",
      "do-check-redo.json",
    ]);
    for (const name of delivered) expect(conversation).toContain(`(\`${name}\`)`);
  });

  test.each(["checklist", "do-check-redo", "approval-gate"])(
    "reference/templates/%s.json is a valid workflow as the agent receives it",
    async (name) => {
      const delivered = (await materialized()).get(`reference/templates/${name}.json`);
      expect(delivered).toBeDefined();
      const result = await new GraphValidator().validateUnified(JSON.parse(delivered!));
      expect(result.issues.filter((issue) => issue.severity === "error")).toEqual([]);
    },
  );
});

describe("the catalogues split by tier", () => {
  test("each pattern and antipattern belongs to one tier across all delivered topics", async () => {
    const files = await materialized();
    const patterns = tierSections(files.get("reference/patterns.md")!);
    expect(Object.keys(patterns)).toEqual(["simple", "standard", "complex"]);
    const titles = Object.values(patterns).flat();
    expect(titles).toHaveLength(6);
    expect(new Set(titles).size).toBe(titles.length);
    expect(patterns.simple).toEqual(
      expect.arrayContaining([
        "Straight-line default",
        "Routing on the answer",
        "Verifiable completion conditions",
        "Questions that explain and argue",
      ]),
    );
    const topics = [
      ["antipatterns", "simple"],
      ["state", "standard"],
      ["handoffs", "standard"],
      ["evidence", "complex"],
    ];
    const entries = topics.flatMap(([name, tier]) => {
      const sections = tierSections(files.get(`reference/${name}.md`)!);
      expect(Object.keys(sections)).toEqual([tier]);
      return sections[tier];
    });
    expect(entries).toHaveLength(54);
    expect(new Set(entries).size).toBe(entries.length);
  });

  test("simple work excludes the repair, replan and validation machinery of higher tiers", async () => {
    const files = await materialized();
    const simple = tierSections(files.get("reference/antipatterns.md")!).simple;
    expect(simple).toEqual(
      expect.arrayContaining([
        "State without a consumer",
        "Decorative flags, statuses, result codes, and evidence",
        "Unauthorized side effects",
        "A bare question or an unargued proposal",
        "Reconstructing routine work from history",
        "Requirements that disappear after the first item",
        "Paperwork and shortcuts",
      ]),
    );
    const state = tierSections(files.get("reference/state.md")!).standard;
    const handoffs = tierSections(files.get("reference/handoffs.md")!).standard;
    expect(handoffs).toContain("Losing the reason for an amendment");
    const evidence = tierSections(files.get("reference/evidence.md")!).complex;
    expect(state).toEqual(
      expect.arrayContaining([
        "Review-loop algebra",
        "Unchanged or unbounded repetition",
        "Mixed validation and repair",
        "Mechanical validation over the validator",
      ]),
    );
    expect(evidence).toEqual(
      expect.arrayContaining([
        "Repair before diagnosis",
        "Validator nesting",
        "Validation-only drift",
        "Non-discriminating evidence",
        "Evidence modality mismatch",
        "Changed bytes without changed knowledge",
        "Review that expands without a decision",
      ]),
    );
  });
});

/** The downstream outcomes an escalation resets, because the build and delivery are redone. */
const RESETS = { progress_build_outcome: "Pending", progress_delivery_outcome: "Pending" };

/** Validates an answer against the schema the engine actually applies to the node. */
function acceptsAnswer(nodeId: string, answer: Record<string, unknown>): boolean {
  const node = wmf.nodes.find((candidate) => candidate.id === nodeId)!;
  const schema = (inlineGlobalInputs(node, wmf.variableRegistry) as AgentDirectiveNode)
    .inputSchema as Record<string, unknown>;
  return SchemaValidator.validate(answer, schema).isValid;
}

describe("Reopening prerequisites before a direct build", () => {
  test.each([
    ["revise-create-requirements", {}],
    ["refine-structure", {}],
    ["revise-edit-requirements", { additional_edit_scope: "none" }],
    ["revise-edit-plan", { additional_edit_scope: "none" }],
    ["teleport-revise-process", { additional_edit_scope: "none" }],
    ["reassess-design-contract", { additional_edit_scope: "none" }],
  ])("%s can reopen the level without inventing a plan or claiming progress", (id, scope) => {
    const reopen = {
      ...scope,
      revision_base: "requirements",
      planned_changes: [],
      progress_requirements_outcome: "Added interacting review loops",
    };
    expect(acceptsAnswer(id, reopen)).toBe(true);
    expect(acceptsAnswer(id, { ...reopen, progress_build_outcome: "Built" })).toBe(false);
    expect(acceptsAnswer(id, { ...reopen, light_repair_pending: "" })).toBe(false);
    expect(acceptsAnswer(id, { ...reopen, progress_design_outcome: "Revised" })).toBe(false);
  });

  test.each(["gather-workflow-requirements", "gather-edit-requirements"])(
    "%s retires a stale reason when the level is reconsidered",
    (id) => {
      const node = wmf.nodes.find((candidate) => candidate.id === id) as AgentDirectiveNode;
      expect(node.expressions).toContain('escalation_reason = ""');
      expect(node.directive).toContain("actual reason for the current level");
    },
  );

  test("source preparation clears the previous audit and escalation without caller input", () => {
    const id = "prepare-edit-workflow";
    const source = {
      workflow_artifact_path: "./moira-ws/tier-check/workflow.json",
      local_workflow_path: "",
      progress_source_outcome: "Verified source",
    };
    expect(acceptsAnswer(id, source)).toBe(true);
    expect(acceptsAnswer(id, { ...source, escalation_reason: "" })).toBe(false);
    const node = wmf.nodes.find((candidate) => candidate.id === id) as AgentDirectiveNode;
    expect(node.expressions).toEqual(
      expect.arrayContaining([
        'escalation_reason = ""',
        'additional_edit_scope = "none"',
        "audit_predecided = false",
        "planned_done = 0",
        "planned_changes = []",
      ]),
    );
  });
});

describe("the level only rises during a create run", () => {
  test("the requirements owner sets any level", () => {
    for (const complexity_tier of ["simple", "standard", "complex"]) {
      expect(
        acceptsAnswer("gather-workflow-requirements", {
          complexity_tier,
          progress_requirements_outcome: "Requirements captured",
          ...(complexity_tier === "simple"
            ? { planned_changes: [{ title: "Collect the items" }] }
            : {}),
        }),
      ).toBe(true);
    }
  });

  test.each([
    ["review-workflow-minimum", "light_review_outcome"],
    ["fix-light-review-findings", "repair_outcome"],
  ])(
    "%s, reached only on simple, raises to standard or complex and never answers simple",
    (id, outcome) => {
      const escalate = (complexity_tier: string) => ({
        [outcome]: "escalate",
        ...(id === "fix-light-review-findings" ? { light_repair_pending: "" } : {}),
        complexity_tier,
        escalation_reason: "It needs a review-and-redo loop",
        progress_review_outcome: "Level raised",
      });
      const standard = { ...escalate("standard"), audit_predecided: false };
      expect(acceptsAnswer(id, standard)).toBe(true);
      expect(acceptsAnswer(id, { ...standard, ...RESETS })).toBe(false);
      expect(acceptsAnswer(id, escalate("standard"))).toBe(false);
      expect(acceptsAnswer(id, escalate("complex"))).toBe(true);
      expect(acceptsAnswer(id, { ...escalate("complex"), audit_predecided: false })).toBe(false);
      expect(acceptsAnswer(id, escalate("simple"))).toBe(false);
      const stale = { ...standard, light_repair_pending: "yes" };
      expect(acceptsAnswer(id, stale)).toBe(false);
    },
  );

  test.each([
    ["review-workflow-minimum", { light_review_outcome: "pass" }],
    ["review-workflow-minimum", { light_review_outcome: "repair" }],
    [
      "fix-light-review-findings",
      {
        repair_outcome: "changed",
        light_repair_pending: "yes",
        progress_build_outcome: "New workflow",
      },
    ],
    ["review-workflow-quality", { quality_review_outcome: "pass" }],
    ["review-workflow-quality", { quality_review_outcome: "repair" }],
  ])("%s changes neither the level nor its reason without escalating (%o)", (id, outcome) => {
    const ordinary = { ...outcome, progress_review_outcome: "Done" };
    expect(acceptsAnswer(id, ordinary)).toBe(true);
    expect(acceptsAnswer(id, { ...ordinary, complexity_tier: "simple" })).toBe(false);
    expect(acceptsAnswer(id, { ...ordinary, complexity_tier: "complex" })).toBe(false);
    expect(acceptsAnswer(id, { ...ordinary, escalation_reason: "It grew" })).toBe(false);
  });

  test("the full quality review, shared by standard and complex, can only raise to complex", () => {
    const answer = (complexity_tier: string) => ({
      quality_review_outcome: "escalate",
      complexity_tier,
      escalation_reason: "Two loops now interact",
      progress_review_outcome: "Level raised",
    });
    expect(acceptsAnswer("review-workflow-quality", answer("complex"))).toBe(true);
    expect(acceptsAnswer("review-workflow-quality", answer("standard"))).toBe(false);
    expect(acceptsAnswer("review-workflow-quality", answer("simple"))).toBe(false);
    expect(
      acceptsAnswer("review-workflow-quality", {
        quality_review_outcome: "pass",
        complexity_tier: "simple",
        progress_review_outcome: "Passed",
      }),
    ).toBe(false);
  });
});

describe("the create owners carry the level", () => {
  test.each([
    "create-workflow-json",
    "apply-workflow-changes",
    "fix-quality-issues",
    "fix-light-review-findings",
  ])("%s records exactly one complexity tag and keeps the other tags", (id) => {
    const text = directive(id);
    expect(text).toMatch(/exactly one `?complexity:(\{\{complexity_tier\}\}|simple)`? tag/u);
    expect(text).toContain("set-tags");
    expect(text).toMatch(/unrelated tag|every other tag/u);
  });

  test.each(["review-workflow-quality", "review-workflow-minimum"])(
    "%s verifies the tag and the non-removable minimum, the unreachable-node warning blocking",
    (id) => {
      const text = directive(id);
      expect(text).toMatch(/exactly one `?complexity:(\{\{complexity_tier\}\}|simple)`? tag/u);
      expect(text).toMatch(/no (?:errors or )?unreachable node/u);
      expect(text).toContain("Build minimum");
      expect(text).toMatch(/every route from `?start`? end(?:s|ing) at an? `?end`?/u);
    },
  );

  test.each(["create-workflow-json", "apply-workflow-changes"])(
    "%s holds the minimum before handing over",
    (id) => {
      const text = directive(id);
      expect(text).toContain("unreachable-node warning");
      expect(text).toContain("Every route from start must end at an end");
    },
  );

  test("the light review asks its four questions", () => {
    const text = directive("review-workflow-minimum");
    expect(text).toContain("does the workflow do what the person asked");
    expect(text).toContain(
      "does every completion condition name an observable result rather than an intention",
    );
    expect(text).toContain(
      "does every step that asks the person explain the options and what follows from each, with the agent's recommendation argued",
    );
    expect(text).toContain(
      "does every notification's message follow the notification content rules in `{{workspace_path}}/reference/engine.md`?",
    );
  });

  test.each(["user-final-review", "report-final-result"])(
    "%s points to the reporting guide and presents the current level and reason for a raise",
    (id) => {
      const reason = "Two review loops interact";
      const edit = render(id, {
        action_type: "edit",
        complexity_tier: "complex",
        escalation_reason: reason,
      });
      expect(edit).toContain("./moira-ws/tier-check/reference/reporting.md");
      expect(edit).toContain("edit-requirements.md");
      expect(edit).toContain("complex");
      expect(edit).toContain(reason);
      expect(edit).toMatch(
        /workflow-quality-review\.md.*after a raise from simple.*workflow-light-review\.md/u,
      );
      const create = render(id, { action_type: "create", complexity_tier: "simple" });
      expect(create).toContain("workflow-requirements.md");
      expect(create).not.toContain("edit-requirements.md");
      expect(create).not.toContain("Explain the raise");
      // A raise can require an assessment after an earlier refusal. The repair list
      // does not tell us how much of the workflow was examined.
      const completedAudit = render(id, {
        action_type: "edit",
        complexity_tier: "complex",
        "ask-full-antipattern-audit": { full_antipattern_audit: "no" },
        "audit-complete-workflow": { additional_edit_scope: "none" },
      });
      expect(completedAudit).toContain("./moira-ws/tier-check/reference/reporting.md");
      expect(completedAudit).not.toContain(
        "full antipattern audit of the whole workflow did not run",
      );
    },
  );

  test("the shared reporting guide covers skipped work, previous reviews and the full path", async () => {
    const report = (await materialized()).get("reference/reporting.md")!.replace(/\s+/gu, " ");
    expect(report).toContain("actual level and why it applies");
    expect(report).toMatch(
      /raise or requested lowering.*trigger.*earlier work.*changed obligations.*recorded decisions/u,
    );
    expect(report).toMatch(
      /simple work.*light independent review.*design.*planning.*review and approval steps were omitted/u,
    );
    expect(report).toContain("For standard work name the complex checks omitted");
    expect(report).toMatch(
      /even before a raise.*workflow-light-review\.md.*resolved findings.*outstanding issues/u,
    );
    expect(report).toMatch(/distinguish bounded impact assessment.*full audit.*skipped audit/u);
    expect(report).toMatch(/request a full audit.*edit mode/u);
  });

  test.each([
    "create-workflow-json",
    "apply-workflow-changes",
    "review-workflow-minimum",
    "fix-light-review-findings",
  ])("%s directs simple work to the simple rules only", (id) => {
    const text = render(id, { complexity_tier: "simple" });
    expect(text).toContain("./moira-ws/tier-check/reference/");
    expect(text).toMatch(/\bpatterns\.md.*antipatterns\.md/u);
    expect(text).toContain("Simple tier");
    expect(text).not.toContain("Standard tier");
    expect(text).not.toMatch(/\b(state|handoffs|evidence)\.md/u);
  });

  test.each([
    "design-workflow-structure",
    "create-edit-plan",
    "revise-edit-plan",
    "create-workflow-json",
    "apply-workflow-changes",
    "audit-complete-workflow",
    "review-workflow-design",
    "review-workflow-quality",
    "fix-quality-issues",
  ])("%s directs the author to the topic map before applying tier-specific rules", (id) => {
    for (const complexity_tier of ["standard", "complex"]) {
      const text = render(id, { complexity_tier });
      expect(text).toContain("./moira-ws/tier-check/reference/design.md");
      expect(text).toContain("Apply the relevant authoring rules");
    }
    expect(render(id, { complexity_tier: "standard" })).not.toContain("reference/evidence.md");
  });

  test("the delivered map assigns shared topics and reserves evidence for complex work", async () => {
    const map = (await materialized())
      .get("reference/design.md")!
      .split("### Check for omissions")[0];
    expect(map).toMatch(/Every level.*patterns\.md.*antipatterns\.md.*Simple tier/u);
    expect(map).toMatch(/Standard and complex only.*handoffs\.md.*state\.md/u);
    expect(map).toContain(
      "At complex add `patterns.md` → Complex tier and `evidence.md` → Complex tier",
    );
  });
});

describe("a return to design after a build", () => {
  const built = { workflow_artifact_path: "./moira-ws/tier-check/workflow.json" };

  test("without a raise, design reads the built workflow and claims no raise", () => {
    const text = render("design-workflow-structure", { ...built, complexity_tier: "standard" });
    expect(text).toContain("existing ./moira-ws/tier-check/workflow.json");
    expect(text).not.toMatch(/raised/u);
  });

  test("design receives the raised level and the reason the review gave", () => {
    const reason = "the flow has to call a sub-process";
    const text = render("design-workflow-structure", {
      ...built,
      complexity_tier: "complex",
      escalation_reason: reason,
    });
    expect(text).toContain("Design for complex");
    expect(text).toContain(reason);
  });

  test.each(["approve-structure", "present-edit-plan"])(
    "in an interactive run, %s tells the person why the process grew and what it costs",
    (id) => {
      const raised = render(id, {
        ...built,
        complexity_tier: "standard",
        escalation_reason: "the check must be redone until it passes",
      });
      expect(raised).toContain(
        "raising the level to standard (the check must be redone until it passes)",
      );
      expect(raised).not.toContain("the review gave this reason");
      expect(raised).toContain("cost");
      expect(render(id, { ...built, complexity_tier: "standard" })).not.toContain(
        "raising the level",
      );
    },
  );
});

describe("an edit starts from the level recorded on the flow", () => {
  const owner = (answer: Record<string, unknown>) =>
    acceptsAnswer("gather-edit-requirements", {
      progress_requirements_outcome: "Requirements captured",
      ...(answer.complexity_tier === "simple"
        ? { planned_changes: [{ title: "Rename the step" }] }
        : {}),
      additional_edit_scope: "none",
      audit_predecided: false,
      ...answer,
    });

  test.each([
    ["none", "simple"],
    ["none", "complex"],
    ["simple", "simple"],
    ["simple", "complex"],
    ["standard", "standard"],
    ["standard", "complex"],
    ["complex", "complex"],
  ])("recorded %s, agreed %s: accepted without a request", (recorded_tier, complexity_tier) => {
    expect(owner({ recorded_tier, complexity_tier })).toBe(true);
  });

  test.each([
    ["standard", "simple"],
    ["complex", "standard"],
    ["complex", "simple"],
  ])(
    "recorded %s, agreed %s: rejected unless the person's request is returned",
    (recorded_tier, complexity_tier) => {
      expect(owner({ recorded_tier, complexity_tier })).toBe(false);
      expect(
        owner({ recorded_tier, complexity_tier, lowering_request: "Keep it simple, please" }),
      ).toBe(true);
    },
  );

  test("the edit requirements owner reads the tag and lowers only on the recorded interactive request", () => {
    const text = directive("gather-edit-requirements");
    expect(text).toContain(
      "recorded_tier from the single complexity:<level> metadata tag or none if absent",
    );
    expect(text).toContain("A tag alone cannot establish earlier coverage");
    expect(text).toContain("higher responsibilities to the entire workflow");
    expect(text).toContain(
      "Lower an active or recorded level only on a current explicit interactive request",
    );
    expect(text).toContain(
      "Record the source level, agreed level and reason before applying the decision",
    );
    expect(text).toContain(
      "Only then return lowering_request with the decision or a protected reference",
    );
    expect(text).toContain("full audit or unbounded change needs at least standard");
    expect(text).toContain("Preserve late requests");
  });

  test("an existing choice about a full audit cannot bypass the complex edit audit", () => {
    const intake = wmf.nodes.find((node) => node.id === "gather-edit-requirements");
    if (intake?.type !== "agent-directive") throw new Error("Expected edit intake");
    const answer = {
      recorded_tier: "complex",
      complexity_tier: "complex",
      additional_edit_scope: "none",
      audit_predecided: true,
      progress_requirements_outcome: "Fix the approval reminder and keep the agreed audit scope",
    };
    expect(acceptsAnswer(intake.id, answer)).toBe(true);
    const { output } = selectOutput(intake.cases, "success", {
      executionId: "wmf-tier-check",
      workflowId: wmf.id ?? "workflow-management-flow",
      variables: {
        [intake.id]: answer,
        operating_mode: "interactive",
        complexity_tier: answer.complexity_tier,
        audit_predecided: answer.audit_predecided,
      },
    });
    expect(intake.connections[output]).toBe("audit-complete-workflow");
  });

  test("complex edits require impact assessment and selected standard audits are full", () => {
    const audit = (complexity_tier: string) =>
      render("audit-complete-workflow", {
        complexity_tier,
        operating_mode: "interactive",
        workflow_artifact_path: "./moira-ws/tier-check/workflow.json",
        additional_edit_scope: "none",
      });
    const complex = audit("complex");
    const full = "Inspect the complete current workflow in the selected full audit";
    expect(audit("standard")).toContain(full);
    expect(complex).not.toContain(full);
    expect(complex).toContain("Assess impact on every complex edit");
    expect(complex).toContain("affected paths, indirect effects and existing pauses");
    expect(complex).toContain("Expand for systemic causes or unclear reach");
    expect(complex).toContain("Audit the whole workflow when requested, required or unbounded");
    expect(complex).toContain(
      "./moira-ws/tier-check/workspace/workflow-schema.txt and confirm behavior in ./moira-ws/tier-check/workflow.json",
    );
    expect(complex).toContain(
      "For bounded assessment keep the basis, consequences and reproducible findings in the requirements",
    );
  });

  test("both independent reviews check audit coverage after a change of decision", async () => {
    for (const id of ["review-workflow-design", "review-workflow-quality"]) {
      expect(directive(id)).toContain(
        "reference/handoffs.md → Planning an edit blind to the source's own defects",
      );
      expect(directive(id)).toMatch(/coverage and (changed choices|amendments)/u);
    }
    const guide = (await materialized()).get("reference/handoffs.md")!.replace(/\s+/gu, " ");
    expect(guide).toMatch(/revision or level change.*earlier choices.*refusals.*still apply/u);
    expect(guide).toMatch(
      /changing a wait.*existing pauses.*notifications sent before a question/u,
    );
    expect(guide).toMatch(
      /Run the full audit when requested.*contract requires it.*impact cannot be bounded/u,
    );
    expect(guide).toMatch(
      /bounded assessment preserves the level and required independent review/u,
    );
  });

  test("a raised edit plans over the whole flow", () => {
    expect(directive("create-edit-plan")).toContain(
      "Cover the entire workflow for responsibilities skipped below the agreed level",
    );
  });

  test("a renewed audit choice uses the amendment without presenting the previous answer", () => {
    const current = {
      operating_mode: "interactive",
      revision_base: "audit",
      audit_predecided: true,
    };
    const text = render("ask-full-antipattern-audit", {
      ...current,
      "ask-full-antipattern-audit": {
        full_antipattern_audit: "no",
        decision_summary: "The previous edition was recently audited.",
      },
    });
    expect(text).toBe(render("ask-full-antipattern-audit", current));
    expect(text).toContain("Use the latest applicable choice in either mode, including a reversal");
  });

  test.each([
    ["create-workflow-json", "Build directly from these requirements", "workflow-design.md"],
    ["apply-workflow-changes", "Apply the requirements directly", "edit-plan.md"],
  ])("on simple, %s builds directly from the requirements", (id, instruction, excluded) => {
    const simple = render(id, { complexity_tier: "simple" });
    expect(simple).toContain(instruction);
    expect(simple).not.toContain(excluded);
  });

  test.each([
    ["create", "workflow-requirements.md", "structure design"],
    ["edit", "edit-requirements.md", "the impact assessment and edit plan for the raised level"],
  ])("on %s, the light review reads %s and a raise continues into %s", (action, file, next) => {
    const text = render("review-workflow-minimum", {
      workflow_artifact_path: "./moira-ws/tier-check/workflow.json",
      action_type: action,
    });
    expect(text).toContain(`./moira-ws/tier-check/${file}`);
    expect(text).toContain(`the run then continues into ${next} from the current requirements`);
  });
});

describe("the person can ask for a simpler process where they are present", () => {
  const LOWER = { lowering_request: "Please keep it simple", escalation_reason: "" };
  const revision = {
    progress_requirements_outcome: "Requirements updated after lowering",
    progress_design_outcome: "Plan revised for the lower level",
  };
  const plan = { ...revision, planned_changes: [{ title: "List the items" }] };
  const scope = { additional_edit_scope: "none" };
  test.each([
    ["approve-structure", { structure_approved: "yes" }],
    ["approve-structure", { structure_approved: "no", structure_feedback: "Keep the old route" }],
    ["present-edit-plan", { plan_approval: "yes" }],
    ["present-edit-plan", { plan_approval: "no", user_feedback: "Keep the old route" }],
  ])("%s cannot replace the plan on an ordinary decision (%o)", (id, answer) => {
    expect(acceptsAnswer(id, answer)).toBe(true);
    expect(acceptsAnswer(id, { ...answer, planned_changes: plan.planned_changes })).toBe(false);
  });

  const gates: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ["approve-structure", { structure_approved: "yes" }, plan],
    ["present-edit-plan", { plan_approval: "yes" }, { ...plan, ...scope }],
    [
      "user-final-review",
      {
        work_approved: "no",
        final_feedback: "Drop the extra checks",
        progress_delivery_outcome: "Awaiting revision",
      },
      {},
    ],
  ];

  test.each(gates)("%s lowers only with the person's recorded request", (id, ordinary, changes) => {
    const lower = { ...LOWER, ...changes };
    expect(acceptsAnswer(id, ordinary)).toBe(true);
    expect(acceptsAnswer(id, { ...ordinary, ...lower, complexity_tier: "simple" })).toBe(true);
    expect(acceptsAnswer(id, { ...ordinary, ...lower, complexity_tier: "standard" })).toBe(true);
    // No level without the request, no request without a level, never up to complex, and a
    // lowering clears any earlier raise reason.
    expect(acceptsAnswer(id, { ...ordinary, complexity_tier: "simple" })).toBe(false);
    expect(
      acceptsAnswer(id, { ...ordinary, ...lower, lowering_request: "", complexity_tier: "simple" }),
    ).toBe(false);
    expect(acceptsAnswer(id, { ...ordinary, ...lower })).toBe(false);
    expect(acceptsAnswer(id, { ...ordinary, ...lower, complexity_tier: "complex" })).toBe(false);
    expect(
      acceptsAnswer(id, {
        ...ordinary,
        ...lower,
        complexity_tier: "simple",
        escalation_reason: "It grew",
      }),
    ).toBe(false);
  });

  test.each([
    ["approve-structure", { structure_approved: "yes" }],
    ["present-edit-plan", { plan_approval: "yes", ...scope }],
  ])("%s requires the new plan and both revised outcomes on lowering", (id, answer) => {
    const lowered = { ...answer, ...LOWER, complexity_tier: "simple" };
    expect(acceptsAnswer(id, { ...lowered, ...revision })).toBe(false);
    for (const field of Object.keys(revision)) {
      const incomplete: Record<string, unknown> = { ...lowered, ...plan };
      delete incomplete[field];
      expect(acceptsAnswer(id, incomplete)).toBe(false);
    }
  });

  test("lowering an edit requires the remaining audit scope even on rejection", () => {
    const id = "present-edit-plan";
    const rejection = { plan_approval: "no", user_feedback: "Keep the title fix only" };
    const lowered = {
      ...rejection,
      ...LOWER,
      ...revision,
      planned_changes: [{ title: "Fix the title" }],
      complexity_tier: "simple",
    };
    expect(acceptsAnswer(id, { ...lowered, additional_edit_scope: "Fix the title" })).toBe(true);
    expect(acceptsAnswer(id, { ...lowered, ...scope })).toBe(true);
    expect(acceptsAnswer(id, lowered)).toBe(false);
    expect(acceptsAnswer(id, { ...lowered, additional_edit_scope: " " })).toBe(false);
    expect(acceptsAnswer(id, { ...rejection, ...scope })).toBe(false);
  });

  test("the final review lowers only together with a rejection, so the rebuild re-records the tag", () => {
    const approved = {
      work_approved: "yes",
      delivery_predecided: false,
      progress_delivery_outcome: "Accepted",
    };
    expect(acceptsAnswer("user-final-review", approved)).toBe(true);
    expect(
      acceptsAnswer("user-final-review", { ...approved, ...LOWER, complexity_tier: "simple" }),
    ).toBe(false);
  });

  test.each(["approve-structure", "present-edit-plan", "user-final-review"])(
    "%s preserves the source of a lowering request and never suggests one",
    (id) => {
      const text = directive(id);
      expect(text).toContain("Record the owner's words");
      expect(text).toMatch(/explicit (user )?request (to lower|for a lower)/u);
      expect(text).toMatch(/Never (suggest|propose) lowering/u);
      expect(text).toContain("strictly lower complexity_tier");
    },
  );

  test.each([
    ["approve-structure", "the design"],
    ["present-edit-plan", "the plan"],
  ])("%s keeps the person's feedback on %s when they also ask to lower", (id, subject) => {
    expect(directive(id)).toMatch(/first record .*feedback and resulting level/u);
    expect(directive(id)).toContain(
      subject === "the design" ? "structure_feedback" : "user_feedback",
    );
  });

  test.each([
    ["create", "approve-structure", "structure_feedback", "workflow-requirements.md"],
    ["edit", "present-edit-plan", "user_feedback", "edit-requirements.md"],
  ])(
    "%s keeps the current rejection at the same address from either gate through revision",
    (action_type, gate, field, file) => {
      const requirements = `./moira-ws/tier-check/${file}`;
      const variables = {
        action_type,
        operating_mode: "interactive",
        workflow_artifact_path: "./moira-ws/tier-check/workflow.json",
      };
      for (const owner of [gate, "user-final-review"]) {
        const shown = render(owner, { ...variables, complexity_tier: "standard" });
        expect(shown).toContain(requirements);
        expect(shown).toMatch(/decision, (presented )?edition/u);
        expect(shown).toMatch(/authorized source|access to the original/u);
      }
      const text = render(`revise-${action_type}-requirements`, {
        ...variables,
        complexity_tier: "simple",
        [gate]: { [field]: "Remove the optional report" },
        "user-final-review": { final_feedback: "Add the optional report" },
      });
      expect(text).toContain(requirements);
      expect(text).toMatch(/Match the (current|active) rejection/u);
      expect(text).toContain("incoming proposal or final feedback");
      expect(text).toContain("Resume after a pause");
      expect(text).not.toContain("execution_context");
      expect(text).not.toContain("Remove the optional report");
      expect(text).not.toContain("Add the optional report");
    },
  );

  test.each(["audit-complete-workflow", "review-workflow-design"])(
    "after a raise, %s works on the workflow as it now stands",
    (id) => {
      expect(directive(id)).toMatch(
        /level history and any work already applied|prior level and actual changes after any raise/u,
      );
      expect(directive(id)).not.toContain("a simple change was already applied");
    },
  );

  test("the edit plan repair uses the current workflow after escalation", () => {
    expect(directive("fix-edit-plan")).toContain("current workflow after escalation");
  });
});

describe("the flow's own texts agree with its routes on every level", () => {
  const condition = (id: string): string =>
    (wmf.nodes.find((node) => node.id === id) as { completionCondition: string })
      .completionCondition;

  test.each([
    [
      "audit-complete-workflow",
      "assessment covers the actual effects and applicable authoring rules",
    ],
    ["audit-complete-workflow", "requested or necessary full audit covers the complete workflow"],
    ["review-workflow-quality", "escalate"],
    ["create-workflow-json", "exactly one `complexity:` tag"],
    ["create-workflow-json", "no unreachable node"],
    ["apply-workflow-changes", "exactly one `complexity:` tag"],
    ["apply-workflow-changes", "no unreachable node"],
    ["gather-workflow-requirements", "explain the level"],
    ["gather-edit-requirements", "explain the recorded and agreed levels"],
    ["approve-structure", "recorded explicit request"],
    ["present-edit-plan", "explicit recorded request"],
    ["user-final-review", "explicit request recorded before rejection"],
    ["fix-light-review-findings", "new counterevidence"],
  ])("the completion condition of %s names %s", (id, obligation) => {
    expect(condition(id)).toContain(obligation);
  });

  test("no completion condition calls a raised workflow the original or a simple build approved", () => {
    expect(condition("audit-complete-workflow")).not.toMatch(/complete original workflow/u);
    expect(condition("create-workflow-json")).not.toMatch(/^The approved workflow/u);
    expect(condition("apply-workflow-changes")).not.toMatch(/^The approved changes/u);
  });

  test("every input schema compiles under strict types, so validation logs no warning", () => {
    for (const node of wmf.nodes) {
      const schema = (node as { inputSchema?: Record<string, unknown> }).inputSchema;
      if (!schema) continue;
      const { globalInputs: _globals, ...jsonSchema } = schema;

      const ajv = new ((AjvModule as any).default ?? AjvModule)({
        allErrors: true,
        strictTypes: true,
      });
      registerWorkflowSchemaKeywords(ajv);
      expect({
        id: node.id,
        compiles: (() => {
          try {
            ajv.compile(jsonSchema);
            return true;
          } catch (error) {
            return String(error);
          }
        })(),
      }).toEqual({ id: node.id, compiles: true });
    }
  });

  test("the process view names design, review and their simple-level counterparts, never one unconditionally", () => {
    const progress = wmf.progress!;
    const block = (id: string) => progress.nodes.find((node) => node.id === id)!;
    expect(progress.goal).not.toMatch(/through reconciled sources, reviewed semantic design/u);
    expect(progress.goal).toContain("a design or edit plan when the level calls for one");
    expect(progress.goal).toContain("the light or full review the level calls for");
    expect(block("requirements").content?.next).toBe(
      "Design or plan, or on the simple level the build",
    );
    expect(block("review").content?.summary).toBe(
      "Review the complete resulting workflow: the full quality review, or on the simple level the light review",
    );
  });

  test("the description names what the flow materializes without a count", () => {
    expect(wmf.metadata.description).not.toMatch(/\b(nine|ten|eleven|\d+) canonical/u);
    expect(wmf.metadata.description).toContain("canonical thematic authoring references");
  });

  test("the light review instructs the reviewer to keep material disputes open", () => {
    const reason = "The declined route ends before the checklist marks the release ready";
    const afterRepair = (repair_outcome: string, light_repair_pending = "yes") =>
      render("review-workflow-minimum", {
        workflow_artifact_path: "./moira-ws/tier-check/workflow.json",
        action_type: "create",
        light_repair_pending,
        "fix-light-review-findings": {
          repair_outcome,
          ...(repair_outcome === "not_reproduced" ? { not_reproduced_reason: reason } : {}),
        },
      });
    const disputed = afterRepair("not_reproduced");
    expect(disputed).not.toContain("check the correction");
    expect(disputed).toContain(reason);
    expect(disputed).toContain("Check that claim against the original and the current artifact.");
    expect(disputed).toContain("A repeated dispute is not evidence of success.");
    expect(disputed).toContain("Keep this step open while a material question remains unresolved.");
    expect(disputed).toContain(
      "Return to repair only for a confirmed local defect with new evidence.",
    );
    const corrected = afterRepair("changed");
    expect(corrected).toContain("reported `changed`");
    expect(corrected).toContain("check the correction and affected obligations");
    // A repair answer the light review already weighed stays in the run's context. After a rebuild
    // the light review reviews a new workflow, so an old dispute or change is not mentioned.
    for (const stale of ["not_reproduced", "changed", "escalate"]) {
      const rebuilt = afterRepair(stale, "");
      expect(rebuilt).not.toContain(reason);
      expect(rebuilt).not.toContain("could not reproduce");
      expect(rebuilt).not.toContain("The preceding repair reported");
    }
  });

  test("an ordinary repair stays pending until the light review answers", () => {
    const review = wmf.nodes.find(
      (node) => node.id === "review-workflow-minimum",
    ) as AgentDirectiveNode;
    expect(review.expressions).toContain('light_repair_pending = ""');
    const pass = { light_review_outcome: "pass", progress_review_outcome: "Passed" };
    expect(acceptsAnswer(review.id, pass)).toBe(true);
    for (const light_repair_pending of ["", "yes"]) {
      expect(acceptsAnswer(review.id, { ...pass, light_repair_pending })).toBe(false);
    }
    expect(
      acceptsAnswer("fix-light-review-findings", {
        repair_outcome: "changed",
        progress_review_outcome: "Fixed",
        progress_build_outcome: "Corrected workflow",
        light_repair_pending: "yes",
      }),
    ).toBe(true);
    expect(
      acceptsAnswer("fix-light-review-findings", {
        repair_outcome: "changed",
        progress_review_outcome: "Fixed",
        progress_build_outcome: "Corrected workflow",
        light_repair_pending: "",
      }),
    ).toBe(false);
  });

  test("the light repair reserves justified nonblocking points for one final handoff", async () => {
    expect(directive("fix-light-review-findings")).toContain(
      "Preserve justified nonblocking points for the final handoff.",
    );
    const report = (await materialized()).get("reference/reporting.md")!.replace(/\s+/gu, " ");
    expect(report).toMatch(/optional items remain.*authorized sources.*protected handoff/u);
    expect(report).toMatch(/child passes.*caller for consolidation/u);
    expect(report).toMatch(
      /Only after all stages and acceptance.*top-level executor.*optional items together once/u,
    );
  });

  test("the light repair reports a finding it cannot reproduce with its reason, never with a level", () => {
    const answer = {
      repair_outcome: "not_reproduced",
      light_repair_pending: "yes",
      progress_review_outcome: "Finding not reproduced",
    };
    expect(acceptsAnswer("fix-light-review-findings", answer)).toBe(false);
    const withReason = {
      ...answer,
      not_reproduced_reason: "The route ends at `end`; traced on the schema",
    };
    expect(acceptsAnswer("fix-light-review-findings", withReason)).toBe(true);
    expect(
      acceptsAnswer("fix-light-review-findings", {
        ...withReason,
        progress_build_outcome: "Rebuilt",
      }),
    ).toBe(false);
    expect(
      acceptsAnswer("fix-light-review-findings", { ...withReason, light_repair_pending: "" }),
    ).toBe(false);
    expect(
      acceptsAnswer("fix-light-review-findings", { ...withReason, complexity_tier: "complex" }),
    ).toBe(false);
    expect(
      acceptsAnswer("fix-light-review-findings", { ...withReason, escalation_reason: "It grew" }),
    ).toBe(false);
  });
});

describe("a workflow's agent explains the options and argues its recommendation when it asks the person", () => {
  test("the simple-tier pattern recommends it and the simple-tier antipattern flags its absence", async () => {
    const files = await materialized();
    const patterns = files.get("reference/patterns.md")!;
    const antipatterns = files.get("reference/antipatterns.md")!;
    const section = (text: string, title: string) => {
      const start = text.indexOf(`### ${title}`);
      expect(start).toBeGreaterThan(-1);
      const next = text.indexOf("\n### ", start + 4);
      return text.slice(start, next === -1 ? undefined : next).replace(/\s+/gu, " ");
    };
    const pattern = section(patterns, "Questions that explain and argue");
    expect(pattern).toContain("Explain options and consequences");
    expect(pattern).toMatch(/Ground a recommendation.*facts of this run/u);
    expect(pattern).toContain("The person decides");
    const antipattern = section(antipatterns, "A bare question or an unargued proposal");
    expect(antipattern).toContain("Explain the options and consequences");
    expect(antipattern).toContain("Give reasons for a recommendation");
  });

  test("approval binds the action to the proposal and a documented refusal ends the run", async () => {
    const template = JSON.parse(
      (await materialized()).get("reference/templates/approval-gate.json")!,
    ) as WorkflowGraph;
    const ask = template.nodes.find((node) => node.id === "ask-approval") as AgentDirectiveNode;
    expect(ask.directive).toMatch(/approve or decline.*exact proposal/u);
    expect(ask.directive).toContain("{{prepare.result}}");
    expect(ask.directive).toMatch(/Explain the edition.*action.*destination.*recipients/u);
    expect(ask.directive).toContain("recommend a choice with reasons");
    expect(ask.directive).toContain("refusal ends the work without action");
    expect(ask.directive).toMatch(/original decision and all conditions.*this edition/u);
    expect(ask.directive).toMatch(/In note.*original words or a safe reference/u);
    expect(ask.directive).toMatch(/On refusal, stop without acting or offering more work/u);
    expect(ask.directive).toMatch(/observations privately.*with sources to the authorized caller/u);
    expect(SchemaValidator.validate({ decision: "approved" }, ask.inputSchema!).isValid).toBe(
      false,
    );
    const action = template.nodes.find(
      (node) => node.id === "act-on-approval",
    ) as AgentDirectiveNode;
    expect(action.directive).toContain("{{prepare.result}}");
    expect(action.directive).toContain("{{ask-approval.note}}");
    expect(action.directive).toContain("only the approved use");
    expect(action.directive).toContain("current permissions immediately before acting");
    expect(action.directive).toMatch(/Stop on uncertainty.*withdrawal/u);
    expect(action.directive).toMatch(/changed proposal.*fresh approval/u);
    const destination = (answer: { decision: string; note: string }) => {
      expect(SchemaValidator.validate(answer, ask.inputSchema!).isValid).toBe(true);
      const { output } = selectOutput(ask.cases, "success", {
        executionId: "approval-example",
        workflowId: "approval-gate",
        variables: { [ask.id]: answer },
      });
      return template.nodes.find((node) => node.id === ask.connections[output]);
    };
    expect(destination({ decision: "approved", note: "Only for the internal team" })?.id).toBe(
      action.id,
    );
    const refusal = { decision: "declined" };
    expect(SchemaValidator.validate(refusal, ask.inputSchema!).isValid).toBe(false);
    expect(SchemaValidator.validate({ ...refusal, note: "" }, ask.inputSchema!).isValid).toBe(
      false,
    );
    for (const note of ["Keep the original release date", "The schedule is still undecided"]) {
      expect(destination({ ...refusal, note })?.type).toBe("end");
    }
  });
});

describe("WMF repair and delivery decisions", () => {
  test("a disputed full review preserves the build until the artifact actually changes", () => {
    const id = "fix-quality-issues";
    const dispute = { repair_outcome: "not_reproduced", progress_review_outcome: "Disputed" };
    const changed = { repair_outcome: "changed", progress_review_outcome: "Check the fix" };
    const build = { progress_build_outcome: "Corrected workflow" };
    expect(acceptsAnswer(id, dispute)).toBe(true);
    expect(acceptsAnswer(id, { ...dispute, ...build })).toBe(false);
    expect(acceptsAnswer(id, changed)).toBe(false);
    expect(acceptsAnswer(id, { ...changed, ...build })).toBe(true);
  });

  const save = {
    workflow_name: "Release checklist",
    workflow_version: "1.0.0",
    decision_summary: "Save to the server only, as requested.",
    progress_delivery_outcome: "Server save authorized",
    delivery_ref: "delivery.md",
    upload_confirmed: true,
    upload_method: "standard",
  };
  const serverOnly = { ...save, sync_authorized: false };
  test("server approval neither grants project access nor proves the upload succeeded", () => {
    expect(acceptsAnswer("ask-upload", serverOnly)).toBe(true);
    expect(acceptsAnswer("ask-upload", save)).toBe(false);
    expect(acceptsAnswer("ask-upload", { ...serverOnly, upload_success: "pending" })).toBe(false);
    expect(acceptsAnswer("ask-upload", { ...serverOnly, repository_result: "not_requested" })).toBe(
      false,
    );
    expect(acceptsAnswer("ask-upload", { ...serverOnly, repository_result: "authorized" })).toBe(
      false,
    );
    expect(acceptsAnswer("ask-upload", { ...serverOnly, upload_success: "yes" })).toBe(false);
    expect(acceptsAnswer("ask-upload", { ...serverOnly, upload_method: "none" })).toBe(false);
    expect(acceptsAnswer("ask-upload", { ...serverOnly, upload_confirmed: false })).toBe(false);
  });

  test("a receipt preserves a completed effect without authorizing another write", () => {
    const prior = {
      ...serverOnly,
      upload_confirmed: false,
      verified_server_receipt: "delivery.md#server",
      verified_project_receipt: "delivery.md#project",
    };
    expect(acceptsAnswer("ask-upload", prior)).toBe(true);
    expect(acceptsAnswer("ask-upload", { ...prior, upload_method: "none" })).toBe(false);
    expect(acceptsAnswer("ask-upload", { ...prior, upload_confirmed: true })).toBe(false);
    expect(acceptsAnswer("ask-upload", { ...prior, sync_authorized: true })).toBe(false);
    expect(acceptsAnswer("ask-upload", { ...prior, verified_server_receipt: " " })).toBe(false);
    expect(acceptsAnswer("ask-upload", { ...prior, verified_project_receipt: " " })).toBe(false);
    expect(
      acceptsAnswer("ask-upload", {
        ...serverOnly,
        verified_project_receipt: "delivery.md#project",
      }),
    ).toBe(true);
  });

  test.each<[boolean, Record<string, string>, string]>([
    [true, {}, "resolve-project-target"],
    [true, { local_workflow_path: "" }, "resolve-project-target"],
    [true, { local_workflow_path: "workflows/release.json" }, "begin-project-sync"],
    [false, {}, "select-server-operation"],
  ])(
    "project permission %s with %o routes to %s before any notice",
    (sync_authorized, target, expected) => {
      const ask = wmf.nodes.find((node) => node.id === "ask-upload") as AgentDirectiveNode;
      const answer = { ...save, sync_authorized };
      const { output } = selectOutput(ask.cases, "success", {
        executionId: "delivery",
        workflowId: "workflow-management-flow",
        variables: { [ask.id]: answer, sync_authorized, ...target, operating_mode: "autonomous" },
      });
      expect(ask.connections[output]).toBe(expected);
    },
  );

  test("only a missing authorized target can be supplied and withdrawal cannot replace it", () => {
    const id = "resolve-project-target";
    const path = { local_workflow_path: "workflows/release.json" };
    const withdrawal = {
      sync_authorized: false,
      progress_delivery_outcome: "Project update withdrawn",
    };
    expect(acceptsAnswer(id, { sync_authorized: false })).toBe(false);
    expect(acceptsAnswer(id, path)).toBe(true);
    expect(acceptsAnswer(id, withdrawal)).toBe(true);
    expect(acceptsAnswer(id, { ...path, ...withdrawal })).toBe(false);
    expect(acceptsAnswer(id, { local_workflow_path: " " })).toBe(false);
    expect(acceptsAnswer(id, { sync_authorized: true })).toBe(false);
    expect(acceptsAnswer("ask-upload", { ...save, sync_authorized: true, ...path })).toBe(false);
  });

  test("a withheld write can revoke permission while a written file still needs verification", () => {
    const id = "sync-local-file";
    const withheld = { repository_result: "withheld", progress_delivery_outcome: "Target changed" };
    const written = {
      repository_result: "written_unverified",
      progress_delivery_outcome: "Written, lint failed",
    };
    expect(acceptsAnswer(id, withheld)).toBe(true);
    expect(acceptsAnswer(id, { ...withheld, sync_authorized: false })).toBe(true);
    expect(acceptsAnswer(id, { ...withheld, sync_authorized: true })).toBe(false);
    expect(acceptsAnswer(id, written)).toBe(true);
    expect(acceptsAnswer(id, { ...written, sync_authorized: false })).toBe(false);
    expect(directive(id)).toContain("On revocation also return sync_authorized=false");
    expect(directive(id)).toContain("Never repeat a write to repair a check");
  });

  test.each([
    ["ask-upload", "Recommend the least change that meets the task and explain why"],
    ["approve-structure", "give your recommendation and explain that declining"],
    ["present-edit-plan", "Explain your recommendation and why declining"],
  ])("WMF's own gate %s explains the options and argues its recommendation", (id, text) => {
    expect(directive(id)).toContain(text);
    const condition = (wmf.nodes.find((node) => node.id === id) as { completionCondition: string })
      .completionCondition;
    expect(condition).toMatch(/recommends|recommendation, reasons/u);
  });

  test("the upload question tells the truth about standard: it replaces the person's workflow with the same id", () => {
    expect(directive("ask-upload")).toContain(
      "replaces the person's existing one with the same ID",
    );
    expect(directive("ask-upload")).not.toContain("as a new workflow of the person's");
  });

  test("WMF's own requirements conversation explains options and gives the reasons for its recommendation", async () => {
    const conversation = (await materialized())
      .get("reference/conversation.md")!
      .replace(/\s+/gu, " ");
    expect(conversation).toContain(
      "explain the options in their terms — what each means and what follows from it — and give the reasons for your recommendation",
    );
  });
});
