import { describe, expect, it } from "@jest/globals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  MCP_TOOLS_REVISION,
  MCP_TOOL_NAMES,
  TOOL_DEFINITIONS,
  INTERNAL_TOOL_DEFINITIONS,
  PUBLIC_TOOL_SCHEMAS,
  resolvePublicTool,
  computeContractRevision,
  computeToolContractRevision,
  getToolContractProjection,
  getToolJsonSchema,
  getToolOperations,
  getToolReferenceModel,
  resolveToolDescription,
  renderToolReference,
  type McpToolName,
} from "../../../packages/mcp-server/src/tools/tool-definitions.js";
import { WORKSPACE_TOOL_SCHEMAS } from "../../../packages/mcp-server/src/tools/workspace-tool-contract.js";
import { encodeReference } from "@mcp-moira/shared/workspace-references";
import { registerTools } from "../../../packages/mcp-server/src/tools/register-tools.js";
import {
  TOOL_BINDINGS,
  invokeToolDefinition,
} from "../../../packages/mcp-server/src/tools/tool-bindings.js";
import {
  getRequestContext,
  runWithContext,
  updateContext,
} from "@mcp-moira/shared/logging/context";
import { toolFailure } from "../../../packages/mcp-server/src/core/tool-failure.js";
import { NotFoundError } from "../../../packages/shared/src/errors/app-error.js";
import { WorkflowNotFoundError } from "../../../packages/shared/src/errors/domain-errors.js";
import { publicToolLogContext } from "../../../packages/mcp-server/src/tools/public-tool-contract.js";
import { afterAll as closeAfterSuite } from "@jest/globals";
import { createTestMoira } from "../../fixtures/runtime.js";
const fixtureApp = createTestMoira();
closeAfterSuite(() => fixtureApp.close());

function captureLoggerRecords() {
  const emitted: Array<{ level: string; message: string; error: unknown; meta?: unknown }> = [];
  const record = (level: string) => (message: string, error?: unknown, meta?: unknown) => {
    emitted.push({ level, message, error, meta });
  };
  return { emitted, logger: { error: record("error"), warn: record("warn") } };
}

function withBinding(
  name: keyof typeof TOOL_BINDINGS,
  binding: (typeof TOOL_BINDINGS)[keyof typeof TOOL_BINDINGS],
) {
  const local = { ...TOOL_BINDINGS, [name]: binding };
  return (definition: Parameters<typeof invokeToolDefinition>[0], params: unknown) =>
    invokeToolDefinition(definition, params, fixtureApp.resolve("tools"), local);
}

function dereferenceLocalJsonSchema(schema: unknown): unknown {
  const root = structuredClone(schema) as Record<string, unknown>;

  const resolvePointer = (pointer: string): unknown =>
    pointer
      .slice(2)
      .split("/")
      .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
      .reduce<unknown>((value, part) => (value as Record<string, unknown>)[part], root);

  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== "object") return value;
    const record = value as Record<string, unknown>;
    if (typeof record.$ref === "string" && record.$ref.startsWith("#/")) {
      return visit(resolvePointer(record.$ref));
    }
    return Object.fromEntries(Object.entries(record).map(([key, nested]) => [key, visit(nested)]));
  };

  return visit(root);
}

function getRenderedToolSchema(reference: string, name: string): unknown {
  const toolHeading = new RegExp("^#{2,3} `" + name + "`$", "m");
  const start = reference.search(toolHeading);
  if (start < 0) throw new Error(`Missing rendered tool section: ${name}`);
  const schemaFence = reference.indexOf("```json\n", start);
  if (schemaFence < 0) throw new Error(`Missing rendered schema: ${name}`);
  const schemaStart = schemaFence + "```json\n".length;
  const schemaEnd = reference.indexOf("\n```", schemaStart);
  if (schemaEnd < 0) throw new Error(`Unterminated rendered schema: ${name}`);
  return JSON.parse(reference.slice(schemaStart, schemaEnd));
}

async function inspectPublishedContract(instructions: string, context?: { agent?: string }) {
  const server = new McpServer(
    { name: "tool-description-test", version: "1.0.0" },
    { capabilities: { tools: {} }, instructions },
  );
  registerTools(
    server,
    context,
    () => null,
    (definition, params) => invokeToolDefinition(definition, params, fixtureApp.resolve("tools")),
    fixtureApp.resolve("toolLogger"),
  );

  const client = new Client(
    { name: "tool-description-client", version: "1.0.0" },
    { capabilities: {} },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return {
      instructions: client.getInstructions(),
      tools: (await client.listTools()).tools,
    };
  } finally {
    await client.close();
    await server.close();
  }
}

describe("MCP tool definitions", () => {
  it("lets a client discover every argument from a single matching action", async () => {
    const { tools } = await inspectPublishedContract("action selection");
    const duplicates: string[] = [];
    for (const tool of tools) {
      const seen = new Set<string>();
      for (const branch of (tool.inputSchema.anyOf ?? []) as {
        properties: { action: { const: string } };
      }[]) {
        const action = branch.properties.action.const;
        if (seen.has(action)) duplicates.push(`${tool.name}.${action}`);
        seen.add(action);
      }
    }
    expect(duplicates).toEqual([]);
  });

  it("publishes the same admissible argument combinations that the server accepts", () => {
    const run = { action: "step", processId: "run", attemptId: "attempt" };
    const start = { action: "prepare", workflowId: "flow", parentExecutionId: "none" };
    const tagUpdate = { action: "update-tags", executionId: "run", expectedRevision: 0 };
    const guardedTags = { ...tagUpdate, expectedTagsRevision: "a".repeat(64) };
    const ask = { action: "await-user", executionId: "run" };
    const move = { action: "move-node", workflowId: "flow", nodeId: "node" };
    const resolve = {
      action: "reconciliation_resolve",
      reference: "ref",
      selection: "current",
      revision: "a".repeat(64),
      rationale: "Use edited definition",
    };
    const cases: [McpToolName, Record<string, unknown>, boolean][] = [
      ["execution", run, true],
      ["execution", { ...run, processId: "   " }, false],
      ["execution", { ...run, attemptId: "" }, false],
      ["execution", { ...run, attemptId: "  ", teleportTo: "revise" }, false],
      ["execution", { ...run, input: null }, true],
      ["execution", { ...run, teleportTo: "revise" }, true],
      ["execution", { ...run, teleportTo: "revise", input: false }, false],
      ["execution", { ...run, teleportTo: "" }, false],
      ["execution", { ...run, teleportTo: "  " }, false],
      ["execution", { ...ask, question: "Proceed?", options: ["yes"] }, true],
      ["execution", { ...ask, resolve: true }, true],
      ["execution", { ...ask, resolve: true, options: ["no"] }, false],
      ["execution", { ...ask, resolve: true, question: "Proceed?" }, false],
      ["execution", ask, false],
      ["execution", { ...start, skipTelegramCheck: true }, true],
      ["execution", { ...start, skipNotificationCheck: false }, true],
      ["execution", { ...start, skipNotificationCheck: true, skipTelegramCheck: true }, true],
      ["execution", { ...start, skipNotificationCheck: false, skipTelegramCheck: true }, false],
      ["execution", { ...start, tags: ["release"] }, true],
      ["execution", { ...start, tags: ["  "] }, false],
      [
        "execution",
        { action: "execute", startAttemptId: "00000000-0000-4000-8000-000000000000", tags: [] },
        false,
      ],
      [
        "execution",
        { action: "executions", tags: ["project", "release"], status: ["locked"] },
        true,
      ],
      ["execution", { action: "executions", tags: Array(11).fill("project") }, false],
      ["execution", { ...guardedTags, tags: [] }, true],
      ["execution", { ...guardedTags, tags: ["project"] }, true],
      ["execution", guardedTags, false],
      ["execution", { ...tagUpdate, tags: [] }, false],
      [
        "execution",
        {
          action: "update-tags",
          executionId: "run",
          tags: [],
          expectedTagsRevision: "a".repeat(64),
        },
        false,
      ],
      ["workflow", { ...move, afterNodeId: "next" }, true],
      ["workflow", { ...move, targetIndex: 0 }, true],
      ["workflow", { ...move, targetIndex: 0, afterNodeId: "next" }, false],
      ["workflow", move, false],
      ["workflow", resolve, true],
      ["workflow", { ...resolve, mergedGraph: {}, visibility: "private" }, true],
      ["workflow", { ...resolve, mergedGraph: {} }, false],
      ["workflow", { ...resolve, visibility: "public" }, false],
      [
        "workflow",
        { ...resolve, selection: "incoming", mergedGraph: {}, visibility: "public" },
        false,
      ],
      ["settings", { action: "get" }, true],
      ["settings", { action: "get", key: "language" }, true],
      ["settings", { action: "get", category: "notifications" }, true],
      ["settings", { action: "get", category: "notifications", key: "language" }, false],
    ];
    const ajv = new Ajv({ strict: false, validateFormats: false });
    for (const name of ["execution", "workflow", "settings"] as const) {
      const definition = TOOL_DEFINITIONS.find((tool) => tool.name === name)!;
      const validate = ajv.compile(getToolJsonSchema(definition));
      for (const [, args, valid] of cases.filter(([tool]) => tool === name)) {
        expect({
          args,
          catalog: validate(args),
          server: definition.schema.safeParse(args).success,
        }).toEqual({ args, catalog: valid, server: valid });
      }
    }
  });

  it("retains omitted node update fields in the established workflow transport contract", () => {
    const input = {
      action: "edit",
      workflowId: "flow",
      changes: { updateNodes: [{ nodeId: "node" }] },
    };
    expect(PUBLIC_TOOL_SCHEMAS.workflow.parse(input)).toEqual(input);
    const definition = TOOL_DEFINITIONS.find((tool) => tool.name === "workflow")!;
    const ajv = new Ajv({ strict: false });
    (addFormats as unknown as (instance: Ajv) => void)(ajv);
    expect(ajv.compile(getToolJsonSchema(definition))(input)).toBe(true);
  });

  it("accepts native and stringified workflow objects through the registered SDK without losing fields", async () => {
    const workflow = {
      metadata: { name: "Flow", version: "1.0.0", description: "Flow", custom: false },
      nodes: [{ id: "end", type: "end" }],
      custom: { retained: 0 },
    };
    const received: unknown[] = [];
    const invoke = withBinding("manage", async (params: unknown) => {
      received.push(params);
      return { success: true, data: "retained" };
    });
    const server = new McpServer(
      { name: "autoparse", version: "1" },
      { capabilities: { tools: {} } },
    );
    registerTools(server, undefined, () => null, invoke, fixtureApp.resolve("toolLogger"));
    const client = new Client({ name: "autoparse-client", version: "1" }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      for (const value of [workflow, JSON.stringify(workflow)]) {
        const result = await client.callTool({
          name: "workflow",
          arguments: { action: "validate", workflow: value },
        });
        expect(result.isError).not.toBe(true);
      }
      expect(received).toEqual([
        { action: "validate", workflow },
        { action: "validate", workflow },
      ]);
      const rejected = await client.callTool({
        name: "workflow",
        arguments: { action: "validate", workflow: JSON.stringify(workflow), overwrite: true },
      });
      expect(rejected.isError).toBe(true);
      expect(received).toHaveLength(2);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("retains the complete authored graph through the actual grouped binding", async () => {
    const workflow = {
      metadata: {
        name: "Flow",
        version: "1.0.0",
        description: "Flow",
        schemaVersion: 2,
        authorExtension: { value: false },
      },
      nodes: [
        { id: "start", type: "start", connections: { default: "end" } },
        { id: "end", type: "end" },
      ],
      authorExtension: { value: 0 },
      variableRegistry: { flag: { type: "boolean", description: "Flag", default: false } },
    };
    let received: unknown;
    const invoke = withBinding("manage", async (params: unknown) => {
      received = params;
      return { success: true, data: "retained" };
    });
    const definition = TOOL_DEFINITIONS.find((tool) => tool.name === "workflow")!;
    await invoke(definition, { action: "validate", workflow });
    expect(received).toEqual({ action: "validate", workflow });
  });
  it("rejects missing values and cross-action fields while retaining actual false, null and empty text", () => {
    for (const value of [null, false, 0, ""]) {
      expect(
        PUBLIC_TOOL_SCHEMAS.workflow.safeParse({
          action: "set-variable",
          workflowId: "flow",
          variableName: "value",
          variableValue: value,
        }).success,
      ).toBe(true);
      expect(
        PUBLIC_TOOL_SCHEMAS.execution.safeParse({
          action: "set-variable",
          executionId: "run",
          variableName: "value",
          variableValue: value,
          expectedRevision: 0,
          expectedContextRevision: "a".repeat(64),
        }).success,
      ).toBe(true);
      expect(
        PUBLIC_TOOL_SCHEMAS.settings.safeParse({ action: "set", key: "key", value }).success,
      ).toBe(true);
    }
    const invalid: Array<[McpToolName, unknown]> = [
      ["workflow", { action: "set-variable", workflowId: "flow", variableName: "value" }],
      [
        "execution",
        {
          action: "set-variable",
          executionId: "run",
          variableName: "value",
          expectedRevision: 0,
          expectedContextRevision: "a".repeat(64),
        },
      ],
      ["settings", { action: "set", key: "key" }],
      ["settings", { action: "get", key: "key", category: "notifications" }],
      ["settings", { action: "list", value: false }],
      ["workflow", { action: "get", workflowId: "flow", overwrite: true }],
      ["workflow", { action: "validate", workflowId: "flow" }],
      ["workflow", { action: "edit", workflowId: "flow", changes: {} }],
      [
        "workflow",
        {
          action: "move-node",
          workflowId: "flow",
          nodeId: "node",
          targetIndex: 0,
          afterNodeId: "other",
        },
      ],
      [
        "execution",
        { action: "step", processId: "run", attemptId: "attempt", input: {}, teleportTo: "target" },
      ],
      [
        "execution",
        {
          action: "prepare",
          workflowId: "flow",
          parentExecutionId: "none",
          skipNotificationCheck: true,
          skipTelegramCheck: false,
        },
      ],
      [
        "execution",
        { action: "await-user", executionId: "run", question: "Question?", resolve: true },
      ],
      ["execution", { action: "unlock", executionId: "run", reason: "reason" }],
      ["notes", { action: "delete", key: "key", value: "ignored" }],
      ["playbooks", { action: "restore", name: "name", revision: 1, owner: "other" }],
      ["artifacts", { action: "upload", name: "report", content: "" }],
      ["artifacts", { action: "update", uuid: "id", content: "html", executionId: "ignored" }],
    ];
    for (const [name, input] of invalid)
      expect(PUBLIC_TOOL_SCHEMAS[name].safeParse(input).success).toBe(false);
    expect(
      PUBLIC_TOOL_SCHEMAS.notes.safeParse({ action: "save", key: "key", value: "" }).success,
    ).toBe(true);
    expect(
      PUBLIC_TOOL_SCHEMAS.playbooks.safeParse({ action: "save", name: "name", content: "" })
        .success,
    ).toBe(true);
    expect(
      PUBLIC_TOOL_SCHEMAS.workflow.safeParse({
        action: "clone-node",
        workflowId: "flow",
        nodeId: "node",
      }).success,
    ).toBe(true);
    expect(
      PUBLIC_TOOL_SCHEMAS.workflow.safeParse({ action: "revoke-invite", inviteId: "invite" })
        .success,
    ).toBe(true);
  });

  it("keeps conditional native schema valid before and after root-only client path masking", () => {
    const workspace = encodeReference("workspace", {
      resourceId: "00000000-0000-4000-8000-000000000001",
      provider: "github-codespaces",
      generation: 1,
    });
    const file = {
      file_id: "file_Example",
      download_url: "https://files.oaiusercontent.com/private-signature",
    };
    const definition = TOOL_DEFINITIONS.find((tool) => tool.name === "codespace_terminal")!;
    const schema = getToolJsonSchema(definition);
    const ajv = new Ajv({ strict: false });
    (addFormats as unknown as (instance: Ajv) => void)(ajv);
    const validate = ajv.compile(schema);
    const run = { action: "run", workspace, command: { argv: ["cat"] } };
    const native = { ...run, action: "run_native", stdin_file: file };
    expect(validate(run)).toBe(true);
    expect(validate(native)).toBe(true);
    expect(validate({ ...run, stdin_file: file })).toBe(false);
    expect(validate({ ...native, stdin_file: undefined })).toBe(false);
    expect(validate({ ...native, stdin_file: "/tmp/input" })).toBe(false);
    const masked = structuredClone(schema) as unknown as Record<string, unknown> & {
      properties: Record<string, unknown>;
    };
    masked.properties.stdin_file = { type: "string" };
    const validateMasked = ajv.compile(masked);
    expect(validateMasked({ ...native, stdin_file: "/tmp/input" })).toBe(true);
    expect(validateMasked({ ...run, stdin_file: "/tmp/input" })).toBe(false);
    expect(validateMasked(native)).toBe(false);
    expect(
      PUBLIC_TOOL_SCHEMAS.codespace_terminal.safeParse({ ...native, stdin_file: "/tmp/input" })
        .success,
    ).toBe(false);
  });

  it("routes lifecycle and grouped actions without forwarding selectors or private data to generic logs", () => {
    const workspace = encodeReference("workspace", {
      resourceId: "00000000-0000-4000-8000-000000000001",
      provider: "github-codespaces",
      generation: 1,
    });
    expect(
      resolvePublicTool("codespace", { action: "lifecycle", workspace, operation: "resume_setup" }),
    ).toEqual({
      purpose: "workspace_lifecycle",
      params: { workspace, action: "resume_setup" },
      privateInput: true,
    });
    expect(resolvePublicTool("execution", { action: "lock_status", executionId: "run" })).toEqual({
      purpose: "lock",
      params: { executionId: "run", action: "status" },
      privateInput: false,
    });
    const input = {
      action: "run_native",
      workspace,
      command: { script: "secret command" },
      stdin_file: {
        file_id: "file_Example",
        download_url: "https://files.oaiusercontent.com/signed-secret",
      },
    };
    expect(publicToolLogContext("codespace_terminal", input)).toEqual({
      inputData: { workspace_tool: "command_run_native" },
      resourceIds: {},
    });
    expect(JSON.stringify(publicToolLogContext("codespace_terminal", input))).not.toMatch(
      /secret|file_Example|https/,
    );
  });
  it("keeps the fileless-agent codespace instruction in the canonical default prompt", () => {
    const canonical = readFileSync(resolve("config/prompts/systemPrompt.md"), "utf8");
    expect(canonical).toContain(
      "inspect the available workspace capabilities and look for an authorized codespace that fits",
    );
    expect(canonical).toContain("creating or accessing it still requires the user's authority");
    expect(canonical).toContain(
      "rather than claim execution or verification you could not observe",
    );
  });

  it("publishes the agreed groups without old public purpose aliases", () => {
    expect([...MCP_TOOL_NAMES].sort()).toEqual(
      [
        "codespace",
        "codespace_terminal",
        "codespace_read",
        "codespace_search",
        "codespace_edit",
        "codespace_upload",
        "codespace_download",
        "codespace_git",
        "workflow",
        "execution",
        "communication",
        "notes",
        "playbooks",
        "artifacts",
        "settings",
        "help",
      ].sort(),
    );
    for (const old of [
      "list",
      "start",
      "step",
      "manage",
      "session",
      "token",
      "lock",
      "reconciliation",
      ...Object.keys(WORKSPACE_TOOL_SCHEMAS),
    ])
      expect(MCP_TOOL_NAMES).not.toContain(old);
  });

  it("publishes native files as required only for the matching strict purposes", async () => {
    const published = await inspectPublishedContract("native file handoff");
    for (const [name, field] of [
      ["codespace_upload", "file"],
      ["codespace_terminal", "stdin_file"],
      ["communication", "file"],
    ]) {
      const tool = published.tools.find((candidate) => candidate.name === name)!;
      const schema = dereferenceLocalJsonSchema(tool.inputSchema) as {
        required: string[];
        properties: Record<string, { required: string[] }>;
      };
      expect(schema.required ?? []).toEqual(
        name === "codespace_upload"
          ? expect.arrayContaining([field])
          : expect.not.arrayContaining([field]),
      );
      expect(schema.properties[field].required.slice().sort()).toEqual(["download_url", "file_id"]);
      expect(tool._meta).toEqual({ "openai/fileParams": [field] });
    }
    const changed = TOOL_DEFINITIONS.map((definition) => ({ ...definition, _meta: undefined }));
    expect(computeContractRevision(getToolContractProjection(changed))).not.toBe(
      MCP_TOOLS_REVISION,
    );
    expect(renderToolReference("en")).toContain('"openai/fileParams"');
  });

  it("requires returned references, separates observe-only identities and refuses agent-supplied authority", () => {
    const workspace = encodeReference("workspace", {
      resourceId: "00000000-0000-4000-8000-000000000001",
      provider: "github-codespaces",
      generation: 2,
    });
    const identity = encodeReference("workspace-identity", {
      resourceId: "00000000-0000-4000-8000-000000000001",
      provider: "github-codespaces",
    });
    expect(
      WORKSPACE_TOOL_SCHEMAS.workspace_observe.safeParse({ workspace: identity }).success,
    ).toBe(true);
    expect(
      WORKSPACE_TOOL_SCHEMAS.workspace_delete.safeParse({
        workspace: identity,
        confirm_delete: true,
      }).success,
    ).toBe(false);
    expect(WORKSPACE_TOOL_SCHEMAS.workspace_delete.safeParse({ workspace }).success).toBe(false);
    expect(
      WORKSPACE_TOOL_SCHEMAS.workspace_delete.safeParse({ workspace, confirm_delete: true })
        .success,
    ).toBe(true);
    for (const field of [
      "request_id",
      "generation",
      "device_id",
      "provider",
      "credential",
      "url",
      "chat_id",
    ]) {
      expect(
        WORKSPACE_TOOL_SCHEMAS.command_run.safeParse({
          workspace,
          command: { argv: ["true"] },
          [field]: "private",
        }).success,
      ).toBe(false);
    }
    expect(
      WORKSPACE_TOOL_SCHEMAS.command_run.safeParse({
        workspace,
        command: { argv: ["cat"] },
        stdin_file: {
          file_id: "file_Example",
          download_url: "https://files.oaiusercontent.com/example",
        },
      }).success,
    ).toBe(false);
    expect(
      WORKSPACE_TOOL_SCHEMAS.command_run_native.safeParse({ workspace, command: { argv: ["cat"] } })
        .success,
    ).toBe(false);
    expect(
      WORKSPACE_TOOL_SCHEMAS.communication_send.safeParse({
        message: "ready",
        recipient: "someone",
      }).success,
    ).toBe(false);
    expect(
      WORKSPACE_TOOL_SCHEMAS.file_download.safeParse({ workspace, path: "report.bin" }).success,
    ).toBe(true);
  });

  it("preserves native image content through the registered MCP boundary", async () => {
    const native = { type: "image" as const, mimeType: "image/png", data: "aW1hZ2UtYnl0ZXM=" };
    const invoke = withBinding("file_preview", async () => ({ content: [native] }));
    const server = new McpServer(
      { name: "native-preview", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    registerTools(server, undefined, () => null, invoke, fixtureApp.resolve("toolLogger"));
    const client = new Client({ name: "image-consumer", version: "1.0.0" }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const workspace = encodeReference("workspace", {
        resourceId: "00000000-0000-4000-8000-000000000001",
        provider: "github-codespaces",
        generation: 1,
      });
      expect(
        (
          await client.callTool({
            name: "codespace_read",
            arguments: { action: "preview", workspace, path: "image.png" },
          })
        ).content,
      ).toEqual([native]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("keeps every documented example valid against its runtime schema", () => {
    for (const definition of TOOL_DEFINITIONS) {
      expect(definition.examples.length).toBeGreaterThan(0);
      for (const example of definition.examples) {
        expect(definition.schema.safeParse(example).success).toBe(true);
        const schema: z.ZodTypeAny = definition.schema;
        const request: Readonly<Record<string, unknown>> = example;
        expect(schema.safeParse(request)).toMatchObject({ success: true });
      }
    }

    const start = TOOL_DEFINITIONS.find((definition) => definition.name === "execution")!;
    expect(start.schema.safeParse({ workflowId: "moira/quick-task" }).success).toBe(false);
    expect(
      start.schema.safeParse({
        action: "prepare",
        workflowId: "moira/quick-task",
        parentExecutionId: "none",
        skipNotificationCheck: true,
      }).success,
    ).toBe(true);
    expect(
      start.schema.safeParse({
        action: "prepare",
        workflowId: "moira/quick-task",
        parentExecutionId: "none",
        skipTelegramCheck: true,
      }).success,
    ).toBe(true);
    expect(start.descriptions.default).toContain("skipNotificationCheck");
    expect(start.descriptions.default).toContain("deprecated alias");
    expect(start.descriptions.default).toContain("Lock PIN delivery remains mandatory");

    const settings = TOOL_DEFINITIONS.find((definition) => definition.name === "settings")!;
    expect(settings.examples).toContainEqual({ action: "get", key: "telegram.enabled" });
    expect(settings.examples).toContainEqual({ action: "get", category: "notifications" });
    expect(settings.examples).toContainEqual({ action: "get" });
  });

  it("publishes every MCP tool with a root-object input schema", async () => {
    const published = await inspectPublishedContract("root object schemas");

    for (const tool of published.tools) {
      const schema = dereferenceLocalJsonSchema(tool.inputSchema) as Record<string, unknown>;
      expect(schema.type).toBe("object");
      expect(tool.inputSchema).toEqual(
        getToolJsonSchema(TOOL_DEFINITIONS.find((definition) => definition.name === tool.name)!),
      );
    }
  });

  it("tells callers which run asks for a shared decision before they call await-user", async () => {
    const { tools } = await inspectPublishedContract("");
    const execution = tools.find((tool) => tool.name === "execution");
    expect(execution?.description).toContain(
      "If one decision blocks a parent and child, call `await-user` once on the parent",
    );
    expect(execution?.description).toContain("Ask separately for independent decisions");
  });

  it("publishes distinct strict prepare and execute catalog branches", async () => {
    const published = await inspectPublishedContract("start schema");
    const start = published.tools.find((tool) => tool.name === "execution");
    expect(start).toBeDefined();
    const schema = dereferenceLocalJsonSchema(start!.inputSchema) as {
      type?: string;
      anyOf: Array<{
        additionalProperties: boolean;
        properties: Record<string, { const?: string }>;
        required: string[];
      }>;
    };

    const prepare = schema.anyOf.find((branch) => branch.properties.action.const === "prepare")!;
    const execute = schema.anyOf.find((branch) => branch.properties.action.const === "execute")!;
    expect(prepare).toMatchObject({
      additionalProperties: false,
      required: ["action", "workflowId", "parentExecutionId"],
    });
    expect(execute).toMatchObject({
      additionalProperties: false,
      required: ["action", "startAttemptId"],
    });
    expect(prepare.properties).not.toHaveProperty("startAttemptId");
    expect(execute.properties).not.toHaveProperty("workflowId");
  });

  it("derives the complete operation inventory from schemas", () => {
    const manage = TOOL_DEFINITIONS.find((definition) => definition.name === "workflow")!;
    for (const action of ["list-nodes", "get-nodes", "analyze-variables", "set-visibility"]) {
      expect(getToolOperations(manage)).toContain(action);
    }
    const manageJsonSchema = getToolJsonSchema(manage) as unknown as {
      anyOf: Array<{ properties: { workflow?: { type: string }; changes?: { type: string } } }>;
    };
    expect(
      manageJsonSchema.anyOf.some((branch) => branch.properties.workflow?.type === "object"),
    ).toBe(true);
    expect(
      manageJsonSchema.anyOf.some((branch) => branch.properties.changes?.type === "object"),
    ).toBe(true);

    const session = TOOL_DEFINITIONS.find((definition) => definition.name === "execution")!;
    expect(
      session.schema.safeParse({
        action: "execution_context",
        executionId: "id",
        variables: ["secret"],
      }).success,
    ).toBe(false);
  });

  it("publishes the actual input of unions and transforms without narrowing unknown values", () => {
    const schema = z.object({
      choice: z.union([z.string(), z.unknown()]),
      piped: z
        .string()
        .transform((value) => value.length)
        .pipe(z.number()),
    });
    const projected = getToolJsonSchema({ schema }) as unknown as {
      properties: { choice: unknown; piped: unknown };
    };
    const validate = new Ajv({ strict: false }).compile(projected);
    for (const choice of ["text", null, false, { nested: 1 }]) {
      const input = { choice, piped: "length" };
      expect(schema.parse(input)).toEqual({ choice, piped: 6 });
      expect(validate(input)).toBe(true);
    }
    expect(validate({ choice: false, piped: 6 })).toBe(false);
    expect(projected.properties.piped).toEqual({ type: "string" });
  });

  it("uses native Zod 4 for the production catalog and Local persisted schemas", async () => {
    const { localPolicySchema } = await import("../../../packages/local/src/policy.js");
    const { spaceSchema } = await import("../../../packages/local/src/space-record.js");
    for (const schema of [
      ...TOOL_DEFINITIONS.map((definition) => definition.schema),
      localPolicySchema,
      spaceSchema,
    ]) {
      expect(schema._zod.version.major).toBe(4);
    }
  });

  it("projects blank settings selector rejection into the published JSON Schema", () => {
    const settings = TOOL_DEFINITIONS.find((definition) => definition.name === "settings")!;
    expect(settings.schema.safeParse({ action: "get", key: "   " }).success).toBe(false);
    expect(settings.schema.safeParse({ action: "get", category: "   " }).success).toBe(false);

    const projected = getToolJsonSchema(settings) as unknown as {
      anyOf: Array<{
        properties: {
          key?: { minLength: number; pattern: string };
          category?: { minLength: number; pattern: string };
        };
      }>;
    };
    expect(projected.anyOf.find((branch) => branch.properties.key)?.properties.key).toEqual(
      expect.objectContaining({ minLength: 1, pattern: "\\S" }),
    );
    expect(
      projected.anyOf.find((branch) => branch.properties.category)?.properties.category,
    ).toEqual(expect.objectContaining({ minLength: 1, pattern: "\\S" }));
  });

  it("computes the current client cache revision directly from the contract", () => {
    expect(MCP_TOOLS_REVISION).toBe(computeToolContractRevision());
    expect(MCP_TOOLS_REVISION).toMatch(/^[a-f0-9]{64}$/);
  });

  it("keeps executable bindings exhaustive without duplicating contract order", () => {
    expect(Object.keys(TOOL_BINDINGS).sort()).toEqual(
      INTERNAL_TOOL_DEFINITIONS.map((definition) => definition.name).sort(),
    );
  });

  it("projects one contract change into the revision, runtime reference, and public model", () => {
    const marker = "Direct contract projection marker";
    const changed = TOOL_DEFINITIONS.map((definition, index) =>
      index === 0
        ? {
            ...definition,
            documentation: {
              ...definition.documentation,
              en: { ...definition.documentation.en, summary: marker },
            },
          }
        : definition,
    );

    expect(computeContractRevision(getToolContractProjection(changed))).not.toBe(
      MCP_TOOLS_REVISION,
    );
    expect(renderToolReference("en", 1, changed)).toContain(marker);
    expect(getToolReferenceModel("en", changed)[0].summary).toBe(marker);
  });

  it("keeps revisions stable for key ordering and changes them for client-visible facts", () => {
    const projection = getToolContractProjection();
    const reordered = JSON.parse(JSON.stringify(projection), (_key, value) => {
      if (!value || Array.isArray(value) || typeof value !== "object") return value;
      return Object.fromEntries(Object.entries(value).reverse());
    });
    expect(computeContractRevision(reordered)).toBe(computeContractRevision(projection));

    const runtimeChanged = TOOL_DEFINITIONS.map((definition) => ({
      ...definition,
      invoke: async () => ({ success: true, data: "different runtime implementation" }),
    }));
    expect(computeContractRevision(getToolContractProjection(runtimeChanged))).toBe(
      computeContractRevision(projection),
    );

    const changedSchema = structuredClone(projection);
    (changedSchema as Array<{ schema: { description?: string } }>)[0].schema.description =
      "client-visible change";
    expect(computeContractRevision(changedSchema)).not.toBe(computeContractRevision(projection));

    const changedExample = structuredClone(projection);
    (changedExample as Array<{ examples: unknown[] }>)[0].examples.push({ limit: 21 });
    expect(computeContractRevision(changedExample)).not.toBe(computeContractRevision(projection));

    const changedDefaultDescription = structuredClone(projection);
    (
      changedDefaultDescription as Array<{ descriptions: { default: string } }>
    )[0].descriptions.default += " changed";
    expect(computeContractRevision(changedDefaultDescription)).not.toBe(
      computeContractRevision(projection),
    );

    const changedAgentDescription = structuredClone(projection);
    const step = (
      changedAgentDescription as Array<{
        name: string;
        descriptions: { agents?: Record<string, { description?: string }> };
      }>
    ).find((definition) => definition.name === "execution")!;
    step.descriptions.agents!.cursor.description += " changed";
    expect(computeContractRevision(changedAgentDescription)).not.toBe(
      computeContractRevision(projection),
    );
  });

  it("keeps simultaneous failures server-local and sanitizes even repeated responses", async () => {
    async function run(label: string) {
      const failure = new Error("sqlite disk I/O error at /var/lib/moira/private.db " + label);
      const records = captureLoggerRecords();
      const container = createTestMoira().register("toolLogger", records.logger);
      const server = new McpServer({ name: label, version: "1" }, { capabilities: { tools: {} } });
      const client = new Client({ name: "client", version: "1" }, {});
      const [left, right] = InMemoryTransport.createLinkedPair();
      try {
        const tools = container.resolve("tools");
        registerTools(
          server,
          undefined,
          () => null,
          async () => {
            throw failure;
          },
          tools.toolLogger,
        );
        await server.connect(right);
        await client.connect(left);
        const result = await client.callTool({
          name: "workflow",
          arguments: { action: "list", search: "private search term" },
        });
        expect(result).toMatchObject({
          isError: true,
          content: [{ text: "Error: Internal server error" }],
        });
        expect(JSON.stringify(result)).not.toMatch(/sqlite|private\.db|private search term/);
        expect(records.emitted).toEqual([
          {
            level: "error",
            message: "MCP tool failed",
            error: failure,
            meta: { tool: "workflow" },
          },
        ]);
      } finally {
        await client.close();
        await server.close();
        await container.close();
      }
    }
    await Promise.all([run("first"), run("second")]);
  });

  it("preserves a completed action if reading the reconciliation notice fails", async () => {
    const records = captureLoggerRecords();
    const failure = new Error("sqlite disk I/O error at /var/lib/moira/private.db");
    const server = new McpServer({ name: "notice", version: "1" }, { capabilities: { tools: {} } });
    const client = new Client({ name: "client", version: "1" }, {});
    const [left, right] = InMemoryTransport.createLinkedPair();
    let calls = 0;
    const outcome = { content: [{ type: "text" as const, text: "saved" }] };
    registerTools(
      server,
      undefined,
      () => {
        throw failure;
      },
      async () => {
        calls++;
        return outcome;
      },
      records.logger,
    );
    try {
      await server.connect(right);
      await client.connect(left);
      const result = await client.callTool({ name: "workflow", arguments: { action: "list" } });
      expect(calls).toBe(1);
      expect(result).toEqual(outcome);
      expect(records.emitted).toEqual([
        {
          level: "error",
          message: "MCP reconciliation notice unavailable",
          error: failure,
          meta: { tool: "workflow" },
        },
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("omits request arguments only while logging a tool failure", () => {
    runWithContext({ requestId: "original" }, () => {
      updateContext({
        operation: "mcp:workflow",
        inputData: { search: "private" },
        resourceIds: { workflowId: "example" },
      });
      const original = getRequestContext();
      const snapshots: ReturnType<typeof getRequestContext>[] = [];
      const record = () => {
        snapshots.push(getRequestContext());
      };
      toolFailure({ error: record, warn: record }, "workflow", new Error("failed"));
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]).toMatchObject({ requestId: "original", operation: "mcp:workflow" });
      expect(snapshots[0]?.inputData).toBeUndefined();
      expect(snapshots[0]?.resourceIds).toBeUndefined();
      expect(getRequestContext()).toBe(original);
      expect(original?.inputData).toEqual({ search: "private" });
    });
  });

  it.each<[string, Error, "error" | "warn"]>([
    [
      "an unexpected failure",
      new Error("sqlite disk I/O error at /var/lib/moira/private.db"),
      "error",
    ],
    [
      "an operational failure",
      new NotFoundError("Workflow not found", { workflowId: "missing-workflow" }),
      "warn",
    ],
    // A domain error counts as operational only after normalization, which is the project's rule.
    ["a domain failure", new WorkflowNotFoundError("missing-workflow", "slug"), "warn"],
  ])("classifies %s the way this project classifies failures", async (_name, failure, level) => {
    // Capture the output after classification.
    const invoke = withBinding("list", async () => {
      throw failure;
    });
    const records = captureLoggerRecords();
    const server = new McpServer(
      { name: "tool-level-test", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    registerTools(server, undefined, () => null, invoke, records.logger);
    const client = new Client({ name: "tool-level-client", version: "1.0.0" }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);

      const result = (await client.callTool({
        name: "workflow",
        arguments: { action: "list", search: "private search term" },
      })) as { isError?: boolean };

      expect(result.isError).toBe(true);
      expect(records.emitted).toEqual([
        { level, message: "MCP tool failed", error: failure, meta: { tool: "workflow" } },
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("records a failure from the tool that answers its own failures", async () => {
    // reconciliation catches internally and returns a sanitized result, so the registration
    // wrapper never sees it: the record has to come from the tool itself.
    const records = captureLoggerRecords();
    const container = createTestMoira().register("toolLogger", records.logger);
    const server = new McpServer(
      { name: "tool-own-failure-test", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    registerTools(
      server,
      undefined,
      () => null,
      (definition, params) => invokeToolDefinition(definition, params, container.resolve("tools")),
      container.resolve("toolLogger"),
    );
    const client = new Client({ name: "tool-own-failure-client", version: "1.0.0" }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);

      const result = (await client.callTool({
        name: "workflow",
        arguments: { action: "reconciliation_status" },
      })) as { isError?: boolean; content: Array<{ text: string }> };

      expect(result.isError).toBe(true);
      expect(records.emitted).toEqual([
        {
          level: "error",
          message: "MCP tool failed",
          error: expect.any(Error),
          meta: { tool: "reconciliation" },
        },
      ]);
    } finally {
      await client.close();
      await server.close();
      await container.close();
    }
  });

  it("publishes the complete catalog with static descriptions through MCP", async () => {
    const server = new McpServer(
      { name: "tool-definition-test", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    registerTools(
      server,
      undefined,
      () => null,
      (definition, params) => invokeToolDefinition(definition, params, fixtureApp.resolve("tools")),
      fixtureApp.resolve("toolLogger"),
    );

    const client = new Client(
      { name: "tool-definition-client", version: "1.0.0" },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const published = await client.listTools();
      const projection = getToolContractProjection() as Array<{ name: string; schema: unknown }>;
      const renderedReference = renderToolReference("en");

      expect(published.tools.map((tool) => tool.name)).toEqual(MCP_TOOL_NAMES);
      for (const definition of TOOL_DEFINITIONS) {
        const tool = published.tools.find((candidate) => candidate.name === definition.name);
        const expectedSchema = getToolJsonSchema(definition);
        const publishedSchema = dereferenceLocalJsonSchema(tool?.inputSchema);
        expect(tool?.description).toBe(resolveToolDescription(definition));
        expect(publishedSchema).toEqual(dereferenceLocalJsonSchema(expectedSchema));
        expect(
          dereferenceLocalJsonSchema(
            projection.find((candidate) => candidate.name === definition.name)?.schema,
          ),
        ).toEqual(publishedSchema);
        expect(
          dereferenceLocalJsonSchema(getRenderedToolSchema(renderedReference, definition.name)),
        ).toEqual(publishedSchema);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("rejects a mixed start execute payload through the registered MCP boundary", async () => {
    const server = new McpServer(
      { name: "start-discrimination-test", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    registerTools(
      server,
      undefined,
      () => null,
      (definition, params) => invokeToolDefinition(definition, params, fixtureApp.resolve("tools")),
      fixtureApp.resolve("toolLogger"),
    );
    const client = new Client(
      { name: "start-discrimination-client", version: "1.0.0" },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool({
        name: "execution",
        arguments: {
          action: "execute",
          startAttemptId: "00000000-0000-4000-8000-000000000000",
          workflowId: "must-not-be-read",
        },
      });
      expect(result.isError).toBe(true);
      const [firstBlock] = result.content as Array<{ type: string; text: string }>;
      expect(firstBlock).toMatchObject({ type: "text" });
      const errorText = firstBlock.text;
      expect(errorText).toMatch(/Invalid|Unrecognized/i);
      expect(errorText).not.toContain("must-not-be-read");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("selects model, agent, and default descriptions without database state", () => {
    const descriptions = {
      default: "default",
      agents: {
        cursor: {
          description: "agent",
          models: { "cursor-small": "model", empty: "" },
        },
      },
    };

    expect(resolveToolDescription({ descriptions })).toBe("default");
    expect(resolveToolDescription({ descriptions }, { agent: "cursor" })).toBe("agent");
    expect(
      resolveToolDescription({ descriptions }, { agent: "cursor", model: "cursor-small" }),
    ).toBe("model");
    expect(resolveToolDescription({ descriptions }, { agent: "cursor", model: "empty" })).toBe("");
  });

  it("keeps static descriptions aligned with pagination, schema, secrets, and runtime policy", () => {
    const description = (name: McpToolName, context?: { agent?: string }) =>
      resolveToolDescription(
        TOOL_DEFINITIONS.find((definition) => definition.name === name)!,
        context,
      );

    expect(description("workflow")).toContain("Results are paginated");
    expect(description("workflow")).toContain("nextOffset");
    expect(description("workflow")).not.toContain("list all accessible workflows");
    expect(description("workflow")).not.toMatch(/stable ordering/i);

    expect(description("execution")).toContain("no execution or workflow effect is created");
    expect(description("execution")).toContain(
      "completed calls reuse the same durable receipt and attempt",
    );
    expect(description("execution")).toContain(
      "current common language guidance without rewriting the saved receipt",
    );
    expect(description("execution")).toContain("ATTEMPT_OUTCOME_UNKNOWN");

    const manage = TOOL_DEFINITIONS.find((definition) => definition.name === "workflow")!;
    expect(description("workflow")).toContain("input schema's strict `action` branches");
    expect(description("workflow")).toContain("invitations");
    expect(description("workflow")).toContain("access");
    expect(description("workflow")).toContain("`variableRegistry`");
    expect(description("workflow")).not.toMatch(/Actions \(\d+ total\)/);
    expect(getToolOperations(manage)).toContain("create-invite");
    expect(getToolOperations(manage)).toContain("revoke-invite");
    expect(getToolOperations(manage)).toContain("list-access");
    expect(getToolOperations(manage)).toContain("revoke-access");

    const settings = TOOL_DEFINITIONS.find((definition) => definition.name === "settings")!;
    for (const input of [
      { action: "get", key: "telegram.enabled" },
      { action: "get", category: "notifications" },
      { action: "get" },
      { action: "list", category: "notifications" },
      { action: "set", key: "telegram.enabled", value: false },
    ]) {
      expect(settings.schema.safeParse(input).success).toBe(true);
    }
    expect(description("settings")).toContain(
      'settings({ action: "get", key: "telegram.enabled" })',
    );
    expect(description("settings")).toContain(
      'settings({ action: "get", category: "notifications" })',
    );
    expect(description("settings")).toContain('settings({ action: "get" })');
    expect(description("settings")).not.toContain("notifications.telegram");

    expect(description("execution")).toContain("never returns the generated PIN");
    expect(description("execution")).toContain("user supplies the PIN");
    expect(description("execution")).not.toMatch(/returns (a )?PIN/i);
    const lock = TOOL_DEFINITIONS.find((definition) => definition.name === "execution")!;
    expect(
      lock.schema.safeParse({ action: "unlock", executionId: "execution", pin: "123456" }).success,
    ).toBe(true);

    expect(description("notes")).toContain("Use `stats` for the current total storage limit");
    expect(description("notes")).toContain("first page of notes");
    expect(description("notes")).toContain("`limit` and `offset`");
    expect(description("notes")).not.toContain('notes({ action: "list" }) - all notes');
    expect(description("notes")).not.toMatch(/100KB|1MB total/i);
    expect(description("artifacts")).toContain(
      "stats: Effective file-size, storage and artifact-count limits and usage",
    );
    expect(description("artifacts")).toContain(
      "policies are server-configured and may have user overrides",
    );
    expect(description("artifacts")).not.toMatch(/30 days|5MB|100MB|50 per user/i);

    expect(description("help")).toContain("Call without `topic`");
    expect(description("help")).toContain("current topic names and accepted aliases");
    expect(description("help")).not.toContain("without parameters for overview");
    expect(description("help")).not.toContain("Getting Started: introduction");
    expect(description("workflow")).toContain("`current`, `incoming`, or `previous`");
    expect(description("execution")).toContain("active or completed states");
    expect(description("execution")).toContain("Process ID, directive, success criteria");
    expect(description("execution")).toContain(
      "active-child, system-reminder, and teleport context",
    );
    expect(description("execution")).toContain("not a complete step input/output transcript");
    expect(description("execution")).not.toContain("FULL execution history");
    expect(description("execution")).not.toContain("ONLY current directive and inputSchema");

    const cursorStep = description("execution", { agent: "cursor" });
    expect(cursorStep).toContain("Cursor input note:");
    expect(cursorStep).toContain("[object Object]");
    expect(cursorStep).not.toContain("VERY IMPORTANT");
  });

  it("changes initialization instructions without changing static Cursor tool descriptions", async () => {
    const first = await inspectPublishedContract("database prompt alpha", { agent: "cursor" });
    const second = await inspectPublishedContract("unrelated prompt beta", { agent: "cursor" });
    const step = TOOL_DEFINITIONS.find((definition) => definition.name === "execution")!;
    const help = TOOL_DEFINITIONS.find((definition) => definition.name === "help")!;

    expect(first.instructions).toBe("database prompt alpha");
    expect(second.instructions).toBe("unrelated prompt beta");
    expect(first.tools.find((tool) => tool.name === "execution")?.description).toBe(
      resolveToolDescription(step, { agent: "cursor" }),
    );
    expect(resolveToolDescription(step, { agent: "cursor" })).not.toBe(
      resolveToolDescription(step),
    );
    expect(first.tools.find((tool) => tool.name === "help")?.description).toBe(
      resolveToolDescription(help, { agent: "cursor" }),
    );
    expect(second.tools.find((tool) => tool.name === "help")?.description).toBe(
      first.tools.find((tool) => tool.name === "help")?.description,
    );
  });

  it("renders matching English and Russian factual references", () => {
    const english = renderToolReference("en");
    const russian = renderToolReference("ru");
    for (const name of MCP_TOOL_NAMES) {
      expect(english).toContain(`## \`${name}\``);
      expect(russian).toContain(`## \`${name}\``);
    }
    expect(english).toContain("### Input schema");
    expect(english).toContain('"parentExecutionId"');
    expect(english).toContain('"required": [');
    expect(english).toContain('"maxLength": 500');
    expect(russian).toContain("### Схема входа");
    expect(russian).toContain('"set-visibility"');

    for (const reference of [english, russian]) {
      for (const [index, definition] of TOOL_DEFINITIONS.entries()) {
        const next = TOOL_DEFINITIONS[index + 1];
        const start = reference.indexOf(`## \`${definition.name}\``);
        const end = next ? reference.indexOf(`## \`${next.name}\``, start) : reference.length;
        const block = reference.slice(start, end);
        for (const example of definition.examples) {
          expect(block).toContain(JSON.stringify(example, null, 2));
        }
      }
    }
  });

  it("offsets generated fragment headings without changing standalone help", () => {
    const standalone = renderToolReference("en");
    const fragment = renderToolReference("en", 2);

    expect(standalone).toMatch(/^# MCP tools\n/);
    expect(standalone).toContain("\n## `workflow`\n");
    expect(fragment).toMatch(/^## MCP tools\n/);
    expect(fragment).toContain("\n### `workflow`\n");
    expect(fragment).toContain("\n#### Input schema\n");
    expect(fragment).not.toMatch(/^# /m);
  });
});
