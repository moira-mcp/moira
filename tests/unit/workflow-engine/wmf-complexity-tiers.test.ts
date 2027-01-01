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
  renderMaterializeFiles,
  type AgentDirectiveNode,
  type ExecutionContext,
  type MaterializeNode,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import AjvModule from "ajv";
import { registerWorkflowSchemaKeywords } from "../../../packages/workflow-engine/src/utils/schema-validator.js";
import { systemCatalogGraph } from "../../helpers/catalog-graphs.js";
import { loadCases, runCase } from "../../helpers/simulation-cases.js";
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
  test("the bootstrap supplies the sections linked by authoring and delivery", async () => {
    const files = await materialized();
    const topic = (file: string, heading: string) => {
      const path = `reference/${file}.md`;
      expect(files.get(path)?.split("\n")).toContain(heading);
    };
    topic("conversation", "## Requirements that apply across the work");
    topic("design", "### Apply the rules in the resulting workflow");
    topic("review-repair", "### Findings across the run");
    topic("reporting", "## Remaining suggestions");
  });
});

describe("the starting templates", () => {
  test.each(["do-check-redo", "approval-gate"])(
    "the delivered %s template runs its examples",
    async (name) => {
      const template = JSON.parse(
        (await materialized()).get(`reference/templates/${name}.json`)!,
      ) as WorkflowGraph;
      const suite = loadCases(`tests/fixtures/workflow-templates/${name}.yaml`);
      for (const example of suite.cases) {
        const result = await runCase(template, example);
        expect(result.error).toBeUndefined();
        expect(result.passed).toBe(true);
      }
    },
  );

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

describe("an edit starts from the level recorded on the flow", () => {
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
});

describe("the person can ask for a simpler process where they are present", () => {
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

  test("the template suppresses all stale repair fields on a rebuilt subject", () => {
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
    // A repair answer the light review already weighed stays in the run's context. After a rebuild
    // the light review reviews a new workflow, so an old dispute or change is not mentioned.
    for (const stale of ["not_reproduced", "changed", "escalate"]) {
      const rebuilt = afterRepair(stale, "");
      expect(rebuilt).not.toContain(reason);
      expect(rebuilt).not.toContain("could not reproduce");
      expect(rebuilt).not.toContain("The preceding repair reported");
    }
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
    const action = template.nodes.find(
      (node) => node.id === "act-on-approval",
    ) as AgentDirectiveNode;
    expect(action.directive).toContain("{{prepare.result}}");
    expect(action.directive).toContain("{{ask-approval.note}}");
    expect(action.directive).toContain("only the approved use");
    expect(action.directive).toContain("current permissions immediately before acting");
    expect(action.directive).toMatch(/Stop on uncertainty.*withdrawal/u);
    expect(action.directive).toMatch(/changed proposal.*fresh approval/u);
  });
});

describe("WMF repair and delivery decisions", () => {
  test("a revoked write and an unverified write have distinct remedies", () => {
    const id = "sync-local-file";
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
