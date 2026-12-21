import { describe, expect, test } from "@jest/globals";
import {
  ConditionBuilder,
  type AgentDirectiveNode,
  type GraphNode,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { templateRisks } from "../../helpers/template-paths.js";
import { TestUtils } from "../../utils/test-helpers.js";

const text = { type: "string", description: "Report" } as const;
const ask: AgentDirectiveNode = {
  type: "agent-directive",
  id: "ask",
  directive: "Prepare the report",
  completionCondition: "Answer received",
  connections: { success: "end" },
};
const announce = {
  type: "user-notification",
  id: "show",
  message: "{{report}}",
  connections: { default: "end" },
} as const;

function graph(...nodes: GraphNode[]): WorkflowGraph {
  return {
    ...TestUtils.createSimpleWorkflow(),
    variableRegistry: { report: text },
    nodes: [
      { type: "start", id: "start", connections: { default: nodes[0].id } },
      ...nodes,
      { type: "end", id: "end" },
    ],
  };
}

describe("template reads on possible routes", () => {
  test("only the successful note read guarantees a page of results", () => {
    const reader = { ...announce, message: "{{lookup.records}}" };
    const flow = graph(
      {
        type: "read-note",
        id: "lookup",
        outputVariable: "records",
        connections: { default: "show", error: "failure" },
      },
      reader,
      { ...reader, id: "failure" },
    );
    expect(templateRisks(flow)).toEqual([
      expect.objectContaining({ nodeId: "failure", reference: "lookup.records" }),
    ]);
  });

  test("a join reports the incoming route without a writer and ignores disconnected readers", () => {
    const flow = graph(
      {
        ...ask,
        inputSchema: {
          type: "object",
          properties: { skip: { type: "boolean" } },
          required: ["skip"],
        },
        cases: [
          { when: ConditionBuilder.equals({ contextPath: "ask.skip" }, true), output: "skip" },
        ],
        connections: { success: "prepare", skip: "show" },
      },
      {
        type: "expression",
        id: "prepare",
        expressions: ['report = "Ready"'],
        connections: { default: "checked" },
      },
      {
        ...announce,
        id: "checked",
        message: "{{report}} {{prepare.report}}",
        connections: { default: "show" },
      },
      announce,
      { ...announce, id: "orphan" },
    );
    expect(templateRisks(flow)).toEqual([
      expect.objectContaining({
        nodeId: "show",
        field: "message",
        reference: "report",
        path: ["start", "ask", "show"],
      }),
    ]);
  });

  test("a jump leaves before answering and a teleport's local answer does not replace a global", () => {
    const flow = graph(
      {
        ...ask,
        inputSchema: { type: "object", globalInputs: ["report"], required: ["report"] },
        connections: { success: "show" },
      },
      {
        type: "teleport",
        id: "jump",
        hint: "Skip ahead",
        directive: "{{ask.report}}",
        completionCondition: "Jumped",
        inputSchema: { type: "object", properties: { report: text }, required: ["report"] },
        connections: { success: "finish" },
      },
      announce,
      { ...announce, id: "finish", message: "{{jump.report}} {{report}}" },
    );
    expect(templateRisks(flow)).toEqual([
      expect.objectContaining({
        reference: "ask.report",
        path: ["start", "ask", "jump"],
        reason: expect.stringContaining("Teleport leaves 'ask'"),
      }),
      expect.objectContaining({ reference: "report", path: ["start", "ask", "jump", "finish"] }),
    ]);
  });

  test("an immutable initial choice rules out a connected but impossible branch", () => {
    const flow = graph(
      {
        type: "condition",
        id: "choose",
        cases: [
          { when: ConditionBuilder.equals({ contextPath: "mode" }, "later"), output: "later" },
        ],
        connections: { default: "show", later: "postpone" },
      },
      announce,
      { ...announce, id: "postpone", message: "{{delay}}" },
    );
    flow.variableRegistry = { report: text, delay: text, mode: { ...text, default: "now" } };
    expect(templateRisks(flow).map((r) => r.nodeId)).toEqual(["show"]);
  });

  test("a loop can lose a nested field on replacement even when the first visit has a default", () => {
    const flow = graph({
      ...ask,
      directive: "{{author}} {{start.author}} {{report.title}} {{ask.summary}}",
      inputSchema: {
        type: "object",
        globalInputs: ["report"],
        properties: { summary: text },
        required: ["summary"],
      },
      connections: { success: "ask" },
    });
    flow.nodes[0] = {
      type: "start",
      id: "start",
      connections: { default: "ask" },
      initialData: { variables: { author: { description: "Name", value: "Alice" } } },
    };
    flow.variableRegistry = {
      author: text,
      report: {
        type: "object",
        description: "Draft",
        default: { title: "First" },
        properties: { title: text },
      },
    };
    expect(templateRisks(flow)).toEqual([
      expect.objectContaining({ reference: "report.title", path: ["start", "ask", "ask"] }),
      expect.objectContaining({ reference: "ask.summary", path: ["start", "ask"] }),
    ]);
  });

  test("the first matching case and its complement select different required outputs", () => {
    const flow = graph(
      {
        ...ask,
        inputSchema: {
          type: "object",
          globalInputs: ["report"],
          properties: { blocker: text },
          allOf: [
            {
              if: { required: ["blocker"] },
              then: { not: { required: ["report"] } },
              else: { required: ["report"] },
            },
          ],
        },
        cases: [{ when: ConditionBuilder.exists("ask.blocker"), output: "blocked" }],
        connections: { success: "show", blocked: "hold" },
      },
      { ...announce, message: "{{report}} {{ask.report}}" },
      { ...announce, id: "hold", message: "{{ask.blocker}} {{report}}" },
    );
    expect(templateRisks(flow)).toEqual([
      expect.objectContaining({ reference: "report", path: ["start", "ask", "hold"] }),
    ]);
  });

  test("the default case narrows a required enum and applies the matching conditional schema", () => {
    const flow = graph(
      {
        ...ask,
        inputSchema: {
          type: "object",
          globalInputs: ["report"],
          properties: { choice: { ...text, enum: ["ok", "later"] } },
          required: ["choice"],
          allOf: [
            { if: { properties: { choice: { const: "ok" } } }, then: { required: ["report"] } },
          ],
        },
        cases: [
          { when: ConditionBuilder.equals({ contextPath: "ask.choice" }, "later"), output: "wait" },
        ],
        connections: { success: "show", wait: "hold" },
      },
      announce,
      { ...announce, id: "hold" },
    );
    expect(templateRisks(flow)).toEqual([
      expect.objectContaining({
        nodeId: "hold",
        reference: "report",
        reason: expect.stringContaining("'ask' exit 'wait'"),
      }),
    ]);
  });

  test("a guard suppresses only protected reads, including when text comes from a materialized default", () => {
    const flow = graph(
      {
        type: "materialize",
        id: "write",
        basePath: "{{executionId}}",
        files: [{ path: "{{report}}.txt", from: "instruction" }],
        connections: { success: "ask" },
      },
      {
        ...ask,
        directive:
          "{{#if report}}{{report}}{{/if}} {{#unless report}}none{{else}}{{report}}{{/unless}} \\{{report}}",
        completionCondition: "{{#eq report ''}}{{report}}{{/eq}}",
        inputSchema: {
          type: "object",
          properties: { comment: { ...text, description: "{{report}}" } },
        },
      },
    );
    flow.variableRegistry = {
      report: text,
      enabled: { ...text, default: "yes" },
      instruction: {
        ...text,
        default: "{{#neq report ''}}{{report}}{{/neq}} {{#if enabled}}{{ask.comment}}{{/if}}",
      },
    };
    expect(templateRisks(flow).map(({ field, reference }) => [field, reference])).toEqual([
      ["files[0].path", "report"],
      ["variableRegistry.instruction.default", "ask.comment"],
      ["completionCondition", "report"],
    ]);
  });

  test("a guarded read needs the matching obligation on every writer of the choice", () => {
    const guarded = "{{#eq mode 'file'}}{{report}}{{/eq}}";
    const choice = {
      ...ask,
      inputSchema: {
        type: "object" as const,
        globalInputs: ["mode", "report"],
        allOf: [
          {
            if: { properties: { mode: { const: "file" } }, required: ["mode"] },
            then: { required: ["report"] },
          },
        ],
      },
      connections: { success: "show" },
    };
    const flow = graph(choice, { ...announce, message: guarded });
    flow.variableRegistry = { report: text, mode: { ...text, default: "inline" } };
    expect(templateRisks(flow)).toEqual([]);
    flow.nodes[2] = announce;
    expect(templateRisks(flow)).toEqual([expect.objectContaining({ reference: "report" })]);
    flow.nodes[2] = { ...announce, message: guarded };
    flow.nodes[1] = { ...choice, inputSchema: { ...choice.inputSchema, allOf: [] } };
    expect(templateRisks(flow)).toEqual([expect.objectContaining({ reference: "report" })]);
    flow.nodes[1] = { ...choice, connections: { success: "override" } };
    flow.nodes.push({
      type: "expression",
      id: "override",
      expressions: ['mode = "file"'],
      connections: { default: "show" },
    });
    expect(templateRisks(flow)).toEqual([expect.objectContaining({ reference: "report" })]);
  });

  test("a required array may be empty while each visits only actual items", () => {
    const flow = graph(
      {
        ...ask,
        inputSchema: {
          type: "object",
          properties: {
            rows: {
              type: "array",
              items: { type: "object", properties: { id: text, title: text }, required: ["id"] },
            },
          },
          required: ["rows"],
        },
        connections: { success: "show" },
      },
      {
        ...announce,
        message: "{{ask.rows[0].id}} {{#each ask.rows}}{{id}} {{this.title}}{{/each}}",
      },
    );
    expect(templateRisks(flow).map((r) => r.reference)).toEqual([
      "ask.rows[0].id",
      "ask.rows[].title",
    ]);
  });
});
