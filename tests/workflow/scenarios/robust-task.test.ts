import {
  AgentMessageQueue,
  GraphExecutionEngine,
  InMemoryRepository,
  MaterializeHandler,
  renderMaterializeFiles,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";

function node(workflow: WorkflowGraph, id: string): any {
  const result = workflow.nodes.find((candidate) => candidate.id === id);
  if (!result) throw new Error(`Missing workflow node: ${id}`);
  return result;
}

const replacements = [
  "revise-plan",
  "replan-from-plan-review",
  "replan-from-plan-reassess",
  "replan-from-verdict",
  "replan-from-step-reassess",
  "replan-from-decision",
  "replan-from-final-review",
  "replan-from-final-reassess",
  "replan-from-reality",
];

describe("Robust Task cause-aware contract", () => {
  const workflow = catalogGraph("robust-task", { baseDir: process.env.TASK_IDENTITY_CATALOG_DIR });

  test("preserves the recovery, review and delivery contracts", () => {
    const serialized = JSON.stringify(workflow);
    for (const removed of [
      "criteria_review_round",
      "jsonFingerprint",
      "operation_state",
      "fingerprint",
      "proof_token",
      "source_epoch",
    ]) {
      expect(serialized).not.toContain(removed);
    }

    expect(node(workflow, "initialize-workspace").directive).toContain("process-id.txt");

    const materialize = node(workflow, "materialize-workflow-guide");
    expect(materialize).toMatchObject({
      type: "materialize",
      basePath: "{{workspace_path}}",
      progressNodeId: "intake",
    });
    // The scenarios observe when approval is required and when each decision is announced.
    expect(workflow.variableRegistry?.operating_mode?.enum).toEqual(["autonomous", "interactive"]);
    expect(node(workflow, "review-plan").inputSchema.properties.review_outcome.enum).toEqual([
      "pass",
      "repair",
      "replan",
      "blocked",
    ]);
    expect(node(workflow, "review-step").inputSchema.properties.repair_owner.enum).toEqual([
      "result",
      "evidence_projection",
    ]);
    expect(node(workflow, "repair-step").inputSchema.properties.repair_outcome.enum).toEqual([
      "changed",
      "reassess",
      "blocked",
      "not_reproduced",
    ]);
    expect(node(workflow, "final-review").inputSchema.properties.repair_owner.enum).toEqual([
      "deliverable",
      "evidence_projection",
    ]);
    expect(node(workflow, "ask-retry-decision").inputSchema.properties.decision.enum).toEqual([
      "retry",
      "replan",
      "finish_incomplete",
    ]);

    for (const writer of ["fix-plan", ...replacements]) {
      expect(node(workflow, writer).inputSchema.xPreservePlanPrefix).toMatchObject({
        planProperty: "plan_steps",
        boundaryContextProperty: "step_index",
      });
    }

    expect(node(workflow, "end").finalOutput).toEqual([
      "workspace_path",
      "delivery_file",
      "delivery_status",
      "summary",
    ]);
  });

  test("each role gets the relevant workspace guides, including on return", () => {
    const intake = node(workflow, "initialize-workspace").directive;
    expect(intake).toContain("task-requirements.md");
    expect(intake).not.toContain("assignment.md");
    const planning = ["assignment", "planning", "decisions", "retry"];
    const work = ["assignment", "work", "decisions", "retry"];
    const readers = [
      [["create-plan"], planning],
      [["approve-plan"], ["assignment"]],
      [
        ["review-plan", "fix-plan"],
        [...planning, "revision", "review"],
      ],
      [replacements, [...planning, "revision"]],
      [["execute-step"], work],
      [
        ["review-step", "repair-step", "final-review", "fix-final-review"],
        [...work, "review"],
      ],
      [
        ["ask-plan-review-limit", "ask-retry-decision", "ask-final-review-limit"],
        ["assignment", "retry"],
      ],
      [["teleport-replan"], ["assignment", "decisions", "retry"]],
      [
        ["deliver-result", "deliver-incomplete"],
        ["assignment", "delivery"],
      ],
    ];
    for (const [owners, topics] of readers) {
      for (const owner of owners) {
        const { directive } = node(workflow, owner);
        expect(directive).toContain("{{workspace_path}}");
        expect(directive).not.toContain("workflow-guide.md");
        expect(directive.includes("delivery.md")).toBe(topics.includes("delivery"));
        for (const topic of topics) expect(directive).toContain(`${topic}.md`);
      }
    }
  });

  test("planning waits for all task guides in the intake workspace, including on retry", async () => {
    const materialize = node(workflow, "materialize-workflow-guide");
    const repository = new InMemoryRepository();
    const engine = new GraphExecutionEngine(repository);
    const context = {
      variables: { workspace_path: "./moira-ws/robust-task-example-20260821-2300/" },
      nodeStates: {},
      executionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workflowId: workflow.id ?? "workflow",
      userId: "workflow-test-user",
    };
    const handler = new MaterializeHandler(
      { createMaterializeToken: () => "materialize-token" },
      () => "https://moira.example",
    );

    const topics = [
      "assignment",
      "decisions",
      "planning",
      "revision",
      "work",
      "review",
      "retry",
      "delivery",
    ];
    const files = await renderMaterializeFiles(materialize, workflow.variableRegistry, context);
    expect(files).toHaveLength(topics.length);
    for (const topic of topics) {
      const content = workflow.variableRegistry?.[`${topic}_guide`]?.default;
      expect(content).toMatch(/\S/u);
      expect(files).toContainEqual({ path: `${topic}.md`, content });
    }

    // A grant does not confirm extraction. Present the same step again without a completion.
    for (let presentation = 0; presentation < 2; presentation++) {
      const queue = new AgentMessageQueue();
      const result = await handler.execute(
        materialize,
        context,
        queue,
        repository,
        engine,
        undefined,
        workflow.variableRegistry,
      );
      expect(result.action).toBe("pause");
      expect(result.outputPath).toBeUndefined();
      const message = queue.peekNext();
      expect(message).toMatchObject({
        nodeId: "materialize-workflow-guide",
        directive: expect.stringContaining(context.variables.workspace_path),
      });
      for (const { path } of files) {
        expect(message).toMatchObject({ directive: expect.stringContaining(path) });
      }
    }

    const failingHandler = new MaterializeHandler({
      createMaterializeToken: () => {
        throw new Error("materialize grant unavailable");
      },
    });
    await expect(
      failingHandler.execute(
        materialize,
        context,
        new AgentMessageQueue(),
        repository,
        engine,
        undefined,
        workflow.variableRegistry,
      ),
    ).rejects.toThrow("materialize grant unavailable");
  });
});
