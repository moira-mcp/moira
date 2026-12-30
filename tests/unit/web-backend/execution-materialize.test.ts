import { Buffer } from "node:buffer";
import express from "express";
import { describe, expect, test } from "@jest/globals";
import request from "supertest";
import { extract } from "tar-stream";
import {
  TokenManager,
  metadataRevision,
  type WorkflowToken,
  type CommunicationOwnerScope,
} from "@mcp-moira/shared";
import {
  type CommunicationFileOwner,
  type MaterializeFile,
  resolveMaterializeDelivery,
  type WorkflowExecution,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { createExecutionMaterializeRoutes } from "../../../packages/web-backend/src/routes/execution-materialize.js";
import { setupErrorMiddleware } from "../../../packages/web-backend/src/middleware/error-middleware.js";

type ArchiveSource = ReturnType<Parameters<typeof createExecutionMaterializeRoutes>[0]>;
function archiveRoutes(
  tokens: ArchiveSource["tokens"],
  repository: ArchiveSource["repository"],
  fileOwner?: CommunicationFileOwner,
) {
  return createExecutionMaterializeRoutes(() => ({
    tokens,
    repository,
    fileOwner,
    materialize: (token) => resolveMaterializeDelivery(token, tokens, repository),
  }));
}

const grant: WorkflowToken = {
  token: "grant",
  workflowId: null,
  executionId: "execution-1",
  nodeId: "materialize",
  userId: "user-1",
  type: "materialize",
  workflowVersion: null,
  executionRevision: null,
  optionsJson: null,
  expiresAt: Date.now() + TokenManager.MATERIALIZE_TTL_MS,
  used: false,
  createdAt: Date.now(),
};

const execution: WorkflowExecution = {
  revision: 0,
  executionId: "execution-1",
  workflowId: "workflow-1",
  userId: "user-1",
  currentNodeId: "materialize",
  waitingForInputNodeId: "materialize",
  globalContext: {
    executionId: "execution-1",
    workflowId: "workflow-1",
    userId: "user-1",
    variables: { name: "runtime", source: "stale execution snapshot" },
    nodeStates: {},
  },
  status: "running",
  createdAt: Date.now(),
  updatedAt: Date.now(),
};

function graph(source: string): WorkflowGraph {
  return {
    id: "workflow-1",
    metadata: { name: "Test", version: "1.0.0", description: "Test" },
    variableRegistry: {
      source: { type: "string", description: "Current source", default: source },
      name: { type: "string", description: "Runtime name", default: "registry" },
    },
    nodes: [
      { id: "start", type: "start", connections: { default: "materialize" } },
      {
        id: "materialize",
        type: "materialize",
        basePath: "out",
        files: [{ path: "result.md", from: "source" }],
        connections: { success: "end" },
      },
      { id: "end", type: "end" },
    ],
  };
}

function graphWithFiles(source: string, files: MaterializeFile[]): WorkflowGraph {
  const current = graph(source);
  return {
    ...current,
    nodes: current.nodes.map((candidate) =>
      candidate.type === "materialize" ? { ...candidate, files } : candidate,
    ),
  };
}

async function tarEntries(buffer: Buffer): Promise<Array<{ name: string; content: string }>> {
  const parser = extract();
  const entries: Array<{ name: string; content: string }> = [];
  return new Promise((resolve, reject) => {
    parser.on("entry", (header, stream, next) => {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.once("end", () => {
        entries.push({ name: header.name, content: Buffer.concat(chunks).toString("utf8") });
        next();
      });
      stream.once("error", reject);
    });
    parser.once("finish", () => resolve(entries));
    parser.once("error", reject);
    parser.end(buffer);
  });
}

/**
 * Supertest's parser signature names its first argument a Response; what it hands over is the
 * readable stream of the body, which is what this reads.
 */
function binaryParser(
  response: NodeJS.ReadableStream,
  callback: (error: Error | null, body?: Buffer) => void,
): void {
  const chunks: Buffer[] = [];
  response.on("data", (chunk: Buffer) => chunks.push(chunk));
  response.once("end", () => callback(null, Buffer.concat(chunks)));
  response.once("error", callback);
}

const ownerScope: Extract<CommunicationOwnerScope, { kind: "controller" }> = {
  kind: "controller",
  userId: "user-1",
  deviceId: "620b1509-24ea-48d4-a73e-063fae51e166",
  deviceGeneration: 2,
  connectionId: "620b1509-24ea-48d4-a73e-063fae51e167",
};
type Archive = ReturnType<TokenManager["getMaterializeArchive"]>;
function archiveStore(
  authorize = () => true,
  validate = () => grant as WorkflowToken | null,
  archive: Archive = null,
) {
  return {
    validateToken: validate,
    authorizeMaterializeToken: authorize,
    getMaterializeArchive: () => archive,
    freezeMaterializeArchive(...args: Parameters<TokenManager["freezeMaterializeArchive"]>) {
      return (archive ??= { bytes: args[5] });
    },
  };
}

describe("GET /api/public/executions/materialize/:token", () => {
  test.each([
    {
      name: "file-parent collision",
      files: [
        { path: "a", content: "" },
        { path: "a/b", content: "" },
      ],
      source: "text",
    },
    {
      name: "drive-prefixed path",
      files: [{ path: "C:/guide.md", from: "source" }],
      source: "text",
    },
    {
      name: "lone-surrogate path",
      files: [{ path: "guide\ud800.md", from: "source" }],
      source: "text",
    },
    {
      name: "lone-surrogate content",
      files: [{ path: "guide.md", from: "source" }],
      source: "text\ud800",
    },
  ])(
    "$name refuses before assignment and the corrected definition can reuse the same grant",
    async (scenario) => {
      const tokens = archiveStore();
      let definition = graphWithFiles(scenario.source, scenario.files as MaterializeFile[]);
      const app = express().use(
        "/api/public/executions",
        archiveRoutes(tokens, {
          getExecution: async () => execution,
          getWorkflowGraph: async () => definition,
        }),
      );
      app.use(setupErrorMiddleware());
      const refused = await request(app).get("/api/public/executions/materialize/grant");
      expect(refused.status).toBe(400);
      expect(refused.body).toEqual({ error: "Materialize archive could not be generated" });
      expect(tokens.getMaterializeArchive()).toBeNull();
      definition = graph("corrected {{name}}");
      const successful = await request(app)
        .get("/api/public/executions/materialize/grant")
        .buffer(true)
        .parse(binaryParser as unknown as (str: string) => unknown);
      expect(successful.status).toBe(200);
      expect(await tarEntries(successful.body as Buffer)).toEqual([
        {
          name: "result.md",
          content: "corrected runtime",
        },
      ]);
    },
  );

  test("a bound but absent original publication is collected without another render or submit", async () => {
    const requestId = "ws1-11111111-1111-4111-8111-111111111111";
    const tokens = archiveStore(undefined, undefined, { owner: ownerScope, requestId });
    const collected: string[] = [];
    const owner: CommunicationFileOwner = {
      async collect(_user, id) {
        collected.push(id);
        return { requestId: id, state: "absent" };
      },
      async select() {
        throw new Error("cannot reassign original");
      },
      async submit() {
        throw new Error("cannot resubmit original");
      },
      async openPublication() {
        throw new Error("absent publication");
      },
    };
    const app = express().use(
      "/api/public/executions",
      archiveRoutes(
        tokens,
        {
          getExecution: async () => execution,
          getWorkflowGraph: async () =>
            graphWithFiles("missing source must not render", [
              { path: "result.md", from: "undeclared" },
            ]),
        },
        owner,
      ),
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await request(app).get("/api/public/executions/materialize/grant");
      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({
        code: "COMMUNICATION_OUTCOME_UNCONFIRMED",
        request_id: requestId,
      });
    }
    expect(collected).toEqual([requestId, requestId]);
  });

  test("context changed across asynchronous resolution refuses before assigning an owner effect", async () => {
    let current = structuredClone(execution);
    const revision = metadataRevision(current.globalContext);
    const tokens = archiveStore(
      () => true,
      () => ({ ...grant, optionsJson: JSON.stringify({ contextRevision: revision }) }),
    );
    let graphReads = 0;
    const app = express().use(
      "/api/public/executions",
      archiveRoutes(tokens, {
        getExecution: async () => structuredClone(current),
        getWorkflowGraph: async () => {
          await Promise.resolve();
          if (++graphReads === 2)
            current = {
              ...current,
              globalContext: {
                ...current.globalContext,
                variables: { ...current.globalContext.variables, changed: true },
              },
            };
          return graph("content");
        },
      }),
    );
    const result = await request(app).get("/api/public/executions/materialize/grant");
    expect(result.status).toBe(401);
    expect(tokens.getMaterializeArchive()).toBeNull();
  });

  test("concurrent readers download the same server archive and later reads do not rerender changed text", async () => {
    const tokens = archiveStore();
    let arrivals = 0;
    let releaseBoth!: () => void;
    const bothArrived = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    let currentDefinition = graph("📘 Инструкция для {{name}}");
    const repository = {
      getExecution: async () => {
        arrivals++;
        if (arrivals === 2) releaseBoth();
        await bothArrived;
        return execution;
      },
      getWorkflowGraph: async () => currentDefinition,
    };
    const app = express().use("/api/public/executions", archiveRoutes(tokens, repository));

    const responses = await Promise.all([
      request(app)
        .get("/api/public/executions/materialize/grant")
        .buffer(true)
        .parse(binaryParser as unknown as (str: string) => unknown),
      request(app)
        .get("/api/public/executions/materialize/grant")
        .buffer(true)
        .parse(binaryParser as unknown as (str: string) => unknown),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const [successful, concurrent] = responses;
    expect(concurrent.body).toEqual(successful.body);
    for (const response of responses) {
      expect(response.headers["content-type"]).toContain("application/x-tar");
      expect(response.headers["content-disposition"]).toBe(
        'attachment; filename="materialize.tar"',
      );
      expect(await tarEntries(response.body as Buffer)).toEqual([
        {
          name: "result.md",
          content: "📘 Инструкция для runtime",
        },
      ]);
    }
    currentDefinition = graph("changed definition for {{name}}");
    const repeated = await request(app)
      .get("/api/public/executions/materialize/grant")
      .buffer(true)
      .parse(binaryParser as unknown as (str: string) => unknown);
    expect(repeated.status).toBe(200);
    expect(repeated.body).toEqual(successful.body);
  });

  test("publishes sets above the former count, individual and aggregate archive caps", async () => {
    const content = "x".repeat(1024 * 1024 + 1);
    const files: MaterializeFile[] = Array.from({ length: 101 }, (_, index) =>
      index < 11 ? { path: `${index}.txt`, from: "source" } : { path: `${index}.txt`, content: "" },
    );
    const tokens = archiveStore();
    const app = express().use(
      "/api/public/executions",
      archiveRoutes(tokens, {
        getExecution: async () => execution,
        getWorkflowGraph: async () => graphWithFiles(content, files),
      }),
    );
    const response = await request(app)
      .get("/api/public/executions/materialize/grant")
      .buffer(true)
      .parse(binaryParser as unknown as (str: string) => unknown);
    expect(response.status).toBe(200);
    const entries = await tarEntries(response.body as Buffer);
    expect(entries).toHaveLength(101);
    expect(entries[10]).toEqual({ name: "10.txt", content });
    expect(entries[100]).toEqual({ name: "100.txt", content: "" });
    expect((response.body as Buffer).length).toBeGreaterThan(10 * 1024 * 1024);
  });

  test("returns no tar and preserves the grant for a declared non-string source", async () => {
    const tokens = archiveStore();
    const nonStringGraph = graph("fresh");
    nonStringGraph.variableRegistry!.source = {
      type: "number",
      description: "Not valid materialize content",
      default: 42,
    };
    const repository = {
      getExecution: async () => execution,
      getWorkflowGraph: async () => nonStringGraph,
    };
    const app = express().use("/api/public/executions", archiveRoutes(tokens, repository));

    const response = await request(app).get("/api/public/executions/materialize/grant");
    expect(response.status).toBe(400);
    expect(response.headers["content-type"]).not.toContain("application/x-tar");
    expect(response.body.error).toBe("Materialize archive could not be generated");
    expect(tokens.getMaterializeArchive()).toBeNull();
  });

  test("rejects expired, wrong-node, unsafe, and colliding requests without archive data", async () => {
    const cases: Array<{
      name: string;
      expectedStatus: number;
      validate?: () => WorkflowToken | null;
      execution: WorkflowExecution;
      graph: WorkflowGraph;
    }> = [
      {
        name: "expired",
        expectedStatus: 401,
        validate: () => null,
        execution,
        graph: graph("fresh"),
      },
      {
        name: "wrong node",
        expectedStatus: 401,
        execution: { ...execution, waitingForInputNodeId: "other" },
        graph: graph("fresh"),
      },
      {
        name: "wrong current node",
        expectedStatus: 401,
        execution: { ...execution, currentNodeId: "other" },
        graph: graph("fresh"),
      },
      {
        name: "wrong user",
        expectedStatus: 401,
        execution: { ...execution, userId: "other-user" },
        graph: graph("fresh"),
      },
      {
        name: "unsafe rendered path",
        expectedStatus: 400,
        execution: {
          ...execution,
          globalContext: {
            ...execution.globalContext,
            variables: { ...execution.globalContext.variables, target: "../escape" },
          },
        },
        graph: {
          ...graph("fresh"),
          nodes: graph("fresh").nodes.map((candidate) =>
            candidate.type === "materialize"
              ? { ...candidate, files: [{ path: "{{target}}", from: "source" }] }
              : candidate,
          ),
        },
      },
      {
        name: "rendered collision",
        expectedStatus: 400,
        execution: {
          ...execution,
          globalContext: {
            ...execution.globalContext,
            variables: {
              ...execution.globalContext.variables,
              first: "dir\\same",
              second: "dir/same",
            },
          },
        },
        graph: {
          ...graph("fresh"),
          nodes: graph("fresh").nodes.map((candidate) =>
            candidate.type === "materialize"
              ? {
                  ...candidate,
                  files: [
                    { path: "{{first}}", from: "source" },
                    { path: "{{second}}", content: "" },
                  ],
                }
              : candidate,
          ),
        },
      },
    ];

    for (const scenario of cases) {
      const tokens = archiveStore(() => true, scenario.validate ?? (() => grant));
      const repository = {
        getExecution: async () => scenario.execution,
        getWorkflowGraph: async () => scenario.graph,
      };
      const app = express().use("/api/public/executions", archiveRoutes(tokens, repository));
      const response = await request(app).get("/api/public/executions/materialize/grant");
      expect(response.status).toBe(scenario.expectedStatus);
      expect(response.headers["content-type"]).not.toContain("application/x-tar");
      expect(typeof response.body.error).toBe("string");
      expect(tokens.getMaterializeArchive()).toBeNull();
    }
  });

  test("forwards unexpected failures to the HTTP error boundary", async () => {
    const tokens = archiveStore();
    const repository = {
      getExecution: async (): Promise<WorkflowExecution | null> => {
        throw new Error("unexpected repository defect");
      },
      getWorkflowGraph: async () => graph("fresh"),
    };
    const boundary: express.ErrorRequestHandler = (error, _req, res, _next) => {
      expect(error).toBeInstanceOf(Error);
      res.status(500).json({ error: "Internal server error" });
    };
    const app = express()
      .use("/api/public/executions", archiveRoutes(tokens, repository))
      .use(boundary);

    const response = await request(app).get("/api/public/executions/materialize/grant");
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: "Internal server error" });
    expect(JSON.stringify(response.body)).not.toContain("unexpected repository defect");
    expect(tokens.getMaterializeArchive()).toBeNull();
  });
});
