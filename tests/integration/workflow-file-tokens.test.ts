import { resolveMaterializeDelivery } from "@mcp-moira/workflow-engine";
/**
 * Workflow File Token Integration Tests
 * Tests token lifecycle: create, validate, use, expire
 */

import { describe, test, expect, beforeEach, afterEach, jest } from "@jest/globals";
import express from "express";
import Database from "better-sqlite3";
import request from "supertest";
import {
  DatabaseError,
  getSqliteInstance,
  metadataRevision,
  TokenManager,
  type CommunicationOwnerScope,
} from "@mcp-moira/shared";
import type { WorkflowExecution, WorkflowGraph } from "@mcp-moira/workflow-engine";
import {
  DatabaseRepository,
  ProgressImageService,
  type IDataRepository,
} from "@mcp-moira/workflow-engine";
import { createExecutionMaterializeRoutes } from "../../packages/web-backend/src/routes/execution-materialize.js";
import { communicationOwnerFixture } from "../fixtures/communication-owner.js";

describe("Workflow File Tokens", () => {
  let tokenManager: TokenManager;
  const testUserId = "system-admin"; // Use existing admin user

  beforeEach(() => {
    tokenManager = TokenManager.getInstance();
    tokenManager.clear(); // Clean state before each test
  });

  afterEach(() => {
    tokenManager.clear();
    const db = getSqliteInstance();
    db.prepare("DELETE FROM workflowExecution WHERE executionId = ?").run(
      "materialize-token-execution",
    );
    db.prepare("DELETE FROM workflow WHERE id = ?").run("materialize-token-workflow");
    db.prepare("DELETE FROM workflowExecution WHERE executionId = ?").run(
      "progress-token-execution",
    );
    db.prepare("DELETE FROM workflow WHERE id = ?").run("progress-token-workflow");
    jest.restoreAllMocks();
  });

  function seedMaterializeExecution(): void {
    const db = getSqliteInstance();
    const now = Date.now();
    db.prepare(
      `INSERT INTO workflow
       (id, userId, slug, name, version, graph, visibility, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, 'private', ?, ?)`,
    ).run(
      "materialize-token-workflow",
      testUserId,
      "materialize-token-workflow",
      "Materialize token workflow",
      "1.0.0",
      "{}",
      now,
      now,
    );
    db.prepare(
      `INSERT INTO workflowExecution
       (executionId, workflowId, userId, state, currentNodeId, waitingForInputNodeId, context, createdAt, updatedAt)
       VALUES (?, ?, ?, 'running', 'materialize', 'materialize', '{}', ?, ?)`,
    ).run("materialize-token-execution", "materialize-token-workflow", testUserId, now, now);
  }

  function seedProgressExecution(): void {
    const db = getSqliteInstance();
    const now = Date.now();
    db.prepare(
      `INSERT INTO workflow
       (id, userId, slug, name, version, graph, visibility, createdAt, updatedAt)
       VALUES ('progress-token-workflow', ?, 'progress-token-workflow', 'Progress', '2.0.0', '{}', 'private', ?, ?)`,
    ).run(testUserId, now, now);
    db.prepare(
      `INSERT INTO workflowExecution
       (executionId, workflowId, userId, state, currentNodeId, context, revision, createdAt, updatedAt)
       VALUES ('progress-token-execution', 'progress-token-workflow', ?, 'running', 'work', '{}', 3, ?, ?)`,
    ).run(testUserId, now, now);
  }

  test("createUploadToken generates valid token", () => {
    const token = tokenManager.createUploadToken(testUserId, 3600000); // 1 hour

    expect(token).toBeDefined();
    expect(typeof token).toBe("string");
    expect(token.length).toBeGreaterThan(0);

    const tokenData = tokenManager.getTokenData(token);
    expect(tokenData).toBeDefined();
    expect(tokenData!.type).toBe("upload");
    expect(tokenData!.workflowId).toBeNull();
    expect(tokenData!.userId).toBe(testUserId);
    expect(tokenData!.used).toBe(false);
  });

  test("createDownloadToken generates valid token with workflowId", () => {
    const workflowId = "test-workflow-123";
    const token = tokenManager.createDownloadToken(workflowId, testUserId, 3600000);

    expect(token).toBeDefined();
    const tokenData = tokenManager.getTokenData(token);
    expect(tokenData).toBeDefined();
    expect(tokenData!.type).toBe("download");
    expect(tokenData!.workflowId).toBe(workflowId);
    expect(tokenData!.userId).toBe(testUserId);
    expect(tokenData!.used).toBe(false);
  });

  test("validateToken returns token data for valid token", () => {
    const token = tokenManager.createUploadToken(testUserId, 3600000);
    const tokenData = tokenManager.validateToken(token, "upload");

    expect(tokenData).toBeDefined();
    expect(tokenData!.token).toBe(token);
    expect(tokenData!.type).toBe("upload");
    expect(tokenData!.userId).toBe(testUserId);
  });

  test("validateToken returns null for wrong type", () => {
    const token = tokenManager.createUploadToken(testUserId, 3600000);
    const tokenData = tokenManager.validateToken(token, "download");

    expect(tokenData).toBeNull();
  });

  test("validateToken returns null for non-existent token", () => {
    const tokenData = tokenManager.validateToken("non-existent-token", "upload");

    expect(tokenData).toBeNull();
  });

  test("materialize token has a fixed five-minute TTL and execution/node binding", () => {
    seedMaterializeExecution();
    const now = 1_800_000_000_000;
    jest.spyOn(Date, "now").mockReturnValue(now);
    const token = tokenManager.createMaterializeToken(
      "materialize-token-execution",
      "materialize",
      testUserId,
    );
    const tokenData = tokenManager.getTokenData(token)!;
    expect(tokenData.type).toBe("materialize");
    expect(tokenData.executionId).toBe("materialize-token-execution");
    expect(tokenData.nodeId).toBe("materialize");
    expect(tokenData.expiresAt - tokenData.createdAt).toBe(TokenManager.MATERIALIZE_TTL_MS);

    jest.spyOn(Date, "now").mockRestore();
    const clock = jest.spyOn(Date, "now");
    clock.mockReturnValue(tokenData.expiresAt - 1);
    expect(tokenManager.validateToken(token, "materialize")).not.toBeNull();
    clock.mockReturnValue(tokenData.expiresAt);
    expect(tokenManager.validateToken(token, "materialize")).toBeNull();
  });

  test("current materialize grant resolves the newest presentation and ignores superseded ones", () => {
    seedMaterializeExecution();
    const superseded = tokenManager.createMaterializeToken(
      "materialize-token-execution",
      "materialize",
      testUserId,
    );
    const clock = jest.spyOn(Date, "now");
    clock.mockReturnValue(Date.now() + 1000);
    const current = tokenManager.createMaterializeToken(
      "materialize-token-execution",
      "materialize",
      testUserId,
    );
    clock.mockRestore();

    // Serving the superseded grant would deliver a presentation the agent is no longer on.
    const resolved = tokenManager.getCurrentMaterializeGrant(
      "materialize-token-execution",
      testUserId,
    );
    expect(resolved?.token).toBe(current);
    expect(resolved?.token).not.toBe(superseded);
    expect(resolved?.nodeId).toBe("materialize");
  });

  test("current materialize grant is absent for another user and after expiry", () => {
    seedMaterializeExecution();
    const token = tokenManager.createMaterializeToken(
      "materialize-token-execution",
      "materialize",
      testUserId,
    );
    const expiresAt = tokenManager.getTokenData(token)!.expiresAt;

    expect(
      tokenManager.getCurrentMaterializeGrant("materialize-token-execution", "someone-else"),
    ).toBeNull();

    const clock = jest.spyOn(Date, "now");
    clock.mockReturnValue(expiresAt - 1);
    expect(
      tokenManager.getCurrentMaterializeGrant("materialize-token-execution", testUserId),
    ).not.toBeNull();
    clock.mockReturnValue(expiresAt);
    expect(
      tokenManager.getCurrentMaterializeGrant("materialize-token-execution", testUserId),
    ).toBeNull();
    clock.mockRestore();
  });

  test("materialize grant creation converts a real SQLite failure to DatabaseError", () => {
    let caught: unknown;
    try {
      tokenManager.createMaterializeToken(
        "missing-materialize-execution",
        "materialize",
        testUserId,
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(DatabaseError);
    expect((caught as Error).message).toBe("Failed to create materialize grant");
    expect((caught as Error).message).not.toMatch(/SQLITE|FOREIGN KEY/i);
    expect(
      getSqliteInstance().prepare("SELECT COUNT(*) AS count FROM workflow_tokens").get(),
    ).toEqual({ count: 0 });
  });

  test("progress image token is bound, expires, and claims once only while current", () => {
    seedProgressExecution();
    const now = 1_800_000_000_000;
    jest.spyOn(Date, "now").mockReturnValue(now);
    const token = tokenManager.createProgressImageToken(
      "progress-token-execution",
      "progress-token-workflow",
      testUserId,
      "2.0.0",
      3,
      '{"theme":"dark","viewportWidth":720}',
      1000,
    );
    const data = tokenManager.getTokenData(token)!;
    expect(data).toMatchObject({
      type: "progress-image",
      workflowVersion: "2.0.0",
      executionRevision: 3,
      optionsJson: '{"theme":"dark","viewportWidth":720}',
      used: false,
    });
    expect(data.expiresAt).toBe(now + 1000);
    const expiring = tokenManager.createProgressImageToken(
      "progress-token-execution",
      "progress-token-workflow",
      testUserId,
      "2.0.0",
      3,
      "{}",
      1000,
    );
    const clock = jest.spyOn(Date, "now");
    clock.mockReturnValue(now + 999);
    expect(tokenManager.validateToken(expiring, "progress-image")).not.toBeNull();
    clock.mockReturnValue(now + 1000);
    expect(tokenManager.validateToken(expiring, "progress-image")).toBeNull();
    clock.mockReturnValue(now);
    expect(tokenManager.reserveProgressImageToken(token, "claim-a")).toBe(true);
    expect(tokenManager.reserveProgressImageToken(token, "claim-b")).toBe(false);
    expect(tokenManager.releaseProgressImageToken(token, "claim-a")).toBe(true);
    expect(tokenManager.reserveProgressImageToken(token, "claim-b")).toBe(true);
    expect(tokenManager.completeProgressImageToken(token, "claim-b")).toBe(true);
    expect(tokenManager.reserveProgressImageToken(token, "claim-c")).toBe(false);

    const staleRevision = tokenManager.createProgressImageToken(
      "progress-token-execution",
      "progress-token-workflow",
      testUserId,
      "2.0.0",
      3,
      "{}",
      1000,
    );
    getSqliteInstance()
      .prepare(
        "UPDATE workflowExecution SET revision = 4 WHERE executionId = 'progress-token-execution'",
      )
      .run();
    expect(tokenManager.claimProgressImageToken(staleRevision)).toBe(false);
    getSqliteInstance()
      .prepare(
        "UPDATE workflowExecution SET revision = 3 WHERE executionId = 'progress-token-execution'",
      )
      .run();
    getSqliteInstance()
      .prepare("UPDATE workflow SET version = '2.1.0' WHERE id = 'progress-token-workflow'")
      .run();
    expect(tokenManager.claimProgressImageToken(staleRevision)).toBe(false);
    clock.mockRestore();
  });

  test("finishing a streamed image waits for an independent SQLite writer without blocking its commit", async () => {
    seedProgressExecution();
    const token = tokenManager.createProgressImageToken(
      "progress-token-execution",
      "progress-token-workflow",
      testUserId,
      "2.0.0",
      3,
      "{}",
    );
    expect(tokenManager.reserveProgressImageToken(token, "download")).toBe(true);
    const writer = new Database(getSqliteInstance().name, { fileMustExist: true });
    const service = new ProgressImageService(new DatabaseRepository(), tokenManager);
    try {
      writer.exec("BEGIN IMMEDIATE");
      // The lock can only be released if the download completion yields to this event loop.
      const pending = service.complete(token, "download");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(tokenManager.getTokenData(token)?.used).toBe(false);
      writer.exec("COMMIT");
      expect(await pending).toBe(true);
      expect(tokenManager.getTokenData(token)?.used).toBe(true);
    } finally {
      writer.close();
    }
  });

  test("atomic image reservation refuses title ABA without claiming or consuming the stale grant", () => {
    seedProgressExecution();
    const db = getSqliteInstance();
    const identity = { title: "A", changedAt: 1, changeId: "a1" };
    db.prepare(
      "UPDATE workflowExecution SET taskIdentity = ? WHERE executionId = 'progress-token-execution'",
    ).run(JSON.stringify(identity));
    const token = tokenManager.createProgressImageToken(
      "progress-token-execution",
      "progress-token-workflow",
      testUserId,
      "2.0.0",
      3,
      JSON.stringify({ taskIdentity: identity }),
    );
    // The same title and timestamp are insufficient: a different changeId is a new identity.
    const current = { ...identity, changeId: "a2" };
    db.prepare(
      "UPDATE workflowExecution SET taskIdentity = ? WHERE executionId = 'progress-token-execution'",
    ).run(JSON.stringify({ ...identity, title: "B", changeId: "b" }));
    db.prepare(
      "UPDATE workflowExecution SET taskIdentity = ? WHERE executionId = 'progress-token-execution'",
    ).run(JSON.stringify(current));
    expect(tokenManager.reserveProgressImageToken(token, "stale")).toBe(false);
    expect(tokenManager.getTokenData(token)).toMatchObject({ used: false, claimId: null });
    const fresh = tokenManager.createProgressImageToken(
      "progress-token-execution",
      "progress-token-workflow",
      testUserId,
      "2.0.0",
      3,
      JSON.stringify({ taskIdentity: current }),
    );
    expect(tokenManager.reserveProgressImageToken(fresh, "fresh")).toBe(true);
    expect(tokenManager.completeProgressImageToken(fresh, "fresh")).toBe(true);
    expect(tokenManager.reserveProgressImageToken(fresh, "again")).toBe(false);
  });

  test("a rename between image service validation and reservation is refused by the actual SQL guard", async () => {
    seedProgressExecution();
    const db = getSqliteInstance();
    const setIdentity = (changeId: string) =>
      db
        .prepare(
          "UPDATE workflowExecution SET taskIdentity = ? WHERE executionId = 'progress-token-execution'",
        )
        .run(JSON.stringify({ title: "Same title", changedAt: 1, changeId }));
    setIdentity("before");
    const graph: WorkflowGraph = {
      metadata: { name: "Progress", version: "2.0.0", description: "" },
      progress: { nodes: [{ id: "work", label: "Work" }] },
      nodes: [
        { id: "start", type: "start", connections: { default: "work" } },
        {
          id: "work",
          type: "agent-directive",
          progressNodeId: "work",
          directive: "Do",
          completionCondition: "Done",
          connections: { success: "end" },
        },
        { id: "end", type: "end" },
      ],
    };
    const repository = {
      getWorkflowGraph: async () => graph,
      getExecution: async () => {
        const row = db
          .prepare(
            "SELECT taskIdentity FROM workflowExecution WHERE executionId = 'progress-token-execution'",
          )
          .get() as { taskIdentity: string };
        return {
          executionId: "progress-token-execution",
          workflowId: "progress-token-workflow",
          userId: testUserId,
          currentNodeId: "work",
          status: "running",
          revision: 3,
          taskIdentity: JSON.parse(row.taskIdentity),
          createdAt: 1,
          updatedAt: 1,
          globalContext: {
            executionId: "progress-token-execution",
            workflowId: "progress-token-workflow",
            userId: testUserId,
            variables: {},
            nodeStates: {},
          },
        };
      },
    } as unknown as IDataRepository;
    const fileOwner = communicationOwnerFixture();
    const service = new ProgressImageService(repository, tokenManager, undefined, fileOwner.owner);
    const minted = await service.mint("progress-token-execution", testUserId);
    const token = minted.downloadUrl.split("/").at(-1)!;
    const reserve = tokenManager.reserveProgressImageToken.bind(tokenManager);
    jest.spyOn(tokenManager, "reserveProgressImageToken").mockImplementationOnce((value, claim) => {
      setIdentity("after");
      return reserve(value, claim);
    });
    expect(await service.redeem(token)).toBeNull();
    expect(fileOwner.submitted).toHaveLength(0);
    expect(tokenManager.getTokenData(token)).toMatchObject({ used: false, claimId: null });
  });

  test("materialize authorization is reusable during its TTL and checks every binding", () => {
    seedMaterializeExecution();
    const create = () =>
      tokenManager.createMaterializeToken("materialize-token-execution", "materialize", testUserId);

    const wrongBindingToken = create();
    expect(tokenManager.validateToken(wrongBindingToken, "download")).toBeNull();
    expect(
      tokenManager.authorizeMaterializeToken(
        wrongBindingToken,
        "materialize-token-execution",
        "wrong-node",
        testUserId,
      ),
    ).toBe(false);
    expect(
      tokenManager.authorizeMaterializeToken(
        wrongBindingToken,
        "wrong-execution",
        "materialize",
        testUserId,
      ),
    ).toBe(false);
    expect(
      tokenManager.authorizeMaterializeToken(
        wrongBindingToken,
        "materialize-token-execution",
        "materialize",
        "wrong-user",
      ),
    ).toBe(false);
    expect(tokenManager.validateToken(wrongBindingToken, "materialize")).not.toBeNull();

    const uploadToken = tokenManager.createUploadToken(testUserId);
    expect(
      tokenManager.authorizeMaterializeToken(
        uploadToken,
        "materialize-token-execution",
        "materialize",
        testUserId,
      ),
    ).toBe(false);
    expect(tokenManager.getTokenData(uploadToken)?.used).toBe(false);

    const fixedNow = 1_800_000_000_000;
    const clock = jest.spyOn(Date, "now").mockReturnValue(fixedNow);
    const expiredAtClaim = create();
    const expiry = tokenManager.getTokenData(expiredAtClaim)!.expiresAt;
    clock.mockReturnValue(expiry);
    expect(
      tokenManager.authorizeMaterializeToken(
        expiredAtClaim,
        "materialize-token-execution",
        "materialize",
        testUserId,
      ),
    ).toBe(false);
    expect(tokenManager.getTokenData(expiredAtClaim)?.used).toBe(false);
    clock.mockRestore();

    const advancedExecutionToken = create();
    getSqliteInstance()
      .prepare(
        `UPDATE workflowExecution
         SET currentNodeId = 'end', waitingForInputNodeId = NULL
         WHERE executionId = ?`,
      )
      .run("materialize-token-execution");
    expect(
      tokenManager.authorizeMaterializeToken(
        advancedExecutionToken,
        "materialize-token-execution",
        "materialize",
        testUserId,
      ),
    ).toBe(false);
    expect(tokenManager.getTokenData(advancedExecutionToken)?.used).toBe(false);
    getSqliteInstance()
      .prepare(
        `UPDATE workflowExecution
         SET currentNodeId = 'materialize', waitingForInputNodeId = 'materialize'
         WHERE executionId = ?`,
      )
      .run("materialize-token-execution");

    const completedExecutionToken = create();
    getSqliteInstance()
      .prepare("UPDATE workflowExecution SET state = 'completed' WHERE executionId = ?")
      .run("materialize-token-execution");
    expect(
      tokenManager.authorizeMaterializeToken(
        completedExecutionToken,
        "materialize-token-execution",
        "materialize",
        testUserId,
      ),
    ).toBe(false);
    expect(tokenManager.getTokenData(completedExecutionToken)?.used).toBe(false);
    getSqliteInstance()
      .prepare("UPDATE workflowExecution SET state = 'running' WHERE executionId = ?")
      .run("materialize-token-execution");

    const token = create();
    const authorize = () =>
      tokenManager.authorizeMaterializeToken(
        token,
        "materialize-token-execution",
        "materialize",
        testUserId,
      );
    expect(authorize()).toBe(true);
    expect(authorize()).toBe(true);
    expect(tokenManager.getTokenData(token)?.used).toBe(false);
    expect(tokenManager.validateToken(token, "materialize")).not.toBeNull();
  });

  test("archive assignment keeps one original pairing tuple and refuses a changed SQL context", () => {
    seedMaterializeExecution();
    const db = getSqliteInstance();
    const context = { variables: { guide: "private rendered source stays outside token storage" } };
    db.prepare("UPDATE workflowExecution SET context = ? WHERE executionId = ?").run(
      JSON.stringify(context),
      "materialize-token-execution",
    );
    const revision = metadataRevision(context);
    const token = tokenManager.createMaterializeToken(
      "materialize-token-execution",
      "materialize",
      testUserId,
      revision,
    );
    const owner: Extract<CommunicationOwnerScope, { kind: "controller" }> = {
      kind: "controller",
      userId: testUserId,
      deviceId: "620b1509-24ea-48d4-a73e-063fae51e166",
      deviceGeneration: 2,
      connectionId: "620b1509-24ea-48d4-a73e-063fae51e167",
    };
    const original = { owner, requestId: "ws1-11111111-1111-4111-8111-111111111111" };
    // Persist the assignment exactly as written by versions that published on a controller.
    db.prepare("UPDATE workflow_tokens SET options_json = ? WHERE token = ?").run(
      JSON.stringify({ contextRevision: revision, archive: original }),
      token,
    );
    const freeze = () =>
      tokenManager.freezeMaterializeArchive(
        token,
        "materialize-token-execution",
        "materialize",
        testUserId,
        revision,
        Buffer.from("new"),
      );
    expect(freeze()).toEqual(original);
    expect(tokenManager.getMaterializeArchive(token)).toEqual(original);
    const stored = tokenManager.getTokenData(token)!;
    expect(JSON.parse(stored.optionsJson!)).toEqual({
      contextRevision: revision,
      archive: original,
    });
    expect(stored.optionsJson).not.toContain("private rendered source");
    db.prepare("UPDATE workflowExecution SET context = ? WHERE executionId = ?").run(
      JSON.stringify({ variables: { guide: "changed" } }),
      "materialize-token-execution",
    );
    expect(
      tokenManager.authorizeMaterializeToken(
        token,
        "materialize-token-execution",
        "materialize",
        testUserId,
        revision,
      ),
    ).toBe(false);
    expect(freeze()).toBeNull();
    expect(tokenManager.getMaterializeArchive(token)).toEqual(original);
    expect(tokenManager.getTokenData(token)?.used).toBe(false);
  });

  test("one materialize URL downloads repeatedly through HTTP until expiry or node transition", async () => {
    seedMaterializeExecution();
    const graph: WorkflowGraph = {
      id: "materialize-token-workflow",
      metadata: { name: "Materialize", version: "1.0.0", description: "Integration" },
      nodes: [
        { id: "start", type: "start", connections: { default: "materialize" } },
        {
          id: "materialize",
          type: "materialize",
          basePath: "workspace",
          files: [{ path: "guide.md", content: "" }],
          connections: { success: "end" },
        },
        { id: "end", type: "end" },
      ],
    };
    const execution: WorkflowExecution = {
      revision: 0,
      executionId: "materialize-token-execution",
      workflowId: "materialize-token-workflow",
      userId: testUserId,
      currentNodeId: "materialize",
      waitingForInputNodeId: "materialize",
      globalContext: {
        executionId: "materialize-token-execution",
        workflowId: "materialize-token-workflow",
        userId: testUserId,
        variables: {},
        nodeStates: {},
      },
      status: "running",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const repository = {
      getExecution: async () => execution,
      getWorkflowGraph: async () => graph,
    };
    getSqliteInstance()
      .prepare("UPDATE workflowExecution SET context = ? WHERE executionId = ?")
      .run(JSON.stringify(execution.globalContext), execution.executionId);
    const app = express().use(
      "/api/public/executions",
      createExecutionMaterializeRoutes(() => ({
        tokens: tokenManager,
        repository,
        materialize: (token) => resolveMaterializeDelivery(token, tokenManager, repository),
      })),
    );
    const token = tokenManager.createMaterializeToken(
      "materialize-token-execution",
      "materialize",
      testUserId,
      metadataRevision(execution.globalContext),
    );
    const url = `/api/public/executions/materialize/${token}`;

    const download = () =>
      request(app)
        .get(url)
        .buffer(true)
        .parse((response, callback) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.once("end", () => callback(null, Buffer.concat(chunks)));
          response.once("error", callback);
        })
        .expect(200)
        .expect("Content-Type", /application\/x-tar/);
    const [first, concurrent] = await Promise.all([download(), download()]);
    expect(concurrent.body).toEqual(first.body);
    expect(
      tokenManager.freezeMaterializeArchive(
        token,
        execution.executionId,
        "materialize",
        testUserId,
        metadataRevision(execution.globalContext),
        Buffer.from("late contender"),
      ),
    ).toEqual({ bytes: first.body });
    expect((await download()).body).toEqual(first.body);

    execution.globalContext.variables.changed = true;
    await request(app).get(url).expect(401);
    execution.globalContext.variables = {};

    getSqliteInstance()
      .prepare(
        `UPDATE workflowExecution
         SET currentNodeId = 'end', waitingForInputNodeId = NULL
         WHERE executionId = ?`,
      )
      .run("materialize-token-execution");
    await request(app).get(url).expect(401);

    getSqliteInstance()
      .prepare(
        `UPDATE workflowExecution
         SET currentNodeId = 'materialize', waitingForInputNodeId = 'materialize'
         WHERE executionId = ?`,
      )
      .run("materialize-token-execution");
    const expiry = tokenManager.getTokenData(token)!.expiresAt;
    const clock = jest.spyOn(Date, "now").mockReturnValue(expiry);
    await request(app).get(url).expect(401);
    clock.mockRestore();
  });

  test("markTokenAsUsed prevents reuse", () => {
    const token = tokenManager.createUploadToken(testUserId, 3600000);

    // First validation succeeds
    let tokenData = tokenManager.validateToken(token, "upload");
    expect(tokenData).toBeDefined();

    // Mark as used
    tokenManager.markTokenAsUsed(token);

    // Second validation fails
    tokenData = tokenManager.validateToken(token, "upload");
    expect(tokenData).toBeNull();
  });

  test("expired token is automatically invalid", async () => {
    const token = tokenManager.createUploadToken(testUserId, 100); // 100ms TTL

    // Initially valid
    let tokenData = tokenManager.validateToken(token, "upload");
    expect(tokenData).toBeDefined();

    // Wait for expiration
    await new Promise((resolve) => setTimeout(resolve, 150));

    // Now invalid (validateToken checks expiry)
    tokenData = tokenManager.validateToken(token, "upload");
    expect(tokenData).toBeNull();

    // getTokenData still returns data (doesn't check expiry, only validateToken does)
    const rawData = tokenManager.getTokenData(token);
    expect(rawData).toBeDefined();
    expect(rawData!.expiresAt).toBeLessThan(Date.now());
  });

  test("deleteToken removes token immediately", () => {
    const token = tokenManager.createUploadToken(testUserId, 3600000);

    // Token exists
    expect(tokenManager.getTokenData(token)).toBeDefined();

    // Delete
    tokenManager.deleteToken(token);

    // Token gone
    expect(tokenManager.getTokenData(token)).toBeUndefined();
    expect(tokenManager.validateToken(token, "upload")).toBeNull();
  });

  test("multiple tokens can coexist", () => {
    const uploadToken = tokenManager.createUploadToken(testUserId, 3600000);
    const downloadToken = tokenManager.createDownloadToken("workflow-1", testUserId, 3600000);

    expect(tokenManager.validateToken(uploadToken, "upload")).toBeDefined();
    expect(tokenManager.validateToken(downloadToken, "download")).toBeDefined();

    // Each token has correct type
    expect(tokenManager.validateToken(uploadToken, "download")).toBeNull();
    expect(tokenManager.validateToken(downloadToken, "upload")).toBeNull();
  });

  test("clear removes all tokens", () => {
    const token1 = tokenManager.createUploadToken(testUserId, 3600000);
    const token2 = tokenManager.createDownloadToken("workflow-1", testUserId, 3600000);
    const token3 = tokenManager.createDownloadToken("workflow-2", testUserId, 3600000);

    tokenManager.clear();

    // All tokens gone from database
    expect(tokenManager.getTokenData(token1)).toBeUndefined();
    expect(tokenManager.getTokenData(token2)).toBeUndefined();
    expect(tokenManager.getTokenData(token3)).toBeUndefined();
  });
});
