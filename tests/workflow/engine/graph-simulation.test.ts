import { describe, expect, test } from "@jest/globals";
import {
  ConditionBuilder,
  GraphSimulation,
  type AgentDirectiveNode,
  type GraphNode,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { TestUtils } from "../../utils/test-helpers.js";

const ask: AgentDirectiveNode = {
  id: "ask",
  type: "agent-directive",
  directive: "Choose a colour",
  completionCondition: "One colour chosen",
  connections: { success: "end" },
};

function workflow(first: GraphNode, ...others: GraphNode[]): WorkflowGraph {
  return {
    ...TestUtils.createSimpleWorkflow(),
    nodes: [
      { id: "start", type: "start", connections: { default: first.id } },
      first,
      ...others,
      { id: "end", type: "end" },
    ],
  };
}

describe("local graph simulation", () => {
  test("a refused answer writes nothing, and two exits to the same node remain distinct", async () => {
    const graph = workflow(
      {
        ...ask,
        // Reusing a schema ID for a retry or the next run must not register it globally.
        inputSchema: {
          $id: "https://example.org/colour",
          type: "object",
          globalInputs: ["colour"],
          required: ["colour"],
        },
        cases: [
          {
            when: ConditionBuilder.equals(ConditionBuilder.contextPath("colour"), "blue"),
            output: "cool",
          },
        ],
        connections: { success: "announce", cool: "announce" },
      },
      {
        type: "user-notification",
        id: "announce",
        message: "You chose {{colour}}",
        connections: { default: "end" },
      },
    );
    graph.variableRegistry = {
      colour: { type: "string", description: "Colour", enum: ["red", "blue"] },
    };
    const run = new GraphSimulation(graph);
    const first = await run.start();
    expect(first).toMatchObject({
      status: "waiting",
      nodeId: "ask",
      schema: { properties: { colour: { enum: ["red", "blue"] } } },
    });
    const refused = await run.advance({ input: { colour: "green" } });
    expect(refused).toMatchObject({
      status: "rejected",
      nodeId: "ask",
      reason: expect.stringContaining("colour"),
      visits: [{ nodeId: "ask", exitKey: null }],
    });
    expect(refused.variables).not.toHaveProperty("colour");
    expect(refused.variables).not.toHaveProperty("ask");
    const next = await run.advance({ input: { colour: "blue" } });
    expect(next).toMatchObject({
      status: "completed",
      visits: [
        { nodeId: "ask", exitKey: "cool", changes: { colour: "blue" } },
        { nodeId: "announce", exitKey: "default" },
        { nodeId: "end", exitKey: null },
      ],
      notifications: [{ nodeId: "announce", text: "You chose blue" }],
    });
    expect(first.variables).not.toHaveProperty("colour");
    const other = new GraphSimulation(graph);
    expect((await other.start()).variables).not.toHaveProperty("colour");
    expect((await other.advance({ input: { colour: "red" } })).visits[0].exitKey).toBe("success");
  });

  test.each(["absent", "end"])("a jump to %s stops without inventing an exit", async (target) => {
    const run = new GraphSimulation(workflow(ask));
    await run.start();
    expect(await run.advance({ teleportTo: target })).toMatchObject({
      status: "stopped",
      nodeId: "ask",
      visits: [],
      reason: expect.stringContaining(target),
    });
  });

  test("teleport presents its own question before a separate answer continues the run", async () => {
    const run = new GraphSimulation(
      workflow(ask, {
        type: "teleport",
        id: "cancel",
        hint: "Cancel the choice",
        directive: "Confirm cancellation",
        completionCondition: "Confirmed",
        connections: { success: "end" },
      }),
    );
    await run.start();
    expect(await run.advance({ teleportTo: "cancel" })).toMatchObject({
      status: "waiting",
      directive: "Confirm cancellation",
      visits: [{ nodeId: "cancel", waited: true, exitKey: null }],
    });
    expect(await run.advance({ input: {} })).toMatchObject({
      status: "completed",
      visits: [{ nodeId: "cancel", exitKey: "success" }, { nodeId: "end" }],
    });
  });

  test("the visit limit interrupts an automatic loop and preserves its exact prefix", async () => {
    const graph = workflow({
      type: "condition",
      id: "count",
      expressions: ["n = n + 1"],
      cases: [
        {
          when: ConditionBuilder.greaterThanOrEqual(ConditionBuilder.contextPath("n"), 5),
          output: "done",
        },
      ],
      connections: { default: "count", done: "end" },
    });
    graph.variableRegistry = { n: { type: "integer", description: "Counter", default: 0 } };
    expect(await new GraphSimulation(graph, { maxVisits: 3 }).start()).toMatchObject({
      status: "stopped",
      reason: expect.stringMatching(/visit limit/i),
      variables: { n: 2 },
      visits: [{ nodeId: "start" }, { changes: { n: 1 } }, { changes: { n: 2 } }],
    });
  });

  test("the same limit counts rejected answers across calls", async () => {
    const run = new GraphSimulation(workflow(ask), { maxVisits: 3 });
    await run.start();
    expect((await run.advance({ input: { unexpected: true } })).status).toBe("rejected");
    expect(await run.advance({ input: {} })).toMatchObject({
      status: "stopped",
      visits: [],
      reason: expect.stringMatching(/visit limit/i),
    });
  });

  test("a missing variable in the completion condition stops before a reply", async () => {
    const run = new GraphSimulation(
      workflow({ ...ask, completionCondition: "Read {{file.name}}" }),
    );
    expect(await run.start()).toMatchObject({
      status: "stopped",
      nodeId: "ask",
      reason: expect.stringContaining("file.name"),
    });
  });

  test("a routing failure on a valid answer cannot satisfy an expected rejection", async () => {
    const run = new GraphSimulation(workflow({ ...ask, expressions: ["ratio = 1 / 0"] }));
    await run.start();
    expect(await run.advance({ input: {} })).toMatchObject({
      status: "stopped",
      nodeId: "ask",
      reason: expect.stringMatching(/expression evaluation failed/i),
    });
  });

  test("runtime data containing reference syntax remains literal, including after a snapshot edit", async () => {
    const graph = workflow(
      { ...ask, directive: "{{topic.text}}", connections: { success: "repeat" } },
      { ...ask, id: "repeat", directive: "{{topic.text}}" },
    );
    const run = new GraphSimulation(graph);
    const first = await run.start({ topic: { text: "{{note:example}}" } });
    expect(first.directive).toBe("{{note:example}}");
    (first.variables.topic as { text: string }).text = "edited";
    expect((await run.advance({ input: {} })).directive).toBe("{{note:example}}");
  });

  test("a note stays literal and cannot leak into another simulation", async () => {
    const graph = workflow({ ...ask, directive: "{{note:brief}}" });
    const value = "{{playbook:@owner/help}}";
    const local = new GraphSimulation(graph, {
      fixtures: { notes: { entries: { brief: { value } } }, playbooks: { "@owner/help": "help" } },
    });
    expect((await local.start()).directive).toBe(value);
    const other = new GraphSimulation(graph, { fixtures: { notes: {} } });
    expect(await other.start()).toMatchObject({
      status: "stopped",
      reason: expect.stringContaining('Missing note fixture for "brief"'),
    });
  });

  test("an explicitly missing note shows a marker until a handler saves it", async () => {
    const graph = workflow(
      { ...ask, directive: "Before {{note:brief}}", connections: { success: "save" } },
      {
        id: "save",
        type: "write-note",
        key: "brief",
        source: "Updated",
        connections: { default: "check" },
      },
      { ...ask, id: "check", directive: "After {{note:brief}}" },
    );
    const run = new GraphSimulation(graph, { fixtures: { notes: { missing: ["brief"] } } });
    expect(await run.start()).toMatchObject({
      status: "waiting",
      directive: "Before [NOTE NOT FOUND: brief]",
    });
    expect(await run.advance({ input: {} })).toMatchObject({
      status: "waiting",
      directive: "After Updated",
    });
  });

  test.each(["{{note:{{name}}}}", "{{playbook:@moira/example}}", "{{runUrl}}"])(
    "an indirect external reference in a materialized file stops before presentation (%s)",
    async (reference) => {
      const graph = workflow({
        id: "guide",
        type: "materialize",
        basePath: "work",
        files: [{ path: "guide.md", from: "source" }],
        connections: { success: "end" },
      });
      graph.variableRegistry = {
        name: { type: "string", description: "Note key", default: "private" },
        source: { type: "string", description: "File source", default: "{{fragment}}" },
        fragment: { type: "string", description: "Instruction", default: reference },
      };
      expect(await new GraphSimulation(graph).start()).toMatchObject({
        status: "stopped",
        nodeId: "guide",
        reason: expect.stringMatching(/external template|runUrl/),
      });
    },
  );

  test("a notification with an external fragment stops without emitting an event", async () => {
    const graph = workflow({
      id: "announce",
      type: "user-notification",
      format: "markdown",
      message: "{{fragment}}",
      connections: { default: "end" },
    });
    graph.variableRegistry = {
      fragment: { type: "string", description: "Notice", default: "{{note:private}}" },
    };
    expect(await new GraphSimulation(graph).start()).toMatchObject({
      status: "stopped",
      nodeId: "announce",
      reason: expect.stringContaining("note:private"),
      notifications: [],
    });
  });

  test("materialization validates its paths and waits for a valid acknowledgement without a grant", async () => {
    const graph = workflow({
      id: "guide",
      type: "materialize",
      basePath: "work",
      files: [{ path: "{{name}}.md", content: "" }],
      connections: { success: "end" },
    });
    const run = new GraphSimulation(graph);
    const first = await run.start({ name: "index" });
    expect(first).toMatchObject({
      status: "waiting",
      directive: expect.stringContaining("index.md"),
    });
    expect(first.directive).not.toContain("curl");
    expect((await run.advance({ input: { delivered: true } })).status).toBe("rejected");
    expect((await run.advance({ input: {} })).status).toBe("completed");
    expect(await new GraphSimulation(graph).start({ name: "{{note:key}}" })).toMatchObject({
      status: "waiting",
      directive: expect.stringContaining("{{note:key}}.md"),
    });
    expect(await new GraphSimulation(graph).start({ name: "../escape" })).toMatchObject({
      status: "stopped",
      reason: expect.stringContaining("unsafe path"),
    });
  });

  test("playbook fixtures are literal and cannot resolve a second external reference", async () => {
    const graph = workflow({ ...ask, directive: "{{playbook:@owner/help}}" });
    const run = new GraphSimulation(graph, {
      fixtures: { playbooks: { "@owner/help": "Read {{note:private}}" } },
    });
    expect(await run.start()).toMatchObject({
      status: "waiting",
      directive: "Read {{note:private}}",
    });
    expect(await new GraphSimulation(graph).start()).toMatchObject({
      status: "stopped",
      reason: expect.stringContaining("external template"),
    });
  });

  test("a materialize path collision after rendering reaches the recovery question", async () => {
    const graph = workflow(
      {
        id: "prepare",
        type: "materialize",
        basePath: "work",
        files: [
          { path: "{{name}}.md", content: "" },
          { path: "same.md", content: "" },
        ],
        connections: { success: "end", error: "ask" },
      },
      ask,
    );
    const result = await new GraphSimulation(graph).start({ name: "same" });
    expect(result).toMatchObject({
      status: "waiting",
      nodeId: "ask",
      variables: { prepare: { error: expect.stringContaining("collision") } },
    });
    expect(result.visits[1]).toMatchObject({ nodeId: "prepare", exitKey: "error" });
  });

  test.each([
    { type: "read-note", filter: { tag: "{{topic}}" }, outputVariable: "items" },
    { type: "write-note", key: "{{topic}}", source: "draft" },
    { type: "upsert-note", keyTemplate: "{{topic}}", value: "draft", search: { tag: "draft" } },
  ] as const)(
    "$type cannot take the service error exit on an unresolved input",
    async (operation) => {
      const graph = workflow(
        { ...operation, id: "notes", connections: { default: "end", error: "ask" } },
        ask,
      );
      const fixtures = { notes: { fail: operation.type } };
      expect(await new GraphSimulation(graph, { fixtures }).start()).toMatchObject({
        status: "stopped",
        nodeId: "notes",
        reason: expect.stringContaining("topic"),
      });
      const failure = await new GraphSimulation(graph, { fixtures }).start({ topic: "draft" });
      expect(failure).toMatchObject({ status: "waiting", nodeId: "ask" });
      expect(failure.visits[1]).toMatchObject({ nodeId: "notes", exitKey: "error" });
    },
  );

  test("a declared workspace failure takes the error exit but an incomplete fixture stops", async () => {
    const graph = workflow(
      {
        id: "prepare",
        type: "materialize",
        basePath: "work",
        files: [{ path: "guide.md", from: "missing" }],
        connections: { success: "end", error: "ask" },
      },
      ask,
    );
    expect(await new GraphSimulation(graph).start()).toMatchObject({
      status: "stopped",
      nodeId: "prepare",
      reason: expect.stringContaining("missing"),
    });
    const result = await new GraphSimulation(graph, {
      fixtures: { materializeError: true },
    }).start();
    expect(result).toMatchObject({
      status: "waiting",
      nodeId: "ask",
      visits: [{ nodeId: "start" }, { nodeId: "prepare", exitKey: "error" }, { nodeId: "ask" }],
    });
  });

  test.each([
    ["partial", "default", "ask", { deliveredChannels: 1 }],
    ["no_configured_channels", "default", "ask", { deliveredChannels: 0 }],
    ["all_failed", "error", "retry", { reason: "delivery_failed" }],
  ] as const)(
    "a %s delivery keeps the authored text and routes by outcome",
    async (notification, exitKey, next, data) => {
      const graph = workflow(
        {
          type: "user-notification",
          id: "notice",
          message: "Saved a draft",
          connections: { default: "ask", error: "retry" },
        },
        ask,
        { ...ask, id: "retry" },
      );
      const result = await new GraphSimulation(graph, { fixtures: { notification } }).start();
      expect(result).toMatchObject({
        status: "waiting",
        nodeId: next,
        variables: { notice: { userNotificationStatus: notification, ...data } },
        notifications: [{ nodeId: "notice", text: "Saved a draft" }],
      });
      expect(result.visits[1]).toMatchObject({ nodeId: "notice", exitKey });
    },
  );

  test("a second Telegram visit needs its own virtual result", async () => {
    const graph = workflow({
      type: "telegram-notification",
      id: "test",
      message: "Hello",
      connections: { default: "test" },
    });
    const run = new GraphSimulation(graph, { fixtures: { telegram: ["sent"] } });
    expect(await run.start()).toMatchObject({
      status: "stopped",
      reason: expect.stringContaining("Missing Telegram fixture"),
      notifications: [{ nodeId: "test", text: "Hello" }],
    });
  });

  const unsupported: GraphNode[] = [
    { type: "read-note", id: "notes", outputVariable: "note", connections: { default: "end" } },
    { type: "lock", id: "approval", reason: "Wait", connections: { unlocked: "end" } },
    {
      type: "subgraph",
      id: "child",
      graphId: "other",
      inputMapping: {},
      outputMapping: {},
      connections: { success: "end" },
    },
    { type: "sample.extension", id: "custom", connections: { success: "end" } },
  ];
  test.each(unsupported)(
    "an unsupported $type node cannot fall through to a live handler",
    async (node) => {
      expect(await new GraphSimulation(workflow(node)).start()).toMatchObject({
        status: "stopped",
        nodeId: node.id,
        reason: expect.stringContaining(node.type),
        visits: [{ nodeId: "start" }],
      });
    },
  );
});
