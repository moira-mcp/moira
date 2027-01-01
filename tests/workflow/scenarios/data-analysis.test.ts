import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { resumeEarlierQuestion } from "../../helpers/resume-earlier-question.js";

const workflow = catalogGraph("data-analysis");
const revisedDecision = "Decide whether the checkout change is ready for a full launch";

describe("data-analysis", () => {
  test.each([
    ["approve-problem", "revise-problem"],
    ["approve-final", "revise-final-from-feedback"],
  ] as const)(
    "a 2.2.0 pause at %s keeps its question and takes current feedback",
    async (nodeId, correction) => {
      const feedback = "Evaluate a full launch instead of a controlled one.";
      const { question, next, resumed, advance, read } = await resumeEarlierQuestion(workflow, {
        fixture: "data-analysis-2.2.0",
        nodeId,
        gateWaitingAfterUpdate: true,
        caseId: "reopen-" + nodeId,
        variables: {
          analysis_rules: workflow.variableRegistry!.analysis_rules.default,
          analysis_review: workflow.variableRegistry!.analysis_review.default,
        },
      });
      expect(question).toContain(workflow.variableRegistry!.analysis_rules.default);
      expect(workflow.nodes.find((node) => node.id === nodeId)).toMatchObject({
        humanGate: { label: expect.any(String), notify: "off" },
      });
      expect(resumed.currentNodeId).toBe(correction);
      expect(next).toContain(feedback);
      await advance();
      await advance();
      const reopened = await read();
      expect(reopened).toMatchObject({
        currentNodeId: "approve-problem",
        gateWaiting: true,
        globalContext: { variables: { decision_context: revisedDecision } },
      });
      expect(reopened.visits?.slice(-2)).toMatchObject([
        { nodeId: "notify-approve-problem" },
        { nodeId: "approve-problem" },
      ]);
    },
  );
});
