import { GraphExecutionEngine, MaterializeHandler } from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { resumeEarlierQuestion } from "../../helpers/resume-earlier-question.js";

const workflow = catalogGraph("content-creation");
const sentinel = "No active revision request.";
const completion = {
  completion_outcome: "ready",
  result_status: "complete",
  content_summary: "The reviewed text deliverable supports the stated audience use.",
  limitation_summary: "Evidence and applicability limits remain explicit.",
  revision_request: sentinel,
};

const intake = {
  intake_outcome: "ready",
  operating_mode: "autonomous",
  content_goal: "Launch the authorized offer to the stated audience.",
  content_use: "Generate qualified demo requests.",
  content_scope: ["Landing page", "Email"],
};
const interactive = {
  ...intake,
  operating_mode: "interactive",
  content_scope: [
    "Email",
    "Owner permits a private acceptance signal with a neutral title and link.",
  ],
};
const preparation = {
  "initialize-contract": { contract_outcome: "ready" },
  "frame-brief": { brief_outcome: "ready", revision_request: sentinel },
  "build-evidence": { evidence_status: "ready", revision_request: sentinel },
  "create-content": { package_outcome: "ready", revision_request: sentinel },
  "complete-content": completion,
  "validate-package": { validation_outcome: "pass" },
};

function configureMaterialize(engine: GraphExecutionEngine): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, MaterializeHandler> })
    .nodeHandlers;
  handlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "token" },
      () => "https://moira.example",
    ),
  );
}

describe("content-creation", () => {
  test("a 2.2.1 acceptance pause takes rework on the same visit without a new reminder", async () => {
    const request = "Separate customer assertions from verified claims.";
    const { question, next, resumed, step, read } = await resumeEarlierQuestion(workflow, {
      fixture: "content-creation-2.2.1",
      nodeId: "interactive-acceptance",
      gateWaitingAfterUpdate: true,
      engineSetup: configureMaterialize,
      answers: [interactive, undefined, ...Object.values(preparation), { review_outcome: "pass" }],
      response: { user_decision: "rework", rework_owner: "evidence", revision_request: request },
    });
    expect(question).toContain(completion.content_summary);
    expect(question).toContain("delivery-rules.md");
    const gate = workflow.nodes.find((node) => node.id === "interactive-acceptance");
    expect(gate?.type === "agent-directive" && gate.humanGate).toEqual({
      label: expect.any(String),
      notify: "off",
    });
    expect(resumed.currentNodeId).toBe("build-evidence");
    expect(next).toContain(request);
    await step(preparation["build-evidence"]);
    await step(preparation["create-content"]);
    await step({ ...completion, content_summary: "Only verified claims remain in the email." });
    await step(preparation["validate-package"]);
    await step({ review_outcome: "pass", question_notice: true });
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
