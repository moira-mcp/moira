/**
 * Cloud users can export their run through MCP or HTTP without pairing a device.
 */

import { afterAll, beforeAll, describe, expect, test } from "@jest/globals";
import sharp from "sharp";
import {
  callMCPTool,
  callMCPToolRaw,
  createAuthenticatedMCPClient,
  signInUser,
  startWorkflowExecutionState,
  type RunningWorkflowExecution,
} from "../utils/mcp-auth.js";
import { getAdminCredentials, getTestBaseUrl, getTestFetchUrl } from "../utils/test-config.js";

const BASE_URL = getTestBaseUrl();

describe("progress image export views", () => {
  let client: Awaited<ReturnType<typeof createAuthenticatedMCPClient>>["client"];
  let cleanup: () => Promise<void>;
  let cookie: string;
  let run: RunningWorkflowExecution;

  beforeAll(async () => {
    const credentials = getAdminCredentials();
    const authenticated = await createAuthenticatedMCPClient();
    client = authenticated.client;
    cleanup = authenticated.cleanup;
    cookie = await signInUser(getTestFetchUrl(), credentials.email, credentials.password);
    run = await startWorkflowExecutionState(client, "moira/software-development-flow", {
      skipTelegramCheck: true,
    });
  });

  afterAll(async () => {
    await cleanup();
  });

  test("MCP exports the selected views as PNGs and rejects invalid options", async () => {
    for (const options of [
      {},
      { view: "process" },
      { view: "process", hide: ["health", "notify-plan-approval"], collapse: ["finalize"] },
    ]) {
      const grant = await callMCPTool<{ downloadUrl: string }>(client, "execution", {
        action: "progress-image-token",
        executionId: run.processId,
        viewportWidth: 960,
        ...options,
      });
      expect(grant).toMatchObject({ downloadUrl: expect.any(String), mimeType: "image/png" });
      const url = new URL(new URL(grant.downloadUrl).pathname, getTestFetchUrl());
      const response = await fetch(url);
      expect(response.status).toBe(200);
      const image = sharp(Buffer.from(await response.arrayBuffer()));
      expect((await image.metadata()).format).toBe("png");
      expect((await image.raw().toBuffer()).length).toBeGreaterThan(0);
      expect((await fetch(url)).status).toBe(401);
    }

    const unknown = await callMCPToolRaw(client, "execution", {
      action: "progress-image-token",
      executionId: run.processId,
      hide: ["no-such-block"],
    });
    expect(unknown).toMatch(/hide names no block or node.*no-such-block/);
    await expect(
      callMCPToolRaw(client, "execution", {
        action: "progress-image-token",
        executionId: run.processId,
        view: "sepia",
      }),
    ).rejects.toMatchObject({ code: 400 });
  });

  test("HTTP validates the requested options and returns a cloud image grant", async () => {
    const mintHttp = async (body: Record<string, unknown>) =>
      fetch(`${BASE_URL}/api/executions/${run.processId}/progress-image-token`, {
        method: "POST",
        headers: {
          Cookie: `better-auth.session_token=${cookie}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const invalid = await mintHttp({ view: "process", hide: "health" });
    expect(invalid.status).toBe(400);
    const unknown = await mintHttp({ hide: ["no-such-block"] });
    expect(unknown.status).toBe(400);

    const exported = await mintHttp({
      view: "process",
      hide: ["health"],
      collapse: ["intake"],
    });
    expect(exported.status).toBe(200);
    expect(await exported.json()).toMatchObject({
      success: true,
      data: { downloadUrl: expect.any(String), mimeType: "image/png" },
    });
  });
});
