/**
 * The Workflow Management Flow teaches what a notification may say, so a notification node in a
 * workflow being authored is checked against it on every level. The rules are read the way the
 * agent receives them: the references WMF's bootstrap materializes into the workspace, and
 * the review directives rendered through the template processor. WMF's own upload-error decision
 * obeys the same authority rule as its upload question.
 */

import { beforeAll, describe, expect, test } from "@jest/globals";
import {
  GraphTemplateProcessor,
  renderMaterializeFiles,
  type ExecutionContext,
  type MaterializeNode,
} from "@mcp-moira/workflow-engine";
import { systemCatalogGraph } from "../../helpers/catalog-graphs.js";

const wmf = systemCatalogGraph("workflow-management-flow", "public");
const WORKSPACE = "./moira-ws/notification-rules";
const template = (id: string): string => {
  const node = wmf.nodes.find((candidate) => candidate.id === id);
  if (node?.type === "user-notification") return node.message;
  if (node?.type === "agent-directive") return node.directive;
  throw new Error(`Missing directive or notification ${id}`);
};
const rendered = (id: string, variables: Record<string, unknown>): string =>
  new GraphTemplateProcessor().processDirective(template(id), {
    executionId: "wmf-notification-rules",
    workflowId: "workflow-management-flow",
    userId: "rules",
    variables: { workspace_path: WORKSPACE, ...variables },
    nodeStates: {},
  });

const references = new Map<string, string>();
beforeAll(async () => {
  const node = wmf.nodes.find(
    (candidate) => candidate.id === "materialize-workspace-bootstrap",
  ) as MaterializeNode;
  const context: ExecutionContext = {
    executionId: "wmf-notification-rules",
    workflowId: "workflow-management-flow",
    userId: "rules",
    variables: { workspace_path: WORKSPACE },
    nodeStates: {},
  };
  const files = await renderMaterializeFiles(node, wmf.variableRegistry ?? {}, context);
  for (const file of files) {
    references.set(file.path, file.content.replace(/\s+/g, " "));
  }
});

describe("Workflow Management Flow teaches the notification content rules", () => {
  const notices = wmf.nodes.filter((node) => node.type === "user-notification");
  const notice = (id: string) => {
    const node = notices.find((candidate) => candidate.id === id);
    if (!node) throw new Error(`Missing notification ${id}`);
    return node;
  };

  test("the engine supplies the linked heading from the execution title, independently of notes", () => {
    expect(references.get("reference/engine.md")).toMatch(
      /engine supplies the linked workflow and task heading \(identity\.md/i,
    );
    const identity = references.get("reference/identity.md");
    expect(identity).toContain("server owns `taskIdentity`");
    expect(identity).toContain("notices use the execution title");
    expect(identity).toContain("Notes are separate");
    expect(identity).toContain(
      "falling back to the resolved progress title and then the workflow name",
    );
  });

  test("the identity guide uses both revision guards and reads only missing metadata", () => {
    const text = references.get("reference/identity.md");
    expect(text).toContain("Use `revision` and `metadataRevisions.taskIdentity`");
    expect(text).toContain(
      'If missing, read `execution({ action: "execution_context", executionId, metadataOnly: true })',
    );
    expect(text).not.toContain('execution({ action: "execution_context", executionId })');
    expect(text).toContain(
      'execution({ action: "update-task-title", executionId, taskTitle, expectedRevision, expectedTaskIdentityRevision })',
    );
  });

  test("notices require a purpose, authorized delivery and audience-safe content", () => {
    const engine = references.get("reference/engine.md");
    expect(engine).toContain("only when the work calls for it");
    expect(engine).toContain("audience and channel are authorized");
    expect(engine).toContain("authority.md → Before automatic effects");
    expect(engine).toContain("Explain the result or actual choice");
    expect(engine).toContain("language safe for the audience");
    expect(engine).toContain("Avoid exposing internal paths, raw values and private details");
    expect(engine).toContain("`telegram-notification` is deprecated");
    expect(references.get("reference/authority.md")).toContain(
      "Include displays, notices, reminders",
    );
  });

  test("plan notices use the bound build list without repeating it in the message", () => {
    expect(references.get("reference/engine.md")).toContain(
      "bound list, `planList` selects `full` or `progress`",
    );
    expect(references.get("reference/progress.md")).toContain("bind those values with `edit-block");
    expect(wmf.progress?.nodes.find((block) => block.id === "build")?.list).toMatchObject({
      items: "planned_changes",
      title: "title",
      done: "planned_done",
    });
    for (const node of notices) {
      expect(node.message).not.toContain("planned_changes");
    }
  });

  test.each([
    "notify-create-started",
    "notify-edit-started",
    "notify-structure-approval",
    "notify-edit-plan-approval",
  ])("%s shows the full ready plan", (id) => {
    expect(notice(id).planList).toBe("full");
  });

  test.each(["notify-finished", "notify-cancelled"])(
    "%s shows the full list with no current item and goes directly to an end",
    (id) => {
      expect(references.get("reference/engine.md")).toContain(
        "directly to `end` shows no current item",
      );
      const node = notice(id);
      expect(node.planList).toBe("full");
      expect(wmf.nodes.find((target) => target.id === node.connections.default)?.type).toBe("end");
    },
  );

  test("the audit question explains both options before the interactive wait without a second signal", () => {
    const question = notice("notify-audit-question");
    expect(question.message).toContain("checks the entire workflow");
    expect(question.message).toContain("only the requested change and what it depends on");
    expect(question.connections.default).toBe("ask-full-antipattern-audit");
    expect(wmf.nodes.find((node) => node.id === question.connections.default)).toMatchObject({
      humanGate: { notify: "off" },
    });
    expect(rendered(question.connections.default, { operating_mode: "interactive" })).toContain(
      "Explain the recommendation",
    );
    const waiting = references.get("reference/waiting.md");
    expect(waiting).toContain('Set `notify: "off"` when a preceding `user-notification`');
    expect(waiting).toContain("or when automatic contact is prohibited");
  });

  test("autonomy bypasses routine approvals but preserves reserved decisions", () => {
    const authority = references.get("reference/authority.md");
    expect(authority).toContain("Route autonomous work past routine approvals");
    expect(authority).toContain(
      "Keep reserved decisions and explicit prerequisites with the person in either mode",
    );
    expect(references.get("reference/waiting.md")).toContain(
      "still require the person in autonomous mode",
    );
  });

  test.each([
    ["autonomous-audit", "notify-audit-chosen", "audit-complete-workflow"],
    ["autonomous-skip", "notify-audit-skipped", "create-edit-plan"],
  ])("%s reports the decision and reason once before continuing", (route, id, next) => {
    const decision = "ask-full-antipattern-audit";
    const instruction = rendered(decision, { operating_mode: "autonomous" });
    expect(instruction).toContain("decision_summary as one safe sentence");
    expect(instruction).toContain("choice and reason for the person");
    expect(instruction).toContain("without file names or internal values");
    expect(wmf.nodes.find((node) => node.id === decision)).toMatchObject({
      connections: { [route]: id },
    });
    const node = notice(id);
    expect(node.planList).toBe("progress");
    const reason = "The scope changed";
    const message = rendered(id, { [decision]: { decision_summary: reason } });
    expect(message.split(reason)).toHaveLength(2);
    expect(message).not.toMatch(/full_antipattern_audit|\?/);
    expect(node.connections.default).toBe(next);
  });

  test.each([
    ["copy_new", "saving a separate copy"],
    ["admin_override", "replacing the other owner's workflow"],
  ])("the upload notice explains %s without exposing the enum", (upload_method, effect) => {
    const message = rendered("notify-upload-saving", { upload_method });
    expect(message).toContain(effect);
    expect(message).not.toMatch(/copy_new|admin_override/);
  });

  test("the light review on the simple level checks every notification against the reference it reads", () => {
    const text = rendered("review-workflow-minimum", { action_type: "create" });
    expect(text).toContain(`${WORKSPACE}/reference/engine.md → Waiting and notifications`);
    expect(text).toContain("answer four questions");
    expect(text).toMatch(/does every notification's message [^?]*notification content rules/);
    expect(text).toContain(`notification content rules in \`${WORKSPACE}/reference/engine.md\``);
    const review = wmf.nodes.find((node) => node.id === "review-workflow-minimum") as {
      completionCondition: string;
    };
    expect(review.completionCondition).toContain("notification content");
  });

  test.each(["standard", "complex"])(
    "the %s edit review checks every notification even when the audit found no extra repairs",
    (complexity_tier) => {
      const text = rendered("review-workflow-quality", {
        action_type: "edit",
        complexity_tier,
        operating_mode: "interactive",
        workflow_artifact_path: `${WORKSPACE}/workflow.json`,
        additional_edit_scope: "none",
      });
      expect(text).toContain(`${WORKSPACE}/reference/waiting.md → Review`);
      expect(text).toContain(`${WORKSPACE}/reference/engine.md → Waiting and notifications`);
      expect(text).toMatch(/Block violations[^.]*unauthorized effects/);
      expect(text).toMatch(/Block violations[^.]*missing or duplicate notices/);
    },
  );

  test("only one run signals an authorized wait and restricted questions stay in chat", () => {
    const waiting = references.get("reference/waiting.md");
    expect(waiting).toContain("Give a question one owner across parent and child");
    expect(waiting).toContain("`execution action await-user` once on the responsible run");
    expect(waiting).toContain("if signaling is authorized and no gate already owns the question");
    expect(waiting).toContain("With external contact prohibited, ask only in the conversation");
  });

  test("an autonomous upload-error decision never picks a non-standard method on its own", () => {
    const recovery = rendered("handle-upload-error", { operating_mode: "autonomous" });
    const upload = rendered("ask-upload", { operating_mode: "autonomous" });
    expect(recovery).toContain("Do not ask.");
    expect(recovery).toContain("Either requires explicit authority for its actual effect");
    expect(recovery).toContain("Never choose a special method yourself");
    expect(upload).toContain("Without explicit permission decline the relevant operation");
    expect(upload).toContain("Require explicit authority for a copy or administrative replacement");
  });
});
