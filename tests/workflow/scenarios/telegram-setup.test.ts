import { catalogGraph } from "../../helpers/catalog-graphs.js";

test("Telegram setup keeps credentials out of answers, outputs and templates", () => {
  const graph = catalogGraph("telegram-setup");
  for (const node of graph.nodes) {
    if (node.type === "end") {
      expect(node.finalOutput?.join(" ") ?? "").not.toMatch(/bot_token|chat_id/i);
    }
    if (node.type === "agent-directive" || node.type === "teleport") {
      expect(JSON.stringify(node.inputSchema ?? {})).not.toMatch(/"(bot_token|chat_id)"/i);
      expect(node.directive).not.toMatch(/\{\{[^}]*bot_token/i);
    }
  }
});
