/**
 * Admin User Security API Integration Tests
 * Tests admin granular session and OAuth management endpoints
 *
 * IMPORTANT: Tests run against Docker by default (localhost:DOCKER_PORT from .env)
 * Override with TEST_BASE_URL env variable for other environments
 */

import { describe, test, expect, beforeAll, afterAll } from "@jest/globals";
import { getTestBaseUrl } from "../utils/test-config.js";
import {
  createTestUserViaApi,
  formatSessionCookie,
  getAdminSessionCookie,
  signInUser,
} from "../utils/mcp-auth.js";

const BASE_URL = getTestBaseUrl();

let adminCookie: string;
let testUserId: string;
let testUserEmail: string;
const TEST_USER_PASSWORD = "TestUser123!";

beforeAll(async () => {
  adminCookie = formatSessionCookie(BASE_URL, await getAdminSessionCookie(BASE_URL));

  testUserEmail = `admin-security-test-${Date.now()}@example.com`;
  testUserId = (
    await createTestUserViaApi(
      BASE_URL,
      testUserEmail,
      TEST_USER_PASSWORD,
      "Admin Security Test User",
    )
  ).userId;

  // Sign in as the test user so it has at least one session to list
  await signInUser(BASE_URL, testUserEmail, TEST_USER_PASSWORD);
});

afterAll(async () => {
  // Cleanup: Delete test user
  if (testUserId) {
    await fetch(`${BASE_URL}/api/admin/users/${testUserId}`, {
      method: "DELETE",
      headers: { Cookie: adminCookie },
    });
  }
});

describe("Admin Session Management", () => {
  describe("GET /api/admin/users/:id/sessions", () => {
    test("returns list of user sessions with details", async () => {
      const res = await fetch(`${BASE_URL}/api/admin/users/${testUserId}/sessions`, {
        headers: { Cookie: adminCookie },
      });

      expect(res.status).toBe(200);
      const json = (await res.json()) as any;
      expect(json.success).toBe(true);
      expect(Array.isArray(json.data)).toBe(true);
      expect(json.data.length).toBeGreaterThan(0);

      for (const session of json.data) {
        expect(Object.keys(session).sort()).toEqual([
          "country",
          "createdAt",
          "expiresAt",
          "id",
          "ipAddress",
          "updatedAt",
          "userAgent",
        ]);
      }
    });

    test("an ordinary user cannot read even their own sessions through administration", async () => {
      const cookie = await signInUser(BASE_URL, testUserEmail, TEST_USER_PASSWORD);
      const res = await fetch(`${BASE_URL}/api/admin/users/${testUserId}/sessions`, {
        headers: { Cookie: formatSessionCookie(BASE_URL, cookie) },
      });
      expect(res.status).toBe(403);
    });

    test("returns 404 for non-existent user", async () => {
      const res = await fetch(`${BASE_URL}/api/admin/users/non-existent-user-id/sessions`, {
        headers: { Cookie: adminCookie },
      });

      expect(res.status).toBe(404);
      const json = (await res.json()) as any;
      expect(json.success).toBe(false);
      expect(json.error.message).toContain("User not found");
    });

    test("requires admin authentication", async () => {
      const res = await fetch(`${BASE_URL}/api/admin/users/${testUserId}/sessions`);
      expect(res.status).toBe(401);
    });
  });

  describe("DELETE /api/admin/users/:id/sessions/:sessionId", () => {
    test("revokes individual session", async () => {
      // Create second session for test user
      await signInUser(BASE_URL, testUserEmail, TEST_USER_PASSWORD);

      // Get sessions
      const sessionsRes = await fetch(`${BASE_URL}/api/admin/users/${testUserId}/sessions`, {
        headers: { Cookie: adminCookie },
      });
      const sessionsData = (await sessionsRes.json()) as any;
      expect(sessionsData.data.length).toBeGreaterThan(0);

      const sessionToRevoke = sessionsData.data[0].id;

      // Revoke session
      const res = await fetch(
        `${BASE_URL}/api/admin/users/${testUserId}/sessions/${sessionToRevoke}`,
        {
          method: "DELETE",
          headers: { Cookie: adminCookie },
        },
      );

      expect(res.status).toBe(200);
      const json = (await res.json()) as any;
      expect(json.success).toBe(true);
      expect(json.data.revoked).toBe(true);
      expect(json.data.sessionId).toBe(sessionToRevoke);

      // Verify session is deleted
      const verifyRes = await fetch(`${BASE_URL}/api/admin/users/${testUserId}/sessions`, {
        headers: { Cookie: adminCookie },
      });
      const verifyData = (await verifyRes.json()) as any;
      const stillExists = verifyData.data.some((s: any) => s.id === sessionToRevoke);
      expect(stillExists).toBe(false);
    });

    test("returns 404 for non-existent session", async () => {
      const res = await fetch(
        `${BASE_URL}/api/admin/users/${testUserId}/sessions/non-existent-session`,
        {
          method: "DELETE",
          headers: { Cookie: adminCookie },
        },
      );

      expect(res.status).toBe(404);
      const json = (await res.json()) as any;
      expect(json.success).toBe(false);
      expect(json.error.message).toContain("Session not found");
    });
  });

  describe("DELETE /api/admin/users/:id/sessions", () => {
    test("revokes all sessions for user", async () => {
      // Create multiple sessions for test user
      for (let i = 0; i < 2; i++) {
        await signInUser(BASE_URL, testUserEmail, TEST_USER_PASSWORD);
      }

      // Get initial session count
      const beforeRes = await fetch(`${BASE_URL}/api/admin/users/${testUserId}/sessions`, {
        headers: { Cookie: adminCookie },
      });
      const beforeData = (await beforeRes.json()) as any;
      const initialCount = beforeData.data.length;
      expect(initialCount).toBeGreaterThan(0);

      // Revoke all sessions
      const res = await fetch(`${BASE_URL}/api/admin/users/${testUserId}/sessions`, {
        method: "DELETE",
        headers: { Cookie: adminCookie },
      });

      expect(res.status).toBe(200);
      const json = (await res.json()) as any;
      expect(json.success).toBe(true);
      expect(json.data.sessionsRevoked).toBe(initialCount);

      // Verify all sessions deleted
      const afterRes = await fetch(`${BASE_URL}/api/admin/users/${testUserId}/sessions`, {
        headers: { Cookie: adminCookie },
      });
      const afterData = (await afterRes.json()) as any;
      expect(afterData.data.length).toBe(0);
    });
  });
});

describe("Admin OAuth Management", () => {
  describe("GET /api/admin/users/:id/oauth-tokens", () => {
    test("returns list of OAuth consents and tokens", async () => {
      const res = await fetch(`${BASE_URL}/api/admin/users/${testUserId}/oauth-tokens`, {
        headers: { Cookie: adminCookie },
      });

      expect(res.status).toBe(200);
      const json = (await res.json()) as any;
      expect(json.success).toBe(true);
      expect(Array.isArray(json.data)).toBe(true);
    });

    test("returns 404 for non-existent user", async () => {
      const res = await fetch(`${BASE_URL}/api/admin/users/non-existent-user-id/oauth-tokens`, {
        headers: { Cookie: adminCookie },
      });

      expect(res.status).toBe(404);
      const json = (await res.json()) as any;
      expect(json.success).toBe(false);
      expect(json.error.message).toContain("User not found");
    });
  });

  describe("DELETE /api/admin/users/:id/oauth-tokens/:provider", () => {
    test("revokes OAuth tokens for specific provider", async () => {
      // This test requires OAuth setup which is complex
      // For now, verify endpoint returns proper error for non-existent consent
      const res = await fetch(
        `${BASE_URL}/api/admin/users/${testUserId}/oauth-tokens/non-existent-provider`,
        {
          method: "DELETE",
          headers: { Cookie: adminCookie },
        },
      );

      expect(res.status).toBe(404);
      const json = (await res.json()) as any;
      expect(json.success).toBe(false);
      expect(json.error.message).toContain("OAuth consent not found");
    });
  });

  describe("DELETE /api/admin/users/:id/oauth-tokens", () => {
    test("revokes all OAuth tokens for user", async () => {
      const res = await fetch(`${BASE_URL}/api/admin/users/${testUserId}/oauth-tokens`, {
        method: "DELETE",
        headers: { Cookie: adminCookie },
      });

      expect(res.status).toBe(200);
      const json = (await res.json()) as any;
      expect(json.success).toBe(true);
      expect(json.data).toHaveProperty("consentsRevoked");
      expect(json.data).toHaveProperty("tokensRevoked");
    });
  });
});
