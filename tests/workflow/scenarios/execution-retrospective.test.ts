import { describe, expect, test } from "@jest/globals";
import {
  AgentMessageQueue,
  GraphExecutionEngine,
  InMemoryRepository,
  MaterializeHandler,
  renderMaterializeFiles,
  type ExecutionContext,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";

const workflow = catalogGraph("execution-retrospective");

const subject_execution_id = "fd7577a1-0780-400a-a828-5d4ec886108f";
const workspace_path = "./moira-ws/execution-retrospective-fd7577a1-20260818-2239";
describe("execution-retrospective", () => {
  test("delivers this retrospective's identity and six separate guides outside the directive body", async () => {
    const materialize = workflow.nodes.find(
      (node) => node.id === "materialize-retrospective-bootstrap",
    );
    if (materialize?.type !== "materialize") throw new Error("Missing retrospective bootstrap");
    const context: ExecutionContext = {
      executionId: "execution-validation-packet",
      workflowId: workflow.id ?? "execution-retrospective",
      userId: "validation-user",
      variables: { workspace_path, subject_execution_id },
      nodeStates: {},
    };
    const registry = workflow.variableRegistry;
    const rendered = await renderMaterializeFiles(materialize, registry, context);
    const guides = {
      "scope.md": registry?.retrospective_reference.default,
      "reconstruction.md": registry?.reconstruction_guide.default,
      "diagnosis.md": registry?.diagnosis_guide.default,
      "review-rules.md": registry?.review_guide.default,
      "report.md": registry?.report_guide.default,
      "proposals.md": registry?.proposal_guide.default,
    };
    expect(Object.fromEntries(rendered.map(({ path, content }) => [path, content]))).toStrictEqual({
      "process-id.txt": context.executionId,
      ...guides,
    });
    const repository = new InMemoryRepository();
    const engine = new GraphExecutionEngine(repository);
    const queue = new AgentMessageQueue();
    const handler = new MaterializeHandler(
      { createMaterializeToken: () => "exact-candidate-token" },
      () => "https://moira.example",
    );
    await handler.execute(materialize, context, queue, repository, engine, undefined, registry);
    const message = queue.flush(context.executionId).messages[0];
    expect(message.type).toBe("directive");
    if (message.type !== "directive") throw new Error("Expected materialize directive");
    expect(message.directive).toContain(workspace_path);
    for (const { path, content } of rendered) {
      expect(message.directive).toContain(path);
      expect(content).toMatch(/\S/u);
    }
    for (const guide of Object.values(guides)) {
      expect(message.directive).not.toContain(String(guide).slice(0, 80));
    }
    expect(message.inputSchema).toEqual({
      type: ["object", "null"],
      additionalProperties: false,
      maxProperties: 0,
    });
    await expect(
      handler.execute(materialize, context, queue, repository, engine, null, registry),
    ).resolves.toMatchObject({ action: "continue", outputPath: "success" });
    const objectContext = { ...context, nodeStates: {} };
    await handler.execute(
      materialize,
      objectContext,
      queue,
      repository,
      engine,
      undefined,
      registry,
    );
    await expect(
      handler.execute(materialize, objectContext, queue, repository, engine, {}, registry),
    ).resolves.toMatchObject({ action: "continue", outputPath: "success" });
  });
});
