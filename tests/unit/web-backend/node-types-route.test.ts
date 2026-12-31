/**
 * The endpoint the browser asks about node types.
 *
 * Its job is to answer from this process's own knowledge — the engine's built-in list and the live
 * extension registry validation already uses. The wrong state it must exclude is an endpoint that
 * answers from a list of its own: such an endpoint looks correct on an installation with no
 * extensions and reports every custom node as unknown on one that has them.
 */

import {
  buildNodeTypeCatalog,
  ExtensionRegistry,
  EXTENSION_API_VERSION,
} from "@mcp-moira/workflow-engine";
import { createTestMoira } from "../../fixtures/runtime.js";
import { afterAll, describe, expect, test, jest } from "@jest/globals";
import express from "express";
import request from "supertest";

const registry = new ExtensionRegistry("live");
registry.register({
  apiVersion: EXTENSION_API_VERSION,
  name: "corporate-messenger",
  version: "2.1.0",
  entrypoint: "./index.js",
  nodes: [
    {
      type: "corporate-messenger.send",
      title: "Отправка сообщения",
      description: "Sends a message to the configured recipient.",
      configSchema: {
        type: "object",
        required: ["text"],
        properties: { text: { type: "string" } },
      },
      outputSchema: { type: "object" },
    },
  ],
});
const instance = createTestMoira().register("registry", registry);
afterAll(() => instance.close());

jest.unstable_mockModule("../../../packages/web-backend/src/services/web-workflow.js", () => ({
  webWorkflow: () => instance.resolve("runtime"),
}));

const { nodeTypesRoutes } = await import("../../../packages/web-backend/src/routes/node-types.js");

function app() {
  const application = express();
  application.use(express.json());
  application.use("/api/node-types", nodeTypesRoutes);
  return application;
}

describe("GET /api/node-types", () => {
  test("answers with the catalog built from this process's registry", async () => {
    // Required state: the endpoint composes the engine's catalog over the registry this process
    // holds. Plausible wrong state: it assembles its own list of "the types we know", which drifts
    // from the engine exactly as the visualization check once drifted over `materialize`.
    const response = await request(app()).get("/api/node-types");

    expect(response.status).toBe(200);
    expect(response.body.data.nodeTypes).toContainEqual(
      expect.objectContaining({ type: "corporate-messenger.send", schemaScope: "config" }),
    );
    expect(response.body.data).toEqual(buildNodeTypeCatalog(registry));
  });
});
