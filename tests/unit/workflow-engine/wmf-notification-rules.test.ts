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
const directive = (id: string): string =>
  (wmf.nodes.find((node) => node.id === id) as { directive: string }).directive;
const rendered = (id: string, variables: Record<string, unknown>): string =>
  new GraphTemplateProcessor().processDirective(directive(id), {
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
  test.each([
    [
      "the heading is the engine's",
      "opens every message with the flow name and the run's canonical task name, linked to the run page; the message does not repeat them",
    ],
    [
      "task naming uses independent execution-owned identity",
      "uses execution-owned task identity as specified in the canonical identity.md reference. Arbitrary execution notes never determine that heading.",
    ],
    [
      "the list comes from the binding",
      "The plan list comes from the list bound on the working block",
    ],
    ["full at plan ready and every finish", "`full` at plan ready and at every finish"],
    ["no hand-written list", "A message never writes the list by hand"],
    ["no internal values", "No internal value reaches the reader"],
    ["reader lines from one-sentence fields", "a one-sentence field the step writes for a person"],
    [
      "enums worded",
      "an enum value is worded through a template branch or by a message per outcome",
    ],
    [
      "interactive asks before, with explained choices",
      "An interactive run is told before the question, with the choices explained in words",
    ],
    [
      "only genuinely reserved decisions wait in autonomous mode",
      "Never suggest the person needs to act on a delegated choice. A decision reserved for the person is an actual wait in either mode.",
    ],
    [
      "one message after an autonomous decision",
      "announce the ready plan or the agent's decision and reason once on the deciding route",
    ],
    ["the last message goes straight to end", "The run's last message connects straight to `end`"],
    ["the deprecated node too", "The notification content rules above apply to it too"],
  ])("the materialized engine reference states that %s", (_rule, text) => {
    expect(references.get("reference/engine.md")).toContain(text);
  });

  test("the identity guide names the guarded API and keeps notes independent", () => {
    const text = references.get("reference/identity.md");
    expect(text).toContain(
      'Use current execution and task identity revisions if available. For missing revisions request execution({ action: "execution_context", executionId, metadataOnly: true })',
    );
    expect(text).not.toContain('execution({ action: "execution_context", executionId })');
    expect(text).toContain(
      'execution({ action: "update-task-title", executionId, taskTitle, expectedRevision, expectedTaskIdentityRevision })',
    );
    expect(text).toContain("metadataRevisions.taskIdentity");
    expect(text).toContain("They never extract a title from execution.note.");
    expect(text).toContain("Notes remain separately inspectable arbitrary text.");
  });

  test("the light review on the simple level checks every notification against the reference it reads", () => {
    const text = rendered("review-workflow-minimum", { action_type: "create" });
    expect(text).toContain(`Read \`${WORKSPACE}/reference/engine.md\``);
    expect(text).toContain(
      `does every notification's message follow the notification content rules in \`${WORKSPACE}/reference/engine.md\`?`,
    );
    // The check is one of the questions the step must answer, and its completion condition says so.
    expect(text).toContain("Then answer four questions from the requirements and the JSON:");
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
      expect(text).toContain(`${WORKSPACE}/reference/`);
      expect(text).toContain("identity.md, authority.md, validation.md and engine.md");
      expect(text).toContain("waiting.md for decisions or notifications");
      expect(text).toContain(
        "every notification's message following the notification content rules of `reference/engine.md`",
      );
    },
  );

  test("only one run signals an authorized wait and restricted questions stay in chat", () => {
    const waiting = references.get("reference/waiting.md");
    expect(waiting).toContain("Never mark the same question in both parent and child");
    expect(waiting).toContain("use execution action await-user once on the responsible run");
    expect(waiting).toContain("If an external signal is prohibited, ask in the conversation only");
  });

  test("an autonomous upload-error decision never picks a non-standard method on its own", () => {
    const text = directive("handle-upload-error");
    expect(text).toContain("In `autonomous` mode do not ask");
    expect(text).toContain(
      "Never select `copy_new` or `admin_override` on your own: a non-standard method requires the user's explicit authorization of its observable semantics.",
    );
    // The same rule the upload question already carries.
    expect(directive("ask-upload")).toContain(
      "Never select `copy_new` or `admin_override` on your own: a non-standard method requires the user's explicit authorization of its observable semantics.",
    );
  });
});
