import { afterAll, beforeAll, describe, expect, test } from "@jest/globals";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  callMCPTool,
  createAuthenticatedMCPClient,
  createTestUserViaApi,
} from "../utils/mcp-auth.js";
import { getTestFetchUrl } from "../utils/test-config.js";
import { execSqliteInDocker } from "../utils/docker-command.js";

const baseUrl = getTestFetchUrl();
const password = "TestPass123!";
const suffix = Date.now();
const users = [
  { email: `communication-a-${suffix}@example.com`, name: "Communication A" },
  { email: `communication-b-${suffix}@example.com`, name: "Communication B" },
];
interface ClientState {
  client: Client;
  accessToken: string;
  cleanup: () => Promise<void>;
}

describe("MCP communication tool", () => {
  const clients: ClientState[] = [];
  beforeAll(async () => {
    for (const user of users) {
      await createTestUserViaApi(baseUrl, user.email, password, user.name);
      clients.push(await createAuthenticatedMCPClient({ email: user.email, password }));
    }
  }, 60_000);
  afterAll(async () => {
    await Promise.allSettled(clients.map((client) => client.cleanup()));
  });

  test("ordinary configured-channel text remains callable without a file owner", async () => {
    expect(
      await callMCPTool(clients[0]!.client, "communication", {
        action: "send",
        message: "Test-only notification",
      }),
    ).toMatchObject({ status: "no_configured_channels", deliveredChannels: 0 });
  });

  test("rejects undeclared destination authority before MCP normalization", async () => {
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${clients[0]!.accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 67,
        method: "tools/call",
        params: {
          name: "communication",
          arguments: { action: "send", message: "private", recipient: "someone-else" },
        },
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32602 } });
  });

  test("without Local a refused cloud source leaves an account-scoped, collectible receipt", async () => {
    const result = await callMCPTool(clients[0]!.client, "communication", {
      action: "deliver",
      kind: "document",
      message: "Report",
      file: {
        file_id: "file_CommunicationFixture",
        download_url: "http://example.invalid/private-source",
        file_name: "report.bin",
        mime_type: "application/octet-stream",
        size_bytes: 3,
      },
    });
    expect(result).toMatchObject({
      state: "completed",
      outcome: { ok: false, error: { code: "SOURCE_REFUSED" } },
      operation: expect.any(String),
    });
    expect(JSON.stringify(result)).not.toContain("private-source");
    const reference = result.operation;
    const find = { action: "find", query: "report.bin" };
    expect(await callMCPTool(clients[0]!.client, "communication", find)).toMatchObject({
      operations: [{ operation: reference }],
    });
    expect(await callMCPTool(clients[1]!.client, "communication", find)).toMatchObject({
      operations: [],
    });
    const collect = { action: "collect", reference };
    expect(await callMCPTool(clients[0]!.client, "communication", collect)).toEqual(result);
    expect(await callMCPTool(clients[1]!.client, "communication", collect)).toMatchObject({
      state: "absent",
    });
  });

  test("raw request IDs cannot collect a delivery or create an upload grant", async () => {
    await expect(
      clients[1]!.client.callTool({
        name: "communication",
        arguments: { action: "collect", reference: "ws1-3669eb26-6af3-4e9e-a722-dcc43efa1792" },
      }),
    ).rejects.toMatchObject({
      code: 400,
      message: expect.stringContaining(
        '"error":{"code":-32602,"message":"Invalid tool action parameters"}',
      ),
    });
    expect(
      execSqliteInDocker(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('codespaceTransfer','communication_attachment_grant')",
      ),
    ).toBe("0");
  });

  test("the old binary grant action and upload endpoint cannot revive cloud attachment storage", async () => {
    await expect(
      clients[0]!.client.callTool({
        name: "communication",
        arguments: { action: "attachment-token", message: "Report" },
      }),
    ).rejects.toMatchObject({ code: 400 });
    const response = await fetch(`${baseUrl}/api/communication/attachments`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${clients[0]!.accessToken}`,
        "Content-Type": "application/octet-stream",
      },
      body: Uint8Array.of(0, 255, 1),
    });
    expect(response.status).toBe(404);
  });
});
