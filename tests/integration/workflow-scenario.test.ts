import { afterEach, expect, test } from "@jest/globals";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import type { WorkflowGraph } from "@mcp-moira/workflow-engine";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { runWithMCPContext } from "../../packages/mcp-server/src/core/request-context.js";
import { executeStep } from "../../packages/mcp-server/src/tools/execute-step.js";
import { getSessionInfo } from "../../packages/mcp-server/src/tools/get-session-info.js";
import { bindTool } from "../fixtures/runtime.js";
import { openScenario, type Scenario } from "../fixtures/workflow-scenario.js";

const graph = {
  metadata: { name: "Prepare", description: "Review a draft", version: "1.0.0" },
  variableRegistry: {
    body: { type: "string", description: "Guide", default: "Material for {{note:topic}}" },
  },
  nodes: [
    { id: "start", type: "start", connections: { default: "review" } },
    {
      id: "review",
      type: "agent-directive",
      directive: "Review the draft",
      completionCondition: "Review submitted",
      inputSchema: {
        type: "object",
        properties: { ready: { type: "boolean" } },
        required: ["ready"],
        additionalProperties: false,
      },
      connections: { success: "route" },
    },
    {
      id: "route",
      type: "condition",
      cases: [
        {
          when: { operator: "eq", left: { contextPath: "review.ready" }, right: true },
          output: "approved",
        },
      ],
      connections: { approved: "notify", default: "review" },
    },
    {
      id: "notify",
      type: "user-notification",
      message: "Approved",
      connections: { default: "files" },
    },
    {
      id: "files",
      type: "materialize",
      basePath: "./guide",
      files: [{ path: "guide.md", from: "body" }],
      connections: { success: "end" },
    },
    { id: "end", type: "end" },
  ],
};
const users = { owner: "member", other: "member", guest: "member" };
const setups = new Set<Scenario>();
function use(s: Scenario) {
  setups.add(s);
  return s;
}
afterEach(async () => {
  for (const s of setups) await s.close();
  setups.clear();
});
async function call(client: Client, args: Record<string, unknown>) {
  const response = await client.callTool({ name: "execution", arguments: args });
  return (response.content as Array<{ text: string }>).map((c) => c.text).join("\n");
}
function attempt(s: Scenario, id: string) {
  return s.runtime.repository.getCurrentExecutionAttempt(id, "owner");
}
const second = { node: "review", visit: 2 };
const history = [{ node: "review", visit: 1, input: { ready: false } }];

test("YAML fixes a repeat visit, project files and linked runs before clients diverge", async () => {
  const parent = "4f6df59a-4fb0-4be3-b4dd-2f4230208d83";
  const initial = use(
    await openScenario(
      stringify({
        users,
        files: { "src/input.txt": "early" },
        reconstructedFrom: "approved prefix",
        changes: ["redacted names"],
        runs: [
          { id: parent, graph },
          {
            parent,
            graph: { ...graph, metadata: { ...graph.metadata, name: "Child" } },
            history,
            at: second,
          },
        ],
      }),
    ),
  );
  const id = initial.runIds[1];
  const original = await attempt(initial, id);
  chmodSync(join(initial.project, "src/input.txt"), 0o755);
  mkdirSync(join(initial.project, "assets"));
  const frozen = await initial.snapshot();
  writeFileSync(join(initial.project, "src/input.txt"), "late");
  const a = use(frozen.copy()),
    b = use(frozen.copy());
  expect(a.origin).toMatchObject({ kind: "reconstructed", changes: ["redacted names"] });
  expect(readFileSync(join(a.project, "src/input.txt"), "utf8")).toBe("early");
  expect(statSync(join(a.project, "src/input.txt")).mode & 0o111).toBe(0o111);
  expect(statSync(join(a.project, "assets")).isDirectory()).toBe(true);
  writeFileSync(join(a.project, "src/input.txt"), "changed");
  expect((await a.runtime.repository.getExecution(id))?.parentExecutionId).toBe(parent);
  const current = { action: "current_step", executionId: id };
  expect(await call(await a.connect("guest"), current)).toContain("Access denied");
  const first = await a.connect();
  expect(await call(first, current)).toContain(original!.attemptId);
  const request = {
    action: "step",
    processId: id,
    attemptId: original!.attemptId,
    input: { ready: true },
  };
  const receipt = await call(first, request);
  expect(receipt).toContain("materialize/");
  await first.close();
  expect(await call(await a.connect(), request)).toBe(receipt);
  expect(a.messages).toMatchObject([
    { text: expect.stringContaining("Approved"), outcome: "delivered" },
  ]);
  await a.close();
  expect(await attempt(b, id)).toEqual(original);
  expect(await call(await b.connect(), current)).toContain(original!.attemptId);
  expect(b.messages).toEqual([]);
  expect(readFileSync(join(b.project, "src/input.txt"), "utf8")).toBe("early");
});

test("a direct tool advances only its copy and the registered tool sees the same visit", async () => {
  const source = use(await openScenario({ users, runs: [{ graph }] }));
  const point = await source.snapshot();
  const first = use(point.copy());
  const second = use(point.copy());
  const [id] = first.runIds;
  const initial = (await attempt(first, id))!.attemptId;
  const current = { action: "current_step" as const, executionId: id };
  const readOther = bindTool(second.tools, getSessionInfo);
  const step = bindTool(first.tools, executeStep);
  const answer = await runWithMCPContext({ userId: "owner" }, () =>
    step({ processId: id, attemptId: initial, input: { ready: false } }),
  );
  expect(answer.success).toBe(true);
  const next = (await attempt(first, id))!.attemptId;
  expect(next).not.toBe(initial);
  expect(await call(await first.connect(), current)).toContain(next);
  await first.close();
  const other = await runWithMCPContext({ userId: "owner" }, () => readOther(current));
  expect(other.data).toContain(initial);
  expect(await call(await second.connect(), current)).toContain(initial);
});

test("a cut at materialize retains the receipt and rights but no active bearer links", async () => {
  const original = use(await openScenario({ users, runs: [{ graph }] }));
  const [id] = original.runIds;
  const run = await original.runtime.repository.getExecution(id);
  const sharing = original.services.workflowSharing;
  const issue = () => sharing.createInvite({ workflowId: run!.workflowId, userId: "owner" });
  const used = await issue();
  await sharing.acceptInvite({ token: used.invite.token, userId: "other" });
  const pending = await issue();
  const upload = await original.services.artifact.createUploadToken("owner");
  const request = {
    action: "step",
    processId: id,
    attemptId: (await attempt(original, id))!.attemptId,
    input: { ready: true },
  };
  const receipt = await call(await original.connect(), request);
  const source = original.services.tokens.getCurrentMaterializeGrant(id, "owner")!;
  expect(receipt).toContain(source.token);
  const frozen = await original.snapshot();
  const a = use(frozen.copy()),
    b = use(frozen.copy());
  for (const env of [a, b]) {
    expect(env.prior).toHaveLength(1);
    expect(await call(await env.connect(), request)).toBe(receipt);
    expect(env.messages).toEqual([]);
    expect(await env.runtime.materialize(source.token)).toMatchObject({ authorized: false });
    await expect(env.services.artifact.validateToken(upload)).rejects.toThrow();
    await expect(
      env.services.workflowSharing.acceptInvite({ token: pending.invite.token, userId: "guest" }),
    ).rejects.toThrow();
    expect(await env.runtime.repository.getWorkflowGraph(run!.workflowId, "other")).not.toBeNull();
  }
  async function read(env: Scenario, label: string) {
    await env.services.note.save("owner", { key: "topic", value: label, tags: [] });
    const response = await call(await env.connect(), { action: "current_step", executionId: id });
    const grant = env.services.tokens.getCurrentMaterializeGrant(id, "owner")!;
    expect(response).toContain(grant.token);
    expect(await env.runtime.materialize(grant.token)).toMatchObject({
      authorized: true,
      files: [{ content: "Material for " + label }],
    });
    return grant.token;
  }
  const own = await read(a, "first"),
    peer = await read(b, "second");
  expect(await a.runtime.materialize(peer)).toMatchObject({ authorized: false });
  expect(await b.runtime.materialize(own)).toMatchObject({ authorized: false });
});

test("a snapshot cannot silently rebind a stale attempt to the new directive", async () => {
  const src = use(await openScenario({ runs: [{ graph }] }));
  const [executionId] = src.runIds;
  const old = await attempt(src, executionId);
  const stored = await src.runtime.repository.getWorkflowGraph(old!.workflowId, "owner");
  await src.runtime.repository.saveWorkflow(
    {
      ...stored!,
      nodes: stored!.nodes.map((n) => (n.id === "review" ? { ...n, directive: "Assess anew" } : n)),
    },
    "owner",
  );
  const env = use((await src.snapshot()).copy());
  const mcp = await env.connect();
  expect(await call(mcp, { action: "diagnose", executionId })).toContain("continuation_changed");
  const answer = {
    action: "step",
    processId: executionId,
    input: { ready: true },
    attemptId: old!.attemptId,
  };
  expect(await call(mcp, answer)).toMatch(/STALE|continuation_changed/i);
  expect(env.messages).toEqual([]);
  expect(await call(mcp, { action: "recover", executionId, nodeId: "review" })).toContain(
    "Assess anew",
  );
  const next = await attempt(env, executionId);
  expect(next!.attemptId).not.toBe(old!.attemptId);
  expect(await call(mcp, { ...answer, attemptId: next!.attemptId })).toContain("materialize/");
});

test("preparation refuses missing facts, unselected visits and paths outside the project", async () => {
  await expect(openScenario({ gaps: ["project at visit"] })).rejects.toThrow("project at visit");
  await expect(openScenario({ runs: [{ graph, history }] })).rejects.toThrow("destination visit");
  await expect(openScenario({ runs: [{ graph, at: second }] })).rejects.toThrow("visit 2");
  await expect(openScenario({ files: { "../outside": "unexpected" } })).rejects.toThrow("relative");
  const local = use(await openScenario());
  symlinkSync(local.project, join(local.project, "loop"));
  await expect(local.snapshot()).rejects.toThrow("Unsupported link");
  unlinkSync(join(local.project, "loop"));
  expect(await call(await local.connect(), { action: "user" })).toContain("owner@scenario.test");
  const recovered = use((await local.snapshot()).copy());
  expect(await call(await recovered.connect(), { action: "user" })).toContain(
    "owner@scenario.test",
  );
});

test("an unavailable subgraph is not a normal first wait", async () => {
  const definition = {
    metadata: graph.metadata,
    nodes: [
      { id: "start", type: "start", connections: { default: "sub" } },
      {
        id: "sub",
        type: "subgraph",
        graphId: "missing",
        inputMapping: {},
        outputMapping: {},
        connections: { success: "end", error: "end" },
      },
      { id: "end", type: "end" },
    ],
  };
  const at = { node: "sub", visit: 1 };
  for (const target of [at, undefined]) {
    await expect(openScenario({ runs: [{ graph: definition, at: target }] })).rejects.toThrow(
      /Unexpected scenario outcome at sub.*handler/,
    );
  }
});

test("a refusal must match the declared wait, including before a corrected answer", async () => {
  const first = { node: "review", visit: 1 };
  const retry = { ...first, expectRefusal: "validation" };
  const invalid = { ...first, input: {} };
  await expect(openScenario({ runs: [{ graph, history: [invalid], at: first }] })).rejects.toThrow(
    /expected no refusal, got validation/,
  );
  await expect(openScenario({ runs: [{ graph, at: retry }] })).rejects.toThrow(
    /expected validation, got no refusal/,
  );
  const env = use(
    await openScenario(
      stringify({
        runs: [
          {
            graph,
            history: [invalid, { ...retry, input: { ready: true } }],
            at: { node: "files", visit: 1 },
          },
        ],
      }),
    ),
  );
  const copy = use((await env.snapshot()).copy());
  expect(copy.prior).toHaveLength(1);
  expect(
    await call(await copy.connect(), { action: "current_step", executionId: copy.runIds[0] }),
  ).toContain("materialize/");
  expect(copy.messages).toEqual([]);
});

test("a scenario never silently merges distinct plugin directories", async () => {
  const common = { "plugins/Foo/manifest.json": "{}", "plugins/Foo/readme": "text" };
  const local = use(await openScenario({ files: common }));
  const aliases = existsSync(join(local.project, "plugins/foo"));
  mkdirSync(join(local.project, "plugins/empty"));
  const snapshot = await local.snapshot();
  for (const copy of [use(snapshot.copy()), use(snapshot.copy())]) {
    expect(readdirSync(join(copy.project, "plugins/Foo")).sort()).toEqual([
      "manifest.json",
      "readme",
    ]);
    expect(readdirSync(join(copy.project, "plugins/empty"))).toEqual([]);
  }
  const input = { files: { ...common, "plugins/foo/index.js": "start()" } };
  for (const declaration of [input, stringify(input)]) {
    if (aliases) {
      await expect(openScenario(declaration)).rejects.toMatchObject({ code: "EEXIST" });
    } else {
      const source = use(await openScenario(declaration));
      const point = await source.snapshot();
      const copy = use(point.copy());
      for (const { project } of [source, copy]) {
        expect(readdirSync(join(project, "plugins")).sort()).toEqual(["Foo", "foo"]);
        expect(readdirSync(join(project, "plugins/foo"))).toEqual(["index.js"]);
      }
    }
  }
});

test("a nonportable name can be corrected before the source is closed", async () => {
  const env = use(await openScenario({ runs: [{ graph }] }));
  const initial = await attempt(env, env.runIds[0]);
  const folder = join(env.project, "src");
  mkdirSync(folder);
  const invalid = join(folder, "draft\\copy");
  writeFileSync(invalid, "draft");
  await expect(env.snapshot()).rejects.toThrow("relative scenario file path");
  renameSync(invalid, join(folder, "copy"));
  const point = await env.snapshot();
  for (const copy of [use(point.copy()), use(point.copy())]) {
    expect(readFileSync(join(copy.project, "src", "copy"), "utf8")).toBe("draft");
    expect((await attempt(copy, copy.runIds[0]))!.attemptId).toBe(initial!.attemptId);
  }
});

test("encoding cannot merge project paths or select another scenario user", async () => {
  await expect(openScenario('files: {"a\\uD800/one": x, "a\\uFFFD/two": y}')).rejects.toThrow(
    "Invalid Unicode",
  );
  await expect(openScenario({ users: { "a\uD800": "admin" } })).rejects.toThrow("Invalid Unicode");
  const local = use(
    await openScenario({ users: { "a\uFFFD": "member" }, files: { "📖": "текст" } }),
  );
  await expect(local.connect("a\uD800")).rejects.toThrow("Invalid Unicode");
  expect(await call(await local.connect("a\uFFFD"), { action: "user" })).toContain("a\uFFFD");
  expect(readFileSync(join(local.project, "📖"), "utf8")).toBe("текст");
});

test("an ambiguous actor cannot replace a member with an administrator", async () => {
  await expect(openScenario({ users: { owner: "member", "owner ": "admin" } })).rejects.toThrow(
    "whitespace",
  );
});

test("preparation refuses keys that would silently disappear during validation", async () => {
  await expect(openScenario("files: {__proto__: guide}")).rejects.toThrow("__proto__");
  const given = { items: [{ ["__proto__"]: "input" }] };
  await expect(openScenario({ runs: [{ graph, given }] })).rejects.toThrow("__proto__");
});

test("numeric-looking YAML names preserve distinct principals and project files", async () => {
  const env = use(
    await openScenario(`
users:
  "1234": member
  001234: admin
files:
  "1234": first
  001234: second
`),
  );
  expect(
    env.sqlite
      .prepare("SELECT id, isAdmin FROM user WHERE id IN ('1234','001234') ORDER BY id")
      .all(),
  ).toEqual([
    { id: "001234", isAdmin: 1 },
    { id: "1234", isAdmin: 0 },
  ]);
  expect(readFileSync(join(env.project, "1234"), "utf8")).toBe("first");
  expect(readFileSync(join(env.project, "001234"), "utf8")).toBe("second");
  await expect(openScenario('users: {"1234": member, 1234: admin}')).rejects.toThrow(/unique/i);
});

test("replaying a historical materialization through MCP returns the original receipt", async () => {
  const definition = {
    ...graph,
    nodes: [
      { id: "start", type: "start", connections: { default: "files" } },
      {
        id: "files",
        type: "materialize",
        basePath: "./guide",
        files: [{ path: "body.md", from: "body" }],
        connections: { success: "work" },
      },
      {
        id: "work",
        type: "agent-directive",
        directive: "Read the material",
        completionCondition: "Ready",
        connections: { success: "end" },
      },
      { id: "end", type: "end" },
    ],
  };
  const env = use(
    await openScenario({
      runs: [
        {
          graph: definition,
          history: [{ node: "files", visit: 1, input: null }],
          at: { node: "work", visit: 1 },
        },
      ],
    }),
  );
  const saved = env.sqlite
    .prepare(
      "SELECT attemptId, response FROM executionMutationAttempt WHERE nodeId='files' AND state='completed'",
    )
    .get() as { attemptId: string; response: string };
  const response = await call(await env.connect(), {
    action: "step",
    processId: env.runIds[0],
    attemptId: saved.attemptId,
    input: null,
  });
  expect(response).toContain("Read the material");
  expect(response).toContain(saved.response);
});

test("declaration cannot attach a child to another user's run", async () => {
  const parent = "4f6df59a-4fb0-4be3-b4dd-2f4230208d83";
  await expect(
    openScenario({
      users,
      runs: [
        { id: parent, graph },
        { parent, owner: "other", graph },
      ],
    }),
  ).rejects.toThrow(/parent.*(belong|owner)/i);
});

test.each(["start", "step"])(
  "an unresolved %s operation cannot become a confirmed snapshot",
  async (operation) => {
    const env = use(await openScenario({ runs: [{ graph }] }));
    const presented = await attempt(env, env.runIds[0]);
    const client = await env.connect();
    const prepared = await call(client, {
      action: "prepare",
      workflowId: presented!.workflowId,
      parentExecutionId: "none",
    });
    expect(prepared).toContain("Start attempt ID:");
    const mutation = env.sqlite
      .prepare(
        "UPDATE executionMutationAttempt SET state='outcome_unknown' WHERE state='presented' AND operation=?",
      )
      .run(operation);
    expect(mutation.changes).toBe(1);
    await expect(env.snapshot()).rejects.toThrow("unsettled");
  },
);
test.each(["unavailable", "fail"])(
  "a %s channel never records a successful delivery",
  async (delivery) => {
    const env = use(await openScenario({ delivery }));
    const result = await (
      await env.connect()
    ).callTool({ name: "communication", arguments: { action: "send", message: "test" } });
    expect(JSON.stringify(result.content)).toMatch(
      /no_configured_channels|all_failed|not configured|failed/i,
    );
    expect(env.messages.map((m) => m.outcome)).toEqual(delivery === "fail" ? ["failed"] : []);
  },
);
test.each(["before", "after"] as const)(
  "a host can stop %s an automatic effect without inventing another wait",
  async (phase) => {
    const seed = use(await openScenario({ runs: [{ graph, history, at: second }] }));
    const snapshot = await seed.snapshot();
    const bounded = use(
      snapshot.copy(
        (point) =>
          point.nodeId === "notify" &&
          point.phase === phase &&
          (point.variables.review as { ready: boolean }).ready,
      ),
    );
    const other = use(snapshot.copy());
    const [id] = bounded.runIds;
    const request = {
      action: "step",
      processId: id,
      attemptId: (await attempt(bounded, id))!.attemptId,
      input: { ready: true },
    };
    const client = await bounded.connect();
    const result = await call(client, request);
    expect(result).toContain("Workflow stopped");
    expect(result).not.toContain("Step attempt ID:");
    expect(await call(await bounded.connect(), request)).toEqual(result);
    const run = await bounded.runtime.repository.getExecution(id);
    expect(run?.stopReason).toBeTruthy();
    expect(run?.waitingForInputNodeId).toBeFalsy();
    expect(
      run?.visits?.filter((v) => v.nodeId === "review" && v.exitKey === "success"),
    ).toHaveLength(2);
    expect(await attempt(bounded, id)).toBeFalsy();
    const endings = (scenario: Scenario) =>
      scenario.sqlite
        .prepare(
          "SELECT action, source, json_extract(metadata, '$.outcome') AS outcome FROM auditLog WHERE resourceId=? AND action IN ('execution:complete','execution:cancel')",
        )
        .all(id);
    expect(endings(bounded)).toEqual([
      { action: "execution:cancel", source: "mcp", outcome: "stopped" },
    ]);
    expect(bounded.messages).toHaveLength(phase === "after" ? 1 : 0);
    expect(await call(await other.connect(), request)).toContain("materialize/");
    expect(other.messages).toHaveLength(1);
    await call(await other.connect(), {
      ...request,
      attemptId: (await attempt(other, id))!.attemptId,
      input: {},
    });
    expect(endings(other)).toEqual([
      { action: "execution:complete", source: "mcp", outcome: null },
    ]);
  },
);

test("an answered wait does not count as another arrival", async () => {
  let arrivals = 0;
  const s = use(
    await openScenario(
      { runs: [{ graph }] },
      (point) => point.nodeId === "review" && point.phase === "before" && ++arrivals === 2,
    ),
  );
  const [id] = s.runIds;
  const request = {
    action: "step",
    processId: id,
    attemptId: (await attempt(s, id))!.attemptId,
    input: { ready: false },
  };
  expect(await call(await s.connect(), request)).toContain("Workflow stopped");
  expect((await s.runtime.repository.getExecution(id))?.visits?.map((v) => v.nodeId)).toEqual([
    "start",
    "review",
    "route",
  ]);
});

test.each(["entry", "resume", "child-end"])(
  "a nested boundary stops the outer run without a phantom prompt (%s)",
  async (stage) => {
    const child =
      stage === "child-end"
        ? {
            metadata: graph.metadata,
            nodes: [
              { id: "start", type: "start", connections: { default: "child-end" } },
              { id: "child-end", type: "end" },
            ],
          }
        : graph;
    const initial = use(await openScenario({ runs: [{ graph: child }] }));
    const childRun = await initial.runtime.repository.getExecution(initial.runIds[0]);
    const parent: WorkflowGraph = {
      metadata: { ...graph.metadata, name: "Outer" },
      nodes: [
        { id: "start", type: "start", connections: { default: "sub" } },
        {
          id: "sub",
          type: "subgraph",
          graphId: childRun!.workflowId,
          inputMapping: {},
          outputMapping: {},
          connections: { success: "message", error: "end" },
        },
        {
          id: "message",
          type: "user-notification",
          message: "Outer effect",
          connections: { default: "end" },
        },
        { id: "end", type: "end" },
      ],
    };
    const s = use(
      (await initial.snapshot()).copy((point) =>
        stage === "child-end"
          ? point.phase === "after" && point.nodeId === "child-end"
          : point.phase === "before" && point.nodeId === (stage === "resume" ? "notify" : "review"),
      ),
    );
    const userId = "owner";
    const saved = await s.services.workflow.save({
      graph: parent,
      userId,
    });
    const { repository, executor } = s.runtime;
    const stored = (await repository.getWorkflowGraph(saved.id, userId))!;
    const run = executor.createWorkflowExecution(stored, undefined, userId);
    await repository.saveExecution(run);
    const id = run.executionId;
    let response = await executor.executeStep(id, undefined, undefined, {
      userId,
      createPresentation: true,
    });
    if (stage === "resume") {
      const a = await attempt(s, id);
      expect(a?.state).toBe("presented");
      response = await call(await s.connect(), {
        action: "step",
        processId: id,
        attemptId: a!.attemptId,
        input: { ready: true },
      });
    }
    expect(response).toContain("Workflow stopped");
    expect(await attempt(s, id)).toBeFalsy();
    expect((await repository.getExecution(id))?.stopReason).toBeTruthy();
    expect(s.messages).toEqual([]);
  },
);
