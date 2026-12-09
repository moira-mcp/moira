import { randomBytes, randomUUID } from "node:crypto";
import { createTestUser, getSessionCookieHeader } from "../e2e/helpers/auth-helper.js";
import { getAdminCredentials, getTestFetchUrl } from "../utils/test-config.js";

/** An isolated account on the selected test backend, without paired devices. */
export async function browserCloudUser() {
  const target = new URL(getTestFetchUrl());
  if (target.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(target.hostname))
    throw new Error("Cloud user fixture requires a loopback test backend");
  const admin = getAdminCredentials();
  const cookie = await getSessionCookieHeader(admin.email, admin.password);
  const email = `cloud-fixture-${randomUUID()}@example.test`;
  const password = `Fixture-${randomBytes(24).toString("base64url")}!9`;
  const user = await createTestUser(email, password, "Cloud workflow user");
  if (!user.success || !user.userId) throw new Error("Cloud user fixture creation failed");
  return {
    email,
    password,
    async close() {
      const response = await fetch(new URL(`/api/admin/users/${user.userId}`, target), {
        method: "DELETE",
        headers: { Cookie: cookie },
      });
      if (!response.ok) throw new Error(`Cloud user cleanup failed: ${response.status}`);
    },
  };
}
