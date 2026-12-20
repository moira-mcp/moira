/**
 * User Lock Management API Tests
 * Tests user-scoped endpoints for viewing locks and validating PIN on own executions
 * Verifies permission checks: non-owner gets 401 (unauthorized)
 *
 * IMPORTANT: Tests run against Docker by default (localhost:DOCKER_PORT from .env)
 */

import { afterAll, describe, test, expect, beforeAll } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { getTestBaseUrl } from "../utils/test-config.js";
import {
  callMCPTool,
  createAuthenticatedMCPClient,
  createTestUserViaApi,
  deleteOwnedTestWorkflow,
  formatSessionCookie,
  getAdminSessionCookie,
  signInUser,
  startWorkflowExecutionState,
} from "../utils/mcp-auth.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

const BASE_URL = getTestBaseUrl();

let adminCookie: string;
/** Session of an ordinary user who owns none of the executions used here. */
let userBCookie: string;
let userBId: string;
/** Admin-owned execution paused at an agent step; used for owner/non-owner checks. */
let humanExecutionId = "";
let ordinaryExecutionId = "";
let humanWorkflowId = "";
let humanLock: { locked: boolean; lockId: string; pin: string };
let humanMcpClient: Client;
let cleanupHumanMcp: (() => Promise<void>) | undefined;
let multiUserAdminEnabled = false;

describe("User Lock Management API - Permission Checks", () => {
  beforeAll(async () => {
    adminCookie = formatSessionCookie(BASE_URL, await getAdminSessionCookie(BASE_URL));

    const featuresRes = await fetch(`${BASE_URL}/api/features`);
    expect(featuresRes.ok).toBe(true);
    const features = (await featuresRes.json()) as {
      data?: { features?: { multiUserAdmin?: boolean } };
    };
    multiUserAdminEnabled = features.data?.features?.multiUserAdmin === true;

    const userBEmail = `lock-perm-test-b-${randomUUID()}@example.com`;
    const userBPassword = "TestUser123!";
    const userB = await createTestUserViaApi(
      BASE_URL,
      userBEmail,
      userBPassword,
      "Lock Perm Test b",
    );
    userBId = userB.userId;
    userBCookie = formatSessionCookie(
      BASE_URL,
      await signInUser(BASE_URL, userBEmail, userBPassword),
    );

    const authenticated = await createAuthenticatedMCPClient();
    humanMcpClient = authenticated.client;
    cleanupHumanMcp = authenticated.cleanup;
    const workflow = await callMCPTool(humanMcpClient, "workflow", {
      action: "create",
      workflow: {
        metadata: {
          name: `Human Lock Compatibility ${Date.now()}`,
          version: "1.0.0",
          description: "Verifies owner-only one-time PIN creation response",
        },
        nodes: [
          { id: "start", type: "start", connections: { default: "wait" } },
          {
            id: "wait",
            type: "agent-directive",
            directive: "Wait for the human lock.",
            completionCondition: "The lock is resolved.",
            connections: { success: "end" },
          },
          { id: "end", type: "end" },
        ],
      },
    });
    humanWorkflowId = workflow.workflowId;
    humanExecutionId = (await startWorkflowExecutionState(humanMcpClient, humanWorkflowId))
      .processId;
    const ownerResponse = await fetch(`${BASE_URL}/api/executions/${humanExecutionId}/lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ reason: "Human-mediated approval" }),
    });
    expect(ownerResponse.status).toBe(200);
    humanLock = ((await ownerResponse.json()) as { data: typeof humanLock }).data;
    expect(humanLock.lockId).toEqual(expect.any(String));
    // With newest-first ordering the unfiltered first page would contain this unlocked run.
    const ordinary = await startWorkflowExecutionState(humanMcpClient, humanWorkflowId);
    ordinaryExecutionId = ordinary.processId;
  });

  afterAll(async () => {
    if (humanLock?.lockId) {
      const unlockResponse = await fetch(
        `${BASE_URL}/api/executions/${humanExecutionId}/locks/${humanLock.lockId}/unlock`,
        { method: "POST", headers: { Cookie: adminCookie } },
      );
      if (!unlockResponse.ok) {
        throw new Error(`Failed to clean human compatibility lock: ${unlockResponse.status}`);
      }
    }
  });

  afterAll(async () => {
    for (const id of [humanExecutionId, ordinaryExecutionId].filter(Boolean)) {
      const url = `${BASE_URL}/api/executions/${id}`;
      const detail = await fetch(url, { headers: { Cookie: adminCookie } });
      expect(detail.status).toBe(200);
      const { data } = (await detail.json()) as { data: { execution: { revision: number } } };
      const stopped = await fetch(`${url}/stop`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({
          expectedRevision: data.execution.revision,
          reason: "Lock test cleanup",
        }),
      });
      expect(stopped.status).toBe(200);
    }
  });

  afterAll(async () => {
    if (humanWorkflowId) await deleteOwnedTestWorkflow(humanMcpClient, humanWorkflowId);
  });
  afterAll(async () => cleanupHumanMcp?.());
  afterAll(async () => {
    if (!userBId) return;
    const deleted = await fetch(`${BASE_URL}/api/admin/users/${userBId}`, {
      method: "DELETE",
      headers: { Cookie: adminCookie },
    });
    expect(deleted.ok).toBe(true);
  });

  describe("GET /api/executions/:id/locks", () => {
    test("returns 404 for a non-existent execution", async () => {
      const res = await fetch(
        `${BASE_URL}/api/executions/00000000-0000-0000-0000-000000000000/locks`,
        { headers: { Cookie: userBCookie } },
      );
      expect(res.status).toBe(404);
    });

    test("returns 401 for non-owner user accessing another user's execution", async () => {
      // userB tries to access an execution they don't own
      const res = await fetch(`${BASE_URL}/api/executions/${humanExecutionId}/locks`, {
        headers: { Cookie: userBCookie },
      });

      // Should be 401 (unauthorized) — non-owner cannot view locks
      expect(res.status).toBe(401);

      const data = (await res.json()) as any;
      expect(data.success).toBe(false);
    });

    test("the owner sees the active lock on their execution", async () => {
      const res = await fetch(`${BASE_URL}/api/executions/${humanExecutionId}/locks`, {
        headers: { Cookie: adminCookie },
      });

      expect(res.ok).toBe(true);
      expect(await res.json()).toMatchObject({
        success: true,
        data: { locks: [{ id: humanLock.lockId, status: "active" }] },
      });
    });

    test("requires authentication (no cookie)", async () => {
      const res = await fetch(`${BASE_URL}/api/executions/any-id/locks`);
      expect(res.status).toBe(401);
    });
  });

  describe("GET /api/executions?status=locked (locked filter)", () => {
    test.each(["/api/executions", "/api/admin/executions"])(
      "%s returns only the owner's locked run on the first page and agrees with its detail",
      async (path) => {
        const admin = path === "/api/admin/executions";
        const headers = { Cookie: adminCookie };
        const url = `${BASE_URL}${path}?search=${encodeURIComponent(humanWorkflowId)}`;
        const lockedUrl = `${url}&status=locked&limit=1`;
        const lockedRes = await fetch(lockedUrl, { headers });
        if (admin && !multiUserAdminEnabled) {
          expect(lockedRes.status).toBe(403);
          expect(await lockedRes.json()).toMatchObject({
            error: {
              code: "ACCESS_DENIED",
              details: { capability: "multiUserAdmin" },
            },
          });
          return;
        }

        const locked = { executionId: humanExecutionId, status: "locked", displayStatus: "locked" };
        const summary = { ...locked, hasActiveLock: true };
        expect(lockedRes.status).toBe(200);
        expect(await lockedRes.json()).toMatchObject({
          success: true,
          data: { total: 1, executions: [summary] },
        });
        const next = await fetch(`${lockedUrl}&offset=1`, { headers });
        expect(next.status).toBe(200);
        expect(await next.json()).toMatchObject({ data: { total: 1, executions: [] } });

        const running = await fetch(`${url}&status=running`, { headers });
        expect(running.status).toBe(200);
        expect(await running.json()).toMatchObject({
          data: {
            total: 2,
            executions: [
              { executionId: ordinaryExecutionId, status: "running", hasActiveLock: false },
              summary,
            ],
          },
        });

        const detail = await fetch(`${BASE_URL}${path}/${humanExecutionId}`, { headers });
        expect(detail.status).toBe(200);
        const execution = { ...locked, activeLock: { id: humanLock.lockId, status: "active" } };
        expect(await detail.json()).toMatchObject({ data: admin ? execution : { execution } });
      },
    );
  });

  describe("POST /api/executions/:id/locks/:lockId/validate-pin", () => {
    test("returns 404 for a non-existent execution", async () => {
      const res = await fetch(
        `${BASE_URL}/api/executions/00000000-0000-0000-0000-000000000000/locks/fake-lock/validate-pin`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: userBCookie },
          body: JSON.stringify({ pin: "123456" }),
        },
      );
      expect(res.status).toBe(404);
    });

    test("returns 401 for non-owner user submitting PIN on another user's execution", async () => {
      // userB tries to validate PIN on execution they don't own
      const res = await fetch(
        `${BASE_URL}/api/executions/${humanExecutionId}/locks/any-lock-id/validate-pin`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: userBCookie },
          body: JSON.stringify({ pin: "123456" }),
        },
      );

      // Should be 401 — non-owner blocked before lock lookup
      expect(res.status).toBe(401);

      const data = (await res.json()) as any;
      expect(data.success).toBe(false);
    });

    test("requires PIN in request body", async () => {
      const res = await fetch(
        `${BASE_URL}/api/executions/${humanExecutionId}/locks/any-lock/validate-pin`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: adminCookie },
          body: JSON.stringify({}),
        },
      );

      // Should return 400 (validation error — PIN required)
      expect(res.status).toBe(400);
    });

    test("requires authentication (no cookie)", async () => {
      const res = await fetch(`${BASE_URL}/api/executions/any-id/locks/any-lock/validate-pin`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin: "123456" }),
      });
      expect(res.status).toBe(401);
    });
  });

  describe("POST /api/executions/:id/lock", () => {
    test("returns the one-time PIN only to the authenticated human owner", async () => {
      expect(humanLock.locked).toBe(true);
      expect(humanLock.pin).toMatch(/^\d{6}$/);

      const foreignResponse = await fetch(`${BASE_URL}/api/executions/${humanExecutionId}/lock`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: userBCookie },
        body: JSON.stringify({ reason: "Unauthorized attempt" }),
      });
      expect(foreignResponse.status).toBe(401);
      expect(await foreignResponse.text()).not.toContain(humanLock.pin);
    });
  });
});
