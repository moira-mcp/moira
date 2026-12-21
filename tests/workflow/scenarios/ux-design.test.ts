import { catalogGraph } from "../../helpers/catalog-graphs.js";

const workflow = catalogGraph("ux-design");
describe("ux-design", () => {
  test("only clarification and approval wait for a person, without notifications", () => {
    const gates = Object.fromEntries(
      workflow.nodes.flatMap((node) => {
        if (node.type !== "agent-directive" || !node.humanGate) return [];
        const { notify, remindAfter, when } = node.humanGate;
        return [[node.id, { notify, remindAfter, when }]];
      }),
    );
    expect(gates).toEqual({
      "clarify-inputs": { notify: "off" },
      "present-for-approval": { notify: "off" },
    });
  });
});
