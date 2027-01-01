import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { resumeEarlierQuestion } from "../../helpers/resume-earlier-question.js";

const workflow = catalogGraph("content-creation");
describe("content-creation", () => {
  test("a 2.2.1 acceptance pause takes rework on the same visit without a new reminder", async () => {
    const request = "Separate customer assertions from verified claims.";
    const { question, next, resumed, advance, read } = await resumeEarlierQuestion(workflow, {
      fixture: "content-creation-2.2.1",
      nodeId: "interactive-acceptance",
      gateWaitingAfterUpdate: true,
      caseId: "evidence-feedback-with-renewed-permission",
    });
    expect(question).toContain("The reviewed text deliverable supports the stated audience use.");
    expect(question).toContain("delivery-rules.md");
    const gate = workflow.nodes.find((node) => node.id === "interactive-acceptance");
    expect(gate?.type === "agent-directive" && gate.humanGate).toEqual({
      label: expect.any(String),
      notify: "off",
    });
    expect(resumed.currentNodeId).toBe("build-evidence");
    expect(next).toContain(request);
    do {
      await advance();
    } while ((await read()).currentNodeId !== "interactive-acceptance");
    const reopened = await read();
    expect(reopened).toMatchObject({
      currentNodeId: "interactive-acceptance",
      gateWaiting: true,
    });
    expect(reopened.visits?.slice(-2)).toMatchObject([
      { nodeId: "notify-interactive-acceptance" },
      { nodeId: "interactive-acceptance" },
    ]);
  });
});
