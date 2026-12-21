/**
 * MCP server build diagnostics and OAuth tools-revision integration.
 *
 * Null and stale revision decisions are deterministic unit-tested contract
 * cases. This suite keeps the real OAuth exchange, initialization-gated
 * persistence, and MCP request path executable.
 */

import { beforeAll, describe, expect, test } from "@jest/globals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MCP_TOOLS_REVISION } from "@mcp-moira/mcp-server/tool-contract";
import type { BuildInfo } from "@mcp-moira/shared";
import { getAdminCredentials, getTestBaseUrl } from "../../utils/test-config.js";
import { oauthTokenDigest } from "../../../packages/shared/src/auth/oauth-token.js";
import {
  signInUser,
  registerOAuthClient,
  getAuthorizationCode,
  exchangeCodeForToken,
} from "../../utils/mcp-auth.js";
import { execSqliteInDocker } from "../../utils/docker-command.js";

const BASE_URL = getTestBaseUrl();

async function mcpRequest(accessToken: string, body: unknown): Promise<Response> {
  return fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  });
}

function createSdkClient(accessTokenHeaders: Headers): {
  client: Client;
  transport: StreamableHTTPClientTransport;
} {
  const client = new Client({ name: "oauth-revision-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), {
    requestInit: { headers: accessTokenHeaders },
  });
  return { client, transport };
}

interface OAuthCredential {
  accessToken: string;
  refreshToken: string;
  clientId: string;
  clientSecret: string;
}

async function createOAuthToken(email: string, password: string): Promise<OAuthCredential> {
  const client = await registerOAuthClient(BASE_URL);
  const cookie = await signInUser(BASE_URL, email, password);
  const authorization = await getAuthorizationCode(BASE_URL, client.client_id, cookie);
  const token = await exchangeCodeForToken(BASE_URL, authorization, client);
  expect(token.refresh_token).toEqual(expect.any(String));
  return {
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    clientId: client.client_id,
    clientSecret: client.client_secret,
  };
}

async function refreshOAuthToken(credential: OAuthCredential): Promise<OAuthCredential> {
  const response = await fetch(`${BASE_URL}/api/auth/mcp/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: credential.refreshToken,
      client_id: credential.clientId,
      client_secret: credential.clientSecret,
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
  };
  expect(body).toEqual(
    expect.objectContaining({
      access_token: expect.any(String),
      refresh_token: expect.any(String),
    }),
  );
  return {
    accessToken: body.access_token!,
    refreshToken: body.refresh_token!,
    clientId: credential.clientId,
    clientSecret: credential.clientSecret,
  };
}

describe("MCP server build and OAuth tools revision", () => {
  let adminCredentials: { email: string; password: string };

  beforeAll(() => {
    adminCredentials = getAdminCredentials();
  });

  test("reports one build across public HTTP, upgrade guidance and SDK initialization", async () => {
    const [response, discovery, webHealth, mcpHealth] = await Promise.all([
      fetch(`${BASE_URL}/api/version`),
      fetch(`${BASE_URL}/api/`),
      fetch(`${BASE_URL}/api/health`),
      fetch(`${BASE_URL}/health`),
    ]);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const { success, data: build } = (await response.json()) as {
      success: boolean;
      data: BuildInfo;
    };
    expect(success).toBe(true);
    expect(Object.keys(build).sort()).toEqual([
      "buildTime",
      "commit",
      "dirty",
      "packageVersion",
      "release",
      "version",
    ]);
    expect(build.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(await discovery.json()).toMatchObject({
      version: build.version,
      endpoints: { version: "GET /api/version" },
    });
    expect(await webHealth.json()).toMatchObject({ data: { version: build.version } });
    expect(await mcpHealth.json()).toMatchObject({ mode: "stateless", version: build.version });

    const { accessToken } = await createOAuthToken(
      adminCredentials.email,
      adminCredentials.password,
    );
    const upgrade = await mcpRequest(accessToken, { jsonrpc: "2.0", method: "tools/list", id: 1 });
    expect(upgrade.status).toBe(426);
    expect(await upgrade.json()).toMatchObject({
      serverVersion: build.version,
      toolsRevision: MCP_TOOLS_REVISION,
    });

    const { client, transport } = createSdkClient(
      new Headers({ Authorization: `Bearer ${accessToken}` }),
    );
    try {
      await client.connect(transport);
      const server = client.getServerVersion();
      expect(server).toMatchObject({ name: "mcp-moira", version: build.version });
      expect(server?.description).toContain(`release ${build.release ?? "unknown"}`);
      expect(server?.description).toContain(`commit ${build.commit ?? "unknown"}`);
      expect(server?.description).toContain(`built ${build.buildTime ?? "unknown"}`);
      expect(server?.description?.includes("(modified)")).toBe(build.dirty === true);
    } finally {
      await client.close();
    }
  });

  test("records exactly one attributed audit event for each accepted grant and update", async () => {
    const client = await registerOAuthClient(BASE_URL);
    const cookie = await signInUser(BASE_URL, adminCredentials.email, adminCredentials.password);
    for (let i = 0; i < 2; i++)
      await getAuthorizationCode(BASE_URL, client.client_id, cookie, "consent");
    const rows = execSqliteInDocker(
      `SELECT action || '|' || source || '|' || (ip IS NOT NULL) || '|' || (userAgent IS NOT NULL) FROM auditLog WHERE resource='oauth_consent' AND json_extract(metadata,'$.clientId')='${client.client_id}' ORDER BY rowid`,
    )
      .trim()
      .split("\n");
    expect(rows).toEqual(["oauth:consent_grant|web|1|1", "oauth:consent_update|web|1|1"]);
  });

  test("keeps an initialized SDK client usable across OAuth refresh and stale across reconnect", async () => {
    const firstCredential = await createOAuthToken(
      adminCredentials.email,
      adminCredentials.password,
    );
    const siblingCredential = await createOAuthToken(
      adminCredentials.email,
      adminCredentials.password,
    );
    const first = firstCredential.accessToken;
    const sibling = siblingCredential.accessToken;
    const storedBefore = execSqliteInDocker(
      `SELECT COALESCE(toolsVersion, 'null') FROM oauthAccessToken WHERE token IN ('${oauthTokenDigest(first)}', '${oauthTokenDigest(sibling)}') ORDER BY token`,
    );
    expect(storedBefore.split("\n")).toEqual(["null", "null"]);

    expect((await mcpRequest(first, { jsonrpc: "2.0", method: "tools/list", id: 1 })).status).toBe(
      426,
    );
    expect(
      execSqliteInDocker(
        `SELECT COALESCE(toolsVersion, 'null') FROM oauthAccessToken WHERE token = '${oauthTokenDigest(first)}'`,
      ),
    ).toBe("null");

    const uninitializedRefresh = await refreshOAuthToken(siblingCredential);
    expect(
      execSqliteInDocker(
        `SELECT COALESCE(toolsVersion, 'null') FROM oauthAccessToken WHERE token = '${oauthTokenDigest(uninitializedRefresh.accessToken)}'`,
      ),
    ).toBe("null");
    expect(
      (
        await mcpRequest(uninitializedRefresh.accessToken, {
          jsonrpc: "2.0",
          method: "tools/list",
          id: 2,
        })
      ).status,
    ).toBe(426);

    const authorizationHeaders = new Headers({ Authorization: `Bearer ${first}` });
    const initialized = createSdkClient(authorizationHeaders);
    await initialized.client.connect(initialized.transport);
    expect(
      execSqliteInDocker(
        `SELECT toolsVersion FROM oauthAccessToken WHERE token = '${oauthTokenDigest(first)}'`,
      ),
    ).toBe(MCP_TOOLS_REVISION);
    expect(
      execSqliteInDocker(
        `SELECT COALESCE(toolsVersion, 'null') FROM oauthAccessToken WHERE token = '${oauthTokenDigest(sibling)}'`,
      ),
    ).toBe("null");
    expect((await mcpRequest(first, { jsonrpc: "2.0", method: "tools/list", id: 3 })).status).toBe(
      200,
    );

    const refreshed = await refreshOAuthToken(firstCredential);
    expect(refreshed.accessToken).not.toBe(first);
    expect(
      execSqliteInDocker(
        `SELECT toolsVersion FROM oauthAccessToken WHERE token = '${oauthTokenDigest(refreshed.accessToken)}'`,
      ),
    ).toBe(MCP_TOOLS_REVISION);
    authorizationHeaders.set("Authorization", `Bearer ${refreshed.accessToken}`);
    const listed = await initialized.client.listTools();
    expect(listed.tools.some(({ name }) => name === "help")).toBe(true);
    const helpResult = await initialized.client.callTool({ name: "help", arguments: {} });
    expect(helpResult.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text" })]),
    );
    await initialized.client.close();

    execSqliteInDocker(
      `UPDATE oauthAccessToken SET toolsVersion = 'stale-revision' WHERE token = '${oauthTokenDigest(uninitializedRefresh.accessToken)}'`,
    );
    const staleRefreshed = await refreshOAuthToken(uninitializedRefresh);
    expect(
      execSqliteInDocker(
        `SELECT toolsVersion FROM oauthAccessToken WHERE token = '${oauthTokenDigest(staleRefreshed.accessToken)}'`,
      ),
    ).toBe("stale-revision");
    expect(
      (
        await mcpRequest(staleRefreshed.accessToken, {
          jsonrpc: "2.0",
          method: "tools/list",
          id: 8,
        })
      ).status,
    ).toBe(426);
    const reconnect = createSdkClient(
      new Headers({ Authorization: `Bearer ${staleRefreshed.accessToken}` }),
    );
    await reconnect.client.connect(reconnect.transport);
    expect(
      execSqliteInDocker(
        `SELECT toolsVersion FROM oauthAccessToken WHERE token = '${oauthTokenDigest(staleRefreshed.accessToken)}'`,
      ),
    ).toBe(MCP_TOOLS_REVISION);
    await reconnect.client.close();
  });
});
