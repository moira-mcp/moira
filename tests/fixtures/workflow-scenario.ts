import Database from "better-sqlite3";
import { rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isRefusal, metadataRevision, type ExecutionError } from "@mcp-moira/shared";
import {
  CommunicationChannelRegistry,
  type PortableCommunicationMessage,
  type ExecutionBoundary,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { user } from "../../packages/shared/src/database/schema.js";
import { createMoiraContainer } from "../../packages/mcp-server/src/application.js";
import { runWithMCPContext } from "../../packages/mcp-server/src/core/request-context.js";
import { executeStep } from "../../packages/mcp-server/src/tools/execute-step.js";
import { createProject, captureProject } from "./scenario-project.js";
import { runtimeDatabase } from "./runtime.js";

// Key normalization could silently grant a different scenario actor's permissions.
const name = z
  .string()
  .min(1)
  .refine((value) => value === value.trim(), "Unexpected surrounding whitespace");
const position = z.strictObject({
  node: name,
  visit: z.number().int().positive(),
  expectRefusal: z.enum(["validation", "handler", "system"]).optional(),
});
const run = z.strictObject({
  id: z.uuid().optional(),
  owner: name.default("owner"),
  graph: z.record(z.string(), z.json()),
  parent: z.uuid().optional(),
  given: z.record(z.string(), z.json()).optional(),
  note: z.string().optional(),
  history: z.array(position.extend({ input: z.json() })).default([]),
  at: position.optional(),
});
const source = z.strictObject({
  users: z.record(name, z.enum(["member", "admin"])).default({ owner: "member" }),
  files: z.record(z.string(), z.string()).default({}),
  delivery: z.enum(["capture", "unavailable", "fail"]).default("capture"),
  runs: z.array(run).default([]),
  reconstructedFrom: name.optional(),
  changes: z.array(name).default([]),
  gaps: z.array(name).default([]),
});

type Origin = {
  kind: "synthetic" | "reconstructed";
  reconstructedFrom?: string;
  changes: string[];
};
type Input = z.output<typeof source>;
type Delivery = PortableCommunicationMessage & { outcome: "delivered" | "failed" };
type Snapshot = {
  database: Buffer;
  project: ReturnType<typeof captureProject>;
  prior: Delivery[];
  origin: Origin;
  delivery: Input["delivery"];
  runIds: string[];
};

function open(state: Snapshot | Input, boundary?: ExecutionBoundary) {
  const copy = "database" in state;
  const project = createProject(copy ? state.project : new Map(Object.entries(state.files)));
  let sqlite: Database.Database | undefined;
  try {
    sqlite = copy ? new Database(Buffer.from(state.database)) : new Database(":memory:");
    return bind(sqlite, project, state, boundary);
  } catch (error) {
    sqlite?.close();
    rmSync(project, { recursive: true, force: true });
    throw error;
  }
}

function bind(
  sqlite: Database.Database,
  project: string,
  state: Snapshot | Input,
  boundary?: ExecutionBoundary,
) {
  const copy = "database" in state;
  sqlite.pragma("foreign_keys = ON");
  const db = runtimeDatabase(sqlite);
  const channels = new CommunicationChannelRegistry();
  const messages: Delivery[] = [];
  const prior = copy ? structuredClone(state.prior) : [];
  const delivery = state.delivery;
  if (delivery !== "unavailable")
    channels.register({
      id: "scenario",
      provider: "scenario",
      capabilities: { text: true, image: false, document: false, trusted: false },
      metadata: { title: "Local scenario", origin: "builtin", settingKeys: [] },
      isConfigured: async () => true,
      deliver: async ({ text, format, silent, purpose }) => {
        messages.push({
          text,
          format,
          silent,
          purpose,
          outcome: delivery === "fail" ? "failed" : "delivered",
        });
        if (delivery === "fail") throw new Error("Scenario delivery failed");
      },
    });
  const container = createMoiraContainer()
    .register("db", db)
    .register("executionBoundary", boundary)
    .register("baseUrl", "https://scenario.test")
    .register("appPrefix", "/app")
    .register("channels", channels)
    .register("adapters", { staticDomain: "static.scenario.test" });
  const runtime = container.resolve("runtime");
  const app = container.resolve("mcp");
  const tools = container.resolve("tools");
  const clients = new Set<Client>();
  const runIds = copy ? [...state.runIds] : [];
  const origin: Origin = copy
    ? structuredClone(state.origin)
    : {
        kind: state.reconstructedFrom ? "reconstructed" : "synthetic",
        reconstructedFrom: state.reconstructedFrom,
        changes: state.changes,
      };
  const { services } = runtime.bindings;
  let closed = false;

  async function connect(userId = "owner", agent = "codex") {
    checkText(userId);
    if (closed || !sqlite.prepare("SELECT 1 FROM user WHERE id = ?").get(userId))
      throw new Error("Unavailable scenario identity");
    const server = await app.createServer({ userId, agent });
    const client = new Client({ name: "scenario", version: "1.0.0" });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    clients.add(client);
    await server.connect(remote);
    await client.connect(local);
    return client;
  }

  async function stop() {
    closed = true;
    await container.close();
    await Promise.all([...clients].map((c) => c.close()));
    clients.clear();
  }
  async function close() {
    if (!sqlite.open) return;
    try {
      await stop();
    } finally {
      sqlite.close();
      rmSync(project, { recursive: true, force: true });
    }
  }

  function checkSettled() {
    if (
      sqlite.inTransaction ||
      sqlite
        .prepare(
          "SELECT 1 FROM executionMutationAttempt WHERE state IN ('executing','outcome_unknown')",
        )
        .get()
    )
      throw new Error("Cannot snapshot an unsettled operation");
    if (
      sqlite
        .prepare("SELECT 1 FROM executionLock WHERE status IN ('active','pending_delivery')")
        .get()
    )
      throw new Error("Cannot copy an active lock");
  }

  // Validate recoverable input errors before closing admission. The caller owns file writers.
  async function snapshot() {
    if (closed) throw new Error("Scenario is closed");
    checkSettled();
    const files = captureProject(project);
    await stop();
    checkSettled();
    // Only the local scenario database may be cloned. Receipts are facts, bearer links are not.
    const image = new Database(sqlite.serialize());
    try {
      image.exec(
        "DELETE FROM workflow_tokens; DELETE FROM artifactToken; DELETE FROM workflowInvite WHERE usedAt IS NULL",
      );
      const frozen: Snapshot = {
        database: image.serialize(),
        project: files,
        origin: structuredClone(origin),
        prior: structuredClone([...prior, ...messages]),
        delivery,
        runIds: [...runIds],
      };
      return { copy: (limit?: ExecutionBoundary) => open(frozen, limit) };
    } finally {
      image.close();
    }
  }
  return {
    project,
    sqlite,
    runtime,
    services,
    tools,
    app,
    connect,
    close,
    snapshot,
    runIds,
    origin,
    prior,
    messages,
    fromSnapshot: copy,
  };
}

export type Scenario = ReturnType<typeof open>;

async function loadRun(env: Scenario, seed: z.output<typeof run>) {
  const { owner: userId, parent, history } = seed;
  const { repository, executor } = env.runtime;
  if (!env.sqlite.prepare("SELECT 1 FROM user WHERE id=?").get(userId))
    throw new Error("Unknown run owner");
  if (history.length && !seed.at) throw new Error("Specify the destination visit after history");
  const graph = seed.graph as unknown as WorkflowGraph;
  const saved = await env.services.workflow.save({ graph, userId });
  if (saved.validation?.status !== "valid")
    throw new Error("Invalid scenario workflow: " + JSON.stringify(saved.validation?.errors));
  const stored = await repository.getWorkflowGraph(saved.id, userId);
  if (!stored) throw new Error("Scenario workflow unavailable");
  const id = seed.id ?? randomUUID();
  if (env.runIds.includes(id)) throw new Error("Duplicate run " + id);
  await repository.saveExecution(
    executor.createWorkflowExecution(stored, seed.given, userId, seed.note, undefined, id),
  );
  if (parent) {
    const created = await repository.getExecution(id);
    await repository.setExecutionParent(
      id,
      parent,
      userId,
      created!.revision,
      metadataRevision(null),
    );
  }
  await executor.executeStep(id, undefined, undefined, { userId, createPresentation: true });
  // A refused input can settle its receipt and leave us on the very same visit.
  let journal: ExecutionError[] = [];
  async function check(at?: z.output<typeof position>) {
    const current = await repository.getExecution(id);
    if (!current) throw new Error("Missing scenario run " + id);
    const errors = current.errors ?? [];
    if (!isDeepStrictEqual(errors.slice(0, journal.length), journal))
      throw new Error("Incomplete error history in scenario " + id);
    const failures = errors.slice(journal.length).filter(isRefusal);
    journal = errors;
    if (failures.length > 1 || failures[0]?.errorType !== at?.expectRefusal)
      throw new Error(
        "Unexpected scenario outcome at " +
          current.currentNodeId +
          ": expected " +
          (at?.expectRefusal ?? "no refusal") +
          ", got " +
          (failures.map((f) => f.errorType).join(", ") || "no refusal"),
      );
    if (!at) return;
    const visits = current.visits?.filter((v) => !v.adjusted && v.nodeId === at.node).length;
    const attempt = await repository.getCurrentExecutionAttempt(id, userId);
    if (
      current.currentNodeId !== at.node ||
      visits !== at.visit ||
      attempt?.state !== "presented" ||
      attempt.nodeId !== at.node
    )
      throw new Error("Expected " + at.node + " visit " + at.visit + " in " + id);
    return attempt.attemptId;
  }
  for (const item of history) {
    const attempt = await check(item);
    if (!attempt) throw new Error("Missing attempt at " + item.node);
    const result = await runWithMCPContext({ userId }, () =>
      executeStep({ processId: id, input: item.input, attemptId: attempt }, env.tools),
    );
    if (!result.success)
      throw new Error(result.error ?? "Failed to prepare history at " + item.node);
    const accepted = await repository.getExecutionAttempt(attempt);
    if (accepted?.state !== "completed") throw new Error("History did not settle at " + item.node);
  }
  await check(seed.at);
  env.runIds.push(id);
}

// Encoding a lone surrogate for SQLite or the filesystem would alias a literal U+FFFD.
function checkText(value: string) {
  if (/\p{Surrogate}/u.test(value)) throw new Error("Invalid Unicode in scenario");
}

function checkInput(value: unknown): void {
  if (typeof value === "string") return checkText(value);
  if (!value || typeof value !== "object") return;
  // Zod silently drops this own key, including in nested graph and input data.
  if (Object.hasOwn(value, "__proto__")) throw new Error("Unsupported scenario key: __proto__");
  for (const [key, child] of Object.entries(value)) {
    checkText(key);
    checkInput(child);
  }
}

/** Accept only the declared prefix. A caller supplies sanitized data, never an installed store. */
export async function openScenario(input: unknown = {}, boundary?: ExecutionBoundary) {
  const data = typeof input === "string" ? parse(input, { stringKeys: true }) : input;
  checkInput(data);
  const seed = source.parse(data);
  if (seed.gaps.length) throw new Error("Incomplete scenario: " + seed.gaps.join("; "));
  const env = open(seed, boundary);
  try {
    const now = new Date().toISOString();
    for (const [id, role] of Object.entries(seed.users)) {
      env.services.db
        .insert(user)
        .values({
          id,
          handle: id,
          email: id + "@scenario.test",
          isAdmin: role === "admin",
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
    for (const spec of seed.runs) await loadRun(env, spec);
    return env;
  } catch (error) {
    await env.close();
    throw error;
  }
}
