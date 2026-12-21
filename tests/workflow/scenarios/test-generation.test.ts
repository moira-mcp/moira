import { GraphValidator } from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";

test("test-generation validates and keeps notifications provider-neutral", async () => {
  const graph = catalogGraph("test-generation");
  expect(await new GraphValidator().validateWorkflow(graph)).toMatchObject({
    valid: true,
    errors: [],
  });
  expect(graph.nodes.some((node) => node.type === "telegram-notification")).toBe(false);
});
