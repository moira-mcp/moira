import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { Application } from "express";
import request from "supertest";
import {
  closeDatabase,
  getDatabase,
  getSqliteInstance,
  resetFeatureResolver,
  user,
} from "@mcp-moira/shared";

const originalDbPath = process.env.DB_PATH;
const originalMode = process.env.DEPLOYMENT_MODE;
let app: Application;
const password = "LogoutFixture123!";
const logout = "/api/admin/sessions/all";

beforeAll(async () => {
  // No network target or shared integration file may ever receive this deletion.
  process.env.DB_PATH = ":memory:";
  // Create fixture sessions without enabling registration email delivery.
  // The actual requests below use the SaaS route capability.
  process.env.DEPLOYMENT_MODE = "self-host";
  resetFeatureResolver();
  const db = getDatabase();
  expect(getSqliteInstance().memory).toBe(true);
  migrate(db, { migrationsFolder: "packages/web-backend/drizzle" });

  await import("../../packages/web-backend/src/auth.js");
  process.env.DEPLOYMENT_MODE = "saas";
  resetFeatureResolver();
  const { MoiraApiServer } = await import("../../packages/web-backend/src/server.js");
  app = (new MoiraApiServer() as unknown as { app: Application }).app;
});

afterAll(() => {
  closeDatabase();
  if (originalDbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = originalDbPath;
  if (originalMode === undefined) delete process.env.DEPLOYMENT_MODE;
  else process.env.DEPLOYMENT_MODE = originalMode;
  resetFeatureResolver();
});

async function authenticate(action: "sign-up" | "sign-in", email: string) {
  const { auth } = await import("../../packages/web-backend/src/auth.js");
  const response = await auth.handler(
    new Request(`http://localhost/api/auth/${action}/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        password,
        ...(action === "sign-up" && {
          name: "Logout Test",
          acceptedTermsAt: new Date().toISOString(),
          acceptedNotRussianResidentAt: new Date().toISOString(),
        }),
      }),
    }),
  );
  expect(response.status).toBe(200);
  const {
    user: { id },
  } = (await response.json()) as { user: { id: string } };
  return { id, email, cookie: response.headers.get("set-cookie")!.split(";")[0] };
}

async function account(isAdmin: boolean) {
  const created = await authenticate("sign-up", `logout-${randomUUID()}@example.test`);
  await getDatabase()
    .update(user)
    .set({ isAdmin, approvedAt: new Date().toISOString(), emailVerified: true })
    .where(eq(user.id, created.id));
  return created;
}

test("anonymous users cannot end sessions", async () => {
  const member = await account(false);
  await request(app).delete(logout).expect(401);
  await request(app).get("/api/user/me").set("Cookie", member.cookie).expect(200);
});

test("an ordinary member cannot log out another user", async () => {
  const member = await account(false);
  const peer = await account(false);
  await request(app).delete(logout).set("Cookie", member.cookie).expect(403);
  await request(app).get("/api/user/me").set("Cookie", peer.cookie).expect(200);
});

test("logout revokes other sessions but keeps the calling administrator signed in", async () => {
  const admin = await account(true);
  const member = await account(false);
  const secondSession = await authenticate("sign-in", admin.email);
  expect(secondSession.id).toBe(admin.id);
  const revoked = [member, await account(true), secondSession];
  for (const other of revoked)
    await request(app).get("/api/user/me").set("Cookie", other.cookie).expect(200);
  const result = await request(app).delete(logout).set("Cookie", admin.cookie).expect(200);
  expect(result.body.success).toBe(true);
  expect(result.body.data.message).toContain("Logged out");
  expect(result.body.data.deletedSessions).toBeGreaterThanOrEqual(revoked.length);
  await request(app).get("/api/admin/audit-log").set("Cookie", admin.cookie).expect(200);
  for (const other of revoked)
    await request(app).get("/api/user/me").set("Cookie", other.cookie).expect(401);
});

test("the audit log records this administrator's logout operation", async () => {
  const admin = await account(true);
  await account(false);
  await request(app).delete(logout).set("Cookie", admin.cookie).expect(200);
  const log = await request(app)
    .get("/api/admin/audit-log")
    .query({ action: "admin:logout_all_users", userId: admin.id })
    .set("Cookie", admin.cookie)
    .expect(200);
  expect(log.body.data.entries).toEqual([
    expect.objectContaining({
      userId: admin.id,
      action: "admin:logout_all_users",
      resourceId: "all",
    }),
  ]);
});
