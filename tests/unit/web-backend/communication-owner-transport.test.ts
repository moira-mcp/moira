import { describe, expect, test } from "@jest/globals";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { Request, Response } from "express";
import express from "express";
import request from "supertest";
import { createCommunicationOwnerRoutes } from "../../../packages/web-backend/src/routes/communication-owner.js";
import { CommunicationOwnerTransport } from "../../../packages/web-backend/src/services/communication-owner-transport.js";
import { dispatchCloudAttachment } from "../../../packages/web-backend/src/services/cloud-attachment-dispatch.js";
import {
  TelegramCommunicationAdapter,
  getTelegramClient,
  CommunicationChannelRegistry,
  ExtensionRegistry,
  ExtensionCommunicationChannelAdapter,
  type IDataRepository,
} from "@mcp-moira/workflow-engine";
import type { CommunicationOwnerSend } from "@mcp-moira/shared";

const scope = {
  kind: "controller" as const,
  userId: "owner",
  deviceId: "620b1509-24ea-48d4-a73e-063fae51e166",
  deviceGeneration: 1,
  connectionId: "6dc89e7d-9ddb-47ab-a29b-e326866df77b",
};
const input = {
  scope,
  requestId: "ws1-c2fe6a69-74b9-4a70-a1df-38399297d9f6",
  kind: "document" as const,
  text: "Report",
  file: { fileName: "report.bin", mimeType: "application/octet-stream", size: 3 },
};
const routeBearer = "o".repeat(43);
function fixture(
  fetcher: typeof fetch,
  registry = new CommunicationChannelRegistry([
    new TelegramCommunicationAdapter(getTelegramClient),
  ]),
) {
  const settings = new Map<string, unknown>([
    ["telegram.bot_token", "123:trusted-secret"],
    ["telegram.chat_id", "42"],
  ]);
  let active = true;
  const service = new CommunicationOwnerTransport({
    authenticate(bearer) {
      if (!active || (bearer !== "owner-bearer" && bearer !== routeBearer))
        throw new Error("refused");
    },
    authorize(_bearer, actual) {
      if (!active || actual.kind !== "controller" || actual.deviceId !== scope.deviceId)
        throw new Error("revoked");
      return "owner";
    },
    repository: {
      getSetting: async (_user: string, key: string) => settings.get(key) ?? null,
    } as unknown as IDataRepository,
    registry,
    fetch: fetcher,
  });
  return {
    service,
    settings,
    revoke: () => {
      active = false;
    },
  };
}
async function sendInput(
  service: CommunicationOwnerTransport,
  change: Partial<CommunicationOwnerSend> = {},
) {
  const preparation = await service.prepare("owner-bearer", { scope, requestId: input.requestId });
  return {
    ...input,
    channelId: "telegram",
    authorityDigest: preparation.channels[0]!.authorityDigest,
    ...change,
  };
}

describe("fixed owner communication transport", () => {
  test("cancelling an admitted cloud vendor request aborts it and retains an unconfirmed stage", async () => {
    const controller = new AbortController();
    const stages: string[] = [];
    const f = fixture(async (_url, init) => {
      stages.push("vendor");
      const signal = init!.signal!;
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            stages.push("aborted");
            reject(signal.reason);
          },
          { once: true },
        );
        controller.abort();
      });
    });
    const result = await dispatchCloudAttachment(
      "owner",
      {
        action: "deliver",
        requestId: input.requestId,
        source: {
          type: "inline",
          data: "YWJj",
          fileName: "report.bin",
          mimeType: "application/octet-stream",
        },
        kind: "document",
        text: "Report",
      },
      { fileName: "report.bin", mimeType: "application/octet-stream", bytes: Buffer.from("abc") },
      async (stage) => {
        stages.push(stage.status);
      },
      async (stage) => {
        stages.push(stage.status);
      },
      controller.signal,
      f.service,
    );
    expect(stages).toEqual(["accepted", "vendor", "aborted", "unconfirmed"]);
    expect(result).toMatchObject({
      status: "unconfirmed",
      channels: [{ channelId: "telegram", status: "unconfirmed" }],
    });
  });
  test("installed transport-role settings remain at the broker while legitimate handler settings cross preparation", async () => {
    const manifest = JSON.parse(
      readFileSync(
        "tests/fixtures/extension-bundles/channel-extension/moira-extension.json",
        "utf8",
      ),
    );
    const channel = manifest.communicationChannels[0];
    channel.binaryTransport.operations[0].endpoint = {
      baseUrlSetting: "channel-probe.baseUrl",
      path: "/files",
    };
    channel.settings.push("channel-probe.baseUrl");
    channel.configurationSchema.properties["channel-probe.baseUrl"] = { type: "string" };
    manifest.settings.push({ key: "channel-probe.baseUrl", type: "string", label: "Endpoint" });
    const extensions = new ExtensionRegistry();
    expect(extensions.register(manifest).registered).toBe(true);
    const declaration = extensions.getCommunicationChannel("channel-probe.notifications")!;
    const adapter = new ExtensionCommunicationChannelAdapter(declaration, {
      invoke: async () => ({ output: {} }),
      binaryArtifact: async () => ({ digest: "b".repeat(64), bytes: Buffer.from("installed") }),
    });
    const requests: Array<{ url: string; headers: unknown; body: string }> = [];
    const f = fixture(
      (async (url, init) => {
        const chunks: Uint8Array[] = [];
        for await (const chunk of init!.body as unknown as AsyncIterable<Uint8Array>)
          chunks.push(chunk);
        requests.push({
          url: String(url),
          headers: init!.headers,
          body: Buffer.concat(chunks).toString(),
        });
        return new Response("accepted");
      }) as typeof fetch,
      new CommunicationChannelRegistry([adapter]),
    );
    f.settings.set("channel-probe.enabled", true);
    f.settings.set("channel-probe.destination", "fixed-recipient");
    f.settings.set("channel-probe.baseUrl", "https://allowed.example/private/");
    f.settings.set("channel-probe.token", "private-token");
    const prepared = await f.service.prepare("owner-bearer", { scope, requestId: input.requestId });
    expect(prepared.channels).toEqual([
      expect.objectContaining({
        capabilities: { text: true, image: true, document: true },
        operations: ["upload"],
        settings: { "channel-probe.enabled": true },
      }),
    ]);
    expect(JSON.stringify(prepared)).not.toMatch(/fixed-recipient|allowed\.example|private-token/);
    const descriptor = prepared.channels[0]!;
    expect(
      await f.service.send(
        "owner-bearer",
        {
          ...input,
          channelId: descriptor.channelId,
          authorityDigest: descriptor.authorityDigest,
          bundleDigest: descriptor.bundleDigest,
          operationId: "upload",
          controls: { caption: "Owner caption" },
        },
        (async function* () {
          yield Buffer.from([0, 255, 1]);
        })(),
      ),
    ).toEqual({ status: "delivered" });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: "https://allowed.example/files",
      headers: { authorization: "Bearer private-token" },
    });
    expect(requests[0]!.body).toContain('name="recipient"\r\n\r\nfixed-recipient');
    expect(requests[0]!.body).toContain('name="caption"\r\n\r\nOwner caption');
    f.settings.set("channel-probe.destination", "replacement");
    let staleSourceReads = 0;
    expect(
      await f.service.send(
        "owner-bearer",
        {
          ...input,
          channelId: descriptor.channelId,
          authorityDigest: descriptor.authorityDigest,
          bundleDigest: descriptor.bundleDigest,
          operationId: "upload",
        },
        (async function* () {
          staleSourceReads++;
          yield Buffer.from([0, 255, 1]);
        })(),
      ),
    ).toEqual({ status: "refused", reason: "channel_changed" });
    expect(requests).toHaveLength(1);
    expect(staleSourceReads).toBe(0);
  });
  test("authority-only preparation returns provider contracts without receiving or deciding file eligibility", async () => {
    const f = fixture((async () => {
      throw new Error("Preparation cannot dispatch");
    }) as typeof fetch);
    const prepared = await f.service.prepare("owner-bearer", { scope, requestId: input.requestId });
    expect(prepared.channels).toEqual([
      expect.objectContaining({
        channelId: "telegram",
        provider: "telegram",
        capabilities: { text: true, image: true, document: true },
        operations: ["send_message"],
        constraints: {
          text: { maxLength: 4096 },
          caption: { maxLength: 1024 },
          file: {
            image: {
              mimeTypes: ["image/png", "image/jpeg"],
              minBytes: 1,
              maxBytes: 10 * 1024 * 1024,
            },
            document: { minBytes: 1, maxBytes: 50 * 1024 * 1024 },
          },
        },
      }),
    ]);
    expect(JSON.stringify(prepared)).not.toContain("trusted-secret");
    expect(JSON.stringify(prepared)).not.toContain('"42"');
  });
  test.each([
    { path: "/send", expected: { status: "refused", reason: "owner_unauthorized" } },
    {
      path: "/prepare",
      expected: {
        error: {
          code: "COMMUNICATION_AUTHORITY_REFUSED",
          message: "Channel or owner authority refused before delivery.",
        },
      },
    },
  ])(
    "a shaped forged bearer is refused at $path before opening its body",
    async ({ path, expected }) => {
      let reads = 0,
        vendorCalls = 0;
      const f = fixture((async () => {
        vendorCalls++;
        return Response.json({ ok: true });
      }) as typeof fetch);
      const incoming = Object.assign(
        new Readable({
          read() {
            reads++;
            this.push(Buffer.alloc(4));
            this.push(null);
          },
        }),
        {
          socket: Object.assign(new EventEmitter(), { destroyed: false }),
          method: "POST",
          url: path,
          headers: { authorization: `Bearer ${"f".repeat(43)}` },
          get(name: string) {
            return this.headers[name.toLowerCase() as "authorization"];
          },
        },
      );
      let statusCode = 200;
      const headers: Record<string, unknown> = {};
      const result = new Promise<unknown>((resolve, reject) => {
        const response = Object.assign(new EventEmitter(), {
          destroyed: false,
          headersSent: false,
          writableEnded: false,
          setHeader(name: string, value: unknown) {
            headers[name.toLowerCase()] = value;
            return this;
          },
          status(value: number) {
            statusCode = value;
            return this;
          },
          json(value: unknown) {
            this.writableEnded = true;
            resolve(value);
            return this;
          },
        });
        createCommunicationOwnerRoutes(f.service)(
          incoming as unknown as Request,
          response as unknown as Response,
          reject,
        );
      });
      expect(await result).toEqual(expected);
      expect(statusCode).toBe(403);
      expect(headers.connection).toBe("close");
      expect(reads).toBe(0);
      expect(vendorCalls).toBe(0);
      incoming.socket.destroyed = true;
      incoming.socket.emit("close");
      expect(incoming.destroyed).toBe(true);
    },
  );

  test("authenticated preparation accepts large controls, rejects invalid JSON, and rechecks revoked authority", async () => {
    const f = fixture((async () => {
      throw new Error("Preparation cannot dispatch");
    }) as typeof fetch);
    const app = express();
    app.use(createCommunicationOwnerRoutes(f.service));
    const body = { scope: { ...scope, userId: "中".repeat(40_000) }, requestId: input.requestId };
    const prepared = await request(app)
      .post("/prepare")
      .set("Authorization", `Bearer ${routeBearer}`)
      .send(body);
    expect(prepared.status).toBe(200);
    expect(prepared.body.channels).toEqual([
      expect.objectContaining({ channelId: "telegram", provider: "telegram" }),
    ]);
    const malformed = await request(app)
      .post("/prepare")
      .set("Authorization", `Bearer ${routeBearer}`)
      .set("Content-Type", "application/json")
      .send('{"scope":');
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe("COMMUNICATION_REQUEST_INVALID");
    f.revoke();
    const revoked = await request(app)
      .post("/prepare")
      .set("Authorization", `Bearer ${routeBearer}`)
      .send(body);
    expect(revoked.status).toBe(403);
    expect(revoked.body.error.code).toBe("COMMUNICATION_AUTHORITY_REFUSED");
  });

  test("streams the exact opaque file chunk while only the cloud chooses the secret and recipient framing", async () => {
    const raw = Uint8Array.of(0, 255, 1);
    const observed: unknown[] = [];
    let endpoint = "";
    const f = fixture((async (url, init) => {
      endpoint = String(url);
      for await (const chunk of init!.body as unknown as AsyncIterable<Uint8Array>)
        observed.push(chunk);
      return Response.json({ ok: true });
    }) as typeof fetch);
    expect(
      await f.service.send(
        "owner-bearer",
        await sendInput(f.service),
        (async function* () {
          yield raw;
        })(),
      ),
    ).toEqual({ status: "delivered" });
    expect(endpoint).toBe("https://api.telegram.org/bot123:trusted-secret/sendDocument");
    expect(observed[1]).toBe(raw);
    expect(Buffer.from(observed[0] as Uint8Array).toString()).toContain(
      'name="chat_id"\r\n\r\n42\r\n',
    );
    expect(Buffer.from(observed[0] as Uint8Array).toString()).toContain('filename="report.bin"');
    expect(observed).toHaveLength(3);
  });

  test("configuration replacement refuses an already prepared destination before opening its source", async () => {
    let vendorCalls = 0,
      reads = 0;
    const f = fixture((async () => {
      vendorCalls++;
      return Response.json({ ok: true });
    }) as typeof fetch);
    const prepared = await sendInput(f.service);
    f.settings.set("telegram.chat_id", "other");
    expect(
      await f.service.send(
        "owner-bearer",
        prepared,
        (async function* () {
          reads++;
          yield Uint8Array.of(1);
        })(),
      ),
    ).toEqual({ status: "refused", reason: "channel_changed" });
    expect(vendorCalls).toBe(0);
    expect(reads).toBe(0);
  });

  test("revoked source actor and undeclared recipient controls cannot dispatch", async () => {
    let vendorCalls = 0;
    const f = fixture((async () => {
      vendorCalls++;
      return Response.json({ ok: true });
    }) as typeof fetch);
    const prepared = await sendInput(f.service);
    f.revoke();
    expect(
      (
        await f.service.send(
          "owner-bearer",
          prepared,
          (async function* () {
            yield Uint8Array.of(1);
          })(),
        )
      ).status,
    ).toBe("refused");
    const second = fixture((async () => {
      vendorCalls++;
      return Response.json({ ok: true });
    }) as typeof fetch);
    expect(
      (
        await second.service.send(
          "owner-bearer",
          { ...(await sendInput(second.service)), recipient: "attacker" },
          (async function* () {
            yield Uint8Array.of(1);
          })(),
        )
      ).status,
    ).toBe("refused");
    expect(vendorCalls).toBe(0);
  });

  test("a success response before the raw source is consumed cannot certify delivery", async () => {
    const f = fixture((async () => Response.json({ ok: true })) as typeof fetch);
    expect(
      await f.service.send(
        "owner-bearer",
        await sendInput(f.service),
        (async function* () {
          yield Uint8Array.of(0, 255, 1);
        })(),
      ),
    ).toEqual({ status: "unconfirmed", reason: "source_incomplete" });
  });

  test("an early vendor response interrupts a pending physical source read before settling", async () => {
    let beginRead!: () => void;
    const reading = new Promise<void>((resolve) => {
      beginRead = resolve;
    });
    const source = new Readable({
      read() {
        beginRead();
      },
    });
    let upload!: Promise<unknown>;
    const f = fixture((async (_url, init) => {
      upload = (async () => {
        try {
          for await (const _chunk of init!.body as unknown as AsyncIterable<Uint8Array>) {
            /* pending input */
          }
        } catch {
          /* transport cancellation */
        }
      })();
      await reading;
      return Response.json({ ok: true });
    }) as typeof fetch);
    expect(await f.service.send("owner-bearer", await sendInput(f.service), source)).toEqual({
      status: "unconfirmed",
      reason: "source_incomplete",
    });
    await upload;
    expect(source.closed).toBe(true);
  });

  test("the fixed broker refuses an invalid owner-prepared upload before opening its source", async () => {
    let reads = 0;
    const f = fixture((async () => {
      throw new Error("must not dispatch");
    }) as typeof fetch);
    expect(
      await f.service.send(
        "owner-bearer",
        await sendInput(f.service, {
          kind: "image",
          file: { ...input.file, mimeType: "image/png", size: 10 * 1024 * 1024 + 1 },
        }),
        (async function* () {
          reads++;
          yield Buffer.from("x");
        })(),
      ),
    ).toEqual({ status: "refused", reason: "delivery_not_admitted" });
    expect(reads).toBe(0);
  });

  test("source interruption after vendor dispatch stays uncertain rather than becoming a refusal", async () => {
    const f = fixture((async (_url, init) => {
      for await (const _chunk of init!.body as unknown as AsyncIterable<Uint8Array>) {
        /* Consume the actual streaming input. */
      }
      return Response.json({ ok: true });
    }) as typeof fetch);
    expect(
      await f.service.send(
        "owner-bearer",
        await sendInput(f.service),
        (async function* () {
          yield Uint8Array.of(0);
          throw new Error("source interrupted");
        })(),
      ),
    ).toEqual({ status: "unconfirmed", reason: "provider_outcome_unconfirmed" });
  });

  test("a separately journaled long-caption text stage uses the same fixed recipient with no file body", async () => {
    const requests: Array<{ url: string; body: string }> = [];
    const f = fixture((async (url, init) => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of init!.body as unknown as AsyncIterable<Uint8Array>)
        chunks.push(chunk);
      requests.push({ url: String(url), body: Buffer.concat(chunks).toString() });
      return Response.json({ ok: true });
    }) as typeof fetch);
    const stage = await sendInput(f.service, {
      operationId: "send_message",
      text: "A".repeat(2000),
      file: { ...input.file, size: 0 },
    });
    expect(await f.service.send("owner-bearer", stage, (async function* () {})())).toEqual({
      status: "delivered",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.endsWith("/sendMessage")).toBe(true);
    expect(JSON.parse(requests[0]!.body)).toMatchObject({ chat_id: "42", text: "A".repeat(2000) });
  });
});
