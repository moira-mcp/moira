import { expect, test } from "@jest/globals";
import {
  CommunicationChannelOwnerUnavailableError,
  type CommunicationFileOwner,
} from "@mcp-moira/workflow-engine";
import { encodeReference, decodeReference } from "@mcp-moira/shared/workspace-references";
import {
  createWorkspaceToolHandler,
  type WorkspaceSemanticServices,
} from "../../../packages/mcp-server/src/tools/workspace-tools.js";
import type { CommunicationPurposeDependencies } from "../../../packages/mcp-server/src/tools/workspace-communication.js";
const deviceId = "620b1509-24ea-48d4-a73e-063fae51e166",
  connectionId = "620b1509-24ea-48d4-a73e-063fae51e167";
const ownerSelector = { kind: "controller" as const, deviceId, connectionId };
function fixture(available = true) {
  let submissions = 0,
    collections = 0;
  const owner: CommunicationFileOwner = {
    async select() {
      if (!available) throw new CommunicationChannelOwnerUnavailableError();
      return { kind: "controller", userId: "owner", deviceId, connectionId, deviceGeneration: 1 };
    },
    async submit() {
      submissions++;
      throw new CommunicationChannelOwnerUnavailableError();
    },
    async collect() {
      collections++;
      throw new CommunicationChannelOwnerUnavailableError();
    },
    async openPublication() {
      throw new Error("Cloud file acquisition is forbidden");
    },
  };
  const services: WorkspaceSemanticServices = {
    resolveOwner: async () => ({
      controller: {
        json: async () => {
          throw new Error("unexpected");
        },
      },
      deviceId,
      owner: ownerSelector,
    }),
    resolveWorkspace: async () => {
      throw new Error("unexpected workspace");
    },
    resolveWorkspaceResource: async () => {
      throw new Error("unexpected workspace");
    },
    invoke: async () => {
      throw new Error("unexpected dispatch");
    },
  };
  const dependencies: CommunicationPurposeDependencies = {
    owner,
    communicationService: {
      deliver: async () => {
        throw new Error("not text");
      },
      deliverChannel: async () => {
        throw new Error("not text");
      },
    },
    repository: {} as never,
    audit: async () => {},
  };
  return {
    services,
    execute: createWorkspaceToolHandler(services, dependencies),
    submissions: () => submissions,
    collections: () => collections,
    dependencies,
  };
}
test("an unavailable selected controller refuses before a new delivery identity is admitted", async () => {
  const value = fixture(false);
  const result = await value.execute(
    "communication_deliver",
    {
      owner: encodeReference("controller", { deviceId, connectionId }),
      file: { file_id: "file_Example", download_url: "https://files.oaiusercontent.com/private" },
      kind: "document",
    },
    "owner",
  );
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { code: "COMMUNICATION_OWNER_UNAVAILABLE" },
  });
  expect(result.structuredContent).not.toHaveProperty("operation");
  expect(value.submissions()).toBe(0);
  expect(JSON.stringify(result)).not.toContain("private");
});
test("controller sends require the same recovery service as collection and search", async () => {
  const value = fixture();
  const execute = createWorkspaceToolHandler(undefined, value.dependencies);
  const owner = encodeReference("controller", { deviceId, connectionId });
  const file = {
    file_id: "file_Example",
    download_url: "https://files.oaiusercontent.com/private",
  };
  const publication = "owner-file://controller/" + deviceId + "/" + "a".repeat(43);
  const direct = await execute("communication_deliver", { owner, file, kind: "document" }, "owner");
  const published = await execute(
    "communication_deliver_publication",
    { publication, kind: "document" },
    "owner",
  );
  expect(value.submissions()).toBe(0);
  for (const result of [direct, published]) {
    expect(result.structuredContent).toMatchObject({ error: { code: "WORKSPACE_UNAVAILABLE" } });
    expect(result.structuredContent).not.toHaveProperty("operation");
  }
});
test("lost delivery reply keeps one internally minted operation and collection cannot submit again", async () => {
  const value = fixture();
  const result = await value.execute(
    "communication_deliver_publication",
    { publication: `owner-file://controller/${deviceId}/${"a".repeat(43)}`, kind: "document" },
    "owner",
  );
  const operation = String(result.structuredContent!.operation);
  expect(decodeReference(operation, "operation")).toMatchObject({
    owner: ownerSelector,
    kind: "delivery",
    requestId: expect.stringMatching(/^ws1-/),
  });
  expect(value.submissions()).toBe(1);
  const collected = await value.execute("communication_collect", { reference: operation }, "owner");
  expect(collected.isError).toBe(true);
  expect(value.submissions()).toBe(1);
  expect(value.collections()).toBe(1);
  value.services.invoke = async (actor, purpose) => {
    expect(actor).toBe("owner");
    expect(purpose).toBe("operation_find");
    return { operations: [{ operation }] };
  };
  const found = await value.execute(
    "communication_find",
    { owner: encodeReference("controller", { deviceId, connectionId }), kind: "delivery" },
    "owner",
  );
  expect(found.structuredContent).toMatchObject({ operations: [{ operation }] });
  expect(value.submissions()).toBe(1);
  expect(JSON.stringify(collected)).not.toMatch(
    /never delivered|no delivery was admitted|state.*absent/,
  );
});
test("after a lost cloud reply the original is discoverable and collection never resends", async () => {
  const value = fixture(false);
  let original = "";
  let sends = 0;
  value.dependencies.cloudDelivery = {
    async deliver(user, input) {
      expect(user).toBe("owner");
      expect(input.source).toMatchObject({ type: "native", file: { fileId: "file_Example" } });
      original = input.requestId;
      sends++;
      throw new Error("reply lost");
    },
    async find(user) {
      expect(user).toBe("owner");
      return {
        operations: [
          {
            requestId: original,
            kind: "delivery",
            state: "completed",
            createdAt: 1,
            description: "Deliver document",
          },
        ],
      };
    },
    async collect(user, requestId) {
      expect(user).toBe("owner");
      expect(requestId).toBe(original);
      return {
        requestId,
        state: "completed",
        outcome: { ok: true, result: { status: "delivered", channels: [] } },
      };
    },
  };
  const result = await value.execute(
    "communication_deliver",
    {
      kind: "document",
      file: { file_id: "file_Example", download_url: "https://files.oaiusercontent.com/private" },
    },
    "owner",
  );
  const reference = encodeReference("cloud-delivery", { requestId: original });
  expect(result.structuredContent).toMatchObject({ operation: reference });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain("private");
  expect((await value.execute("communication_find", {}, "owner")).structuredContent).toMatchObject({
    operations: [{ operation: reference }],
  });
  expect(
    (await value.execute("communication_collect", { reference }, "owner")).structuredContent,
  ).toMatchObject({
    state: "completed",
    outcome: { ok: true, result: { status: "delivered" } },
  });
  expect(sends).toBe(1);
  expect(value.submissions()).toBe(0);
});
test("a changed explicit controller connection cannot silently select a new owner", async () => {
  const value = fixture();
  const changed = encodeReference("controller", { deviceId, connectionId: deviceId });
  const result = await value.execute(
    "communication_deliver",
    {
      owner: changed,
      file: { file_id: "file_Example", download_url: "https://files.oaiusercontent.com/private" },
      kind: "document",
    },
    "owner",
  );
  expect(result.structuredContent).toMatchObject({ error: { code: "LOCAL_UNAUTHORIZED" } });
  expect(value.submissions()).toBe(0);
});
test("ordinary selected-channel delivery reuses configured service authority without choosing recipients", async () => {
  const value = fixture();
  let called: unknown;
  value.dependencies.communicationService.deliverChannel = async (channel, request) => {
    called = { channel, request };
    return {
      status: "delivered",
      configuredChannels: 1,
      eligibleChannels: 1,
      deliveredChannels: 1,
      channels: [],
    };
  };
  const result = await value.execute(
    "communication_send",
    { message: "report ready", channel: "telegram", silent: true },
    "owner",
  );
  expect(result.isError).not.toBe(true);
  expect(called).toEqual({
    channel: "telegram",
    request: {
      userId: "owner",
      text: "report ready",
      purpose: "notification",
      silent: true,
      format: undefined,
    },
  });
  expect(value.submissions()).toBe(0);
});
