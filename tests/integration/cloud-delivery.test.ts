import { afterEach, describe, expect, it, jest } from "@jest/globals";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { getSqliteInstance } from "@mcp-moira/shared/database/connection";
import { createWorkspaceRequestId } from "@mcp-moira/shared/workspace-request-id";
import { CLOUD_ATTACHMENT_MAX_BYTES } from "@mcp-moira/shared/communication-owner-protocol";
import type { CloudDeliveryInput } from "@mcp-moira/workflow-engine";
import { ServerCloudDelivery } from "../../packages/web-backend/src/services/cloud-delivery.js";
import { sdfExecution, sdfWorkflow } from "../helpers/sdf-progress-fixture.js";

const owner = "system-admin";
const requests: string[] = [];
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
function input(source: CloudDeliveryInput["source"]): CloudDeliveryInput {
  const requestId = createWorkspaceRequestId();
  requests.push(requestId);
  return { action: "deliver", requestId, kind: "document", source, text: "private caption" };
}
const inline = {
  type: "inline",
  fileName: "report.txt",
  mimeType: "text/plain",
  data: "YWJj",
} as const;

afterEach(() => {
  const remove = getSqliteInstance().prepare(
    "DELETE FROM cloudDelivery WHERE userId = ? AND requestId = ?",
  );
  for (const id of requests.splice(0)) remove.run(owner, id);
});

describe("server-owned attachment operations", () => {
  it("bounds capture and dispatch across users and returns capacity after source or provider failure", async () => {
    const second = randomUUID(),
      third = randomUUID();
    const db = getSqliteInstance();
    const addUser = db.prepare(
      "INSERT INTO user(id,email,handle,createdAt,updatedAt,approvedAt,emailVerified) VALUES(?,?,?,'now','now','approved',1)",
    );
    const capturing = gate(),
      closing = gate(),
      finishCapture = gate(),
      dispatching = gate(),
      finishDispatch = gate();
    const cancellation = new AbortController();
    const opened: string[] = [],
      dispatched: string[] = [];
    const createService = () =>
      new ServerCloudDelivery(
        async (_user, _input, file, before, after) => {
          await before({ channelId: "telegram", status: "accepted" });
          dispatched.push(file.fileName);
          if (file.fileName === "second") {
            dispatching.release();
            await finishDispatch.promise;
            throw new Error("provider outcome unknown");
          }
          const stage = { channelId: "telegram", status: "delivered" as const };
          await after(stage);
          return { status: "delivered", channels: [stage] };
        },
        async (file) => {
          opened.push(file.fileId);
          if (file.fileId === "first") {
            return {
              body: (async function* () {
                capturing.release();
                await finishCapture.promise;
                yield Buffer.from("ok");
              })(),
              contentLength: 2,
              close: async () => {
                closing.release();
                await finishCapture.promise;
              },
            };
          }
          return {
            body: (async function* () {
              yield Buffer.from("ok");
            })(),
            contentLength: 2,
            close: async () => {},
          };
        },
      );
    const service = createService(),
      another = createService();
    const native = (name: string) =>
      input({
        type: "native",
        file: {
          fileId: name,
          fileName: name,
          downloadUrl: "https://files.oaiusercontent.com/data",
        },
      });
    const pending: Promise<unknown>[] = [];
    try {
      for (const id of [second, third]) addUser.run(id, id + "@example.test", id);
      const firstSend = service.deliver(owner, native("first"), cancellation.signal);
      pending.push(firstSend);
      await capturing.promise;
      const refusal = {
        state: "completed",
        stages: [],
        outcome: { ok: false, error: { code: "COMMUNICATION_DELIVERY_REFUSED" } },
      };
      expect(await another.deliver(owner, native("per-user"))).toMatchObject(refusal);
      const secondSend = service.deliver(second, native("second"));
      pending.push(secondSend);
      await dispatching.promise;
      cancellation.abort();
      await closing.promise;
      expect(await another.deliver(third, native("global"))).toMatchObject(refusal);
      finishCapture.release();
      expect(await firstSend).toMatchObject({ outcome: { error: { code: "SOURCE_REFUSED" } } });
      expect(await another.deliver(third, native("next"))).toMatchObject({ outcome: { ok: true } });
      finishDispatch.release();
      expect(await secondSend).toMatchObject({ state: "unconfirmed" });
      expect(await service.deliver(second, native("after-uncertain"))).toMatchObject({
        outcome: { ok: true },
      });
      expect(opened).toEqual(["first", "second", "next", "after-uncertain"]);
      expect(dispatched).toEqual(["second", "next", "after-uncertain"]);
    } finally {
      finishCapture.release();
      finishDispatch.release();
      await Promise.allSettled(pending);
      db.prepare("DELETE FROM user WHERE id IN (?, ?)").run(second, third);
    }
  });

  it("allows a slow native body to progress beyond five minutes, but closes an idle body and releases the slot", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "performance"] });
    const waiting = gate(),
      next = gate(),
      resumed = gate(),
      end = gate(),
      closed = gate();
    const idleStarted = gate(),
      idleClosed = gate();
    const received: string[] = [];
    const service = new ServerCloudDelivery(
      async (_user, _input, file, before, after) => {
        await before({ channelId: "telegram", status: "accepted" });
        received.push(file.bytes.toString());
        const stage = { channelId: "telegram", status: "delivered" as const };
        await after(stage);
        return { status: "delivered", channels: [stage] };
      },
      async (file) =>
        file.fileId === "slow"
          ? {
              body: (async function* () {
                yield Buffer.from("a");
                waiting.release();
                await next.promise;
                yield Buffer.from("b");
                resumed.release();
                await end.promise;
              })(),
              contentLength: null,
              close: async () => {
                closed.release();
              },
            }
          : {
              body: (async function* () {
                idleStarted.release();
                await idleClosed.promise;
                yield Buffer.from("late");
              })(),
              contentLength: null,
              close: async () => {
                idleClosed.release();
              },
            },
    );
    const native = (fileId: string) =>
      input({
        type: "native",
        file: { fileId, downloadUrl: "https://files.oaiusercontent.com/data" },
      });
    try {
      const slowJob = service.deliver(owner, native("slow"));
      await waiting.promise;
      await jest.advanceTimersByTimeAsync(4 * 60_000);
      next.release();
      await resumed.promise;
      await jest.advanceTimersByTimeAsync(4 * 60_000);
      end.release();
      expect(await slowJob).toMatchObject({ outcome: { ok: true } });
      await closed.promise;
      const idleJob = service.deliver(owner, native("idle"));
      await idleStarted.promise;
      await jest.advanceTimersByTimeAsync(5 * 60_000);
      expect(await idleJob).toMatchObject({
        state: "completed",
        stages: [],
        outcome: { error: { code: "SOURCE_REFUSED" } },
      });
      expect(await service.deliver(owner, input(inline))).toMatchObject({ outcome: { ok: true } });
      expect(received).toEqual(["ab", "abc"]);
    } finally {
      next.release();
      end.release();
      idleClosed.release();
      jest.useRealTimers();
    }
  });

  it("persists admission before the provider, isolates discovery and never repeats an uncertain effect", async () => {
    const job = input(inline);
    let providerEntered!: () => void;
    let releaseProvider!: () => void;
    const arrived = new Promise<void>((resolve) => {
      providerEntered = resolve;
    });
    const finish = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const observed: string[] = [];
    let storedAtProvider: { receipt: string } | undefined;
    const service = new ServerCloudDelivery(async (_user, _input, file, before) => {
      await before({ channelId: "telegram", status: "accepted" });
      const independent = new Database(getSqliteInstance().name, { readonly: true });
      try {
        storedAtProvider = independent
          .prepare("SELECT receipt FROM cloudDelivery WHERE userId = ? AND requestId = ?")
          .get(owner, job.requestId) as { receipt: string };
      } finally {
        independent.close();
      }
      observed.push(file.bytes.toString());
      providerEntered();
      await finish;
      throw new Error("upstream connection closed after receipt");
    });
    const sending = service.deliver(owner, job);
    await arrived;
    try {
      expect(JSON.parse(storedAtProvider!.receipt)).toMatchObject({
        state: "unconfirmed",
        stages: [{ channelId: "telegram", status: "accepted" }],
      });
      const restarted = new ServerCloudDelivery(async () => {
        throw new Error("Collection must not send again");
      });
      expect(await restarted.find(owner, { query: "REPORT.TXT" })).toMatchObject({
        operations: expect.arrayContaining([
          expect.objectContaining({
            requestId: job.requestId,
            description: "Deliver document: report.txt",
          }),
        ]),
      });
      expect(await restarted.collect("foreign-user", job.requestId)).toEqual({
        requestId: job.requestId,
        state: "absent",
      });
      expect(await restarted.find("foreign-user")).toEqual({ operations: [] });
      expect(await restarted.deliver(owner, job)).toMatchObject({ state: "unconfirmed" });
    } finally {
      releaseProvider();
    }
    const original = await sending;
    expect(original).toMatchObject({ state: "unconfirmed", stages: [{ status: "accepted" }] });
    expect(await service.deliver(owner, job)).toEqual(original);
    expect(await service.collect(owner, job.requestId)).toEqual(original);
    expect(await service.deliver(owner, { ...job, text: "different caption" })).toMatchObject({
      outcome: { error: { code: "COMMUNICATION_REQUEST_CONFLICT" } },
    });
    expect(observed).toEqual(["abc"]);
  });

  it("closes the native source, delivers exact bytes and never retains or reacquires a signed URL", async () => {
    const bytes = Buffer.from([0, 255, 1, 168]);
    const file = {
      fileId: "attachment-id",
      fileName: "paper.bin",
      downloadUrl: "https://files.oaiusercontent.com/doc?signed=private-source-value",
      declaredSize: bytes.length,
    };
    const job = input({ type: "native", file });
    let opened = 0,
      closed = 0;
    const received: Buffer[] = [];
    const service = new ServerCloudDelivery(
      async (_user, _input, prepared, before, after) => {
        await before({ channelId: "telegram", status: "accepted" });
        received.push(prepared.bytes);
        const stage = { channelId: "telegram", status: "delivered" as const };
        await after(stage);
        return { status: "delivered", channels: [stage] };
      },
      async () => {
        opened++;
        return {
          body: (async function* () {
            yield bytes;
          })(),
          contentLength: bytes.length,
          close: async () => {
            closed++;
          },
        };
      },
    );
    const confirmed = await service.deliver(owner, job);
    expect(confirmed).toMatchObject({
      state: "completed",
      outcome: { ok: true, result: { status: "delivered" } },
    });
    expect(received).toEqual([bytes]);
    expect(closed).toBe(1);
    expect(
      await service.deliver(owner, {
        ...job,
        source: {
          type: "native",
          file: { ...file, downloadUrl: "https://files.oaiusercontent.com/doc?signed=renewed" },
        },
      }),
    ).toEqual(confirmed);
    expect(opened).toBe(1);
    const stored = JSON.stringify(
      getSqliteInstance()
        .prepare("SELECT * FROM cloudDelivery WHERE userId = ? AND requestId = ?")
        .get(owner, job.requestId),
    );
    expect(stored).not.toContain("private-source-value");
    expect(stored).not.toContain("private caption");
    expect(stored).not.toContain("attachment-id");
  });

  it("renders the owning run's progress as a PNG and refuses a different user's run", async () => {
    const graph = sdfWorkflow();
    const run = {
      ...sdfExecution(graph, graph.nodes.find((node) => node.type === "start")!.id),
      userId: owner,
    };
    const images: Buffer[] = [];
    const service = new ServerCloudDelivery(async (_user, _input, file, before, after) => {
      await before({ channelId: "telegram", status: "accepted" });
      images.push(file.bytes);
      const stage = { channelId: "telegram", status: "delivered" as const };
      await after(stage);
      return { status: "delivered", channels: [stage] };
    });
    const source = {
      type: "progress" as const,
      descriptor: { kind: "steps" as const, graph: { ...graph }, run },
    };
    expect(await service.deliver(owner, { ...input(source), kind: "image" })).toMatchObject({
      state: "completed",
      outcome: { ok: true },
    });
    const decoded = await sharp(images[0]).raw().toBuffer({ resolveWithObject: true });
    expect(await sharp(images[0]).metadata()).toMatchObject({ format: "png" });
    expect(decoded.info.width * decoded.info.height).toBeGreaterThan(1);
    expect(
      await service.deliver(
        owner,
        input({
          ...source,
          descriptor: { ...source.descriptor, run: { ...run, userId: "foreign-user" } },
        }),
      ),
    ).toMatchObject({ outcome: { ok: false, error: { code: "SOURCE_REFUSED" } } });
    expect(images).toHaveLength(1);
  });

  it("closes a native response whose MIME type contradicts the supplied metadata", async () => {
    let closed = false;
    const sent: string[] = [];
    const service = new ServerCloudDelivery(
      async (_user, _input, file) => {
        sent.push(file.mimeType);
        return { status: "delivered", channels: [] };
      },
      async () => ({
        body: (async function* () {
          yield Buffer.from("data");
        })(),
        contentLength: 4,
        mimeType: "text/plain",
        close: async () => {
          closed = true;
        },
      }),
    );
    const job = input({
      type: "native",
      file: {
        fileId: "f",
        downloadUrl: "https://files.oaiusercontent.com/data",
        mimeType: "image/jpeg",
      },
    });
    expect(await service.deliver(owner, job)).toMatchObject({
      state: "completed",
      outcome: { ok: false, error: { code: "SOURCE_REFUSED" } },
    });
    expect(closed).toBe(true);
    expect(sent).toEqual([]);
  });

  it.each([
    { name: "non-canonical inline encoding", source: { ...inline, data: "YR==" } },
    {
      name: "private native URL",
      source: {
        type: "native" as const,
        file: { fileId: "f", downloadUrl: "https://127.0.0.1/private" },
      },
    },
    {
      name: "oversized native source declaration",
      source: {
        type: "native" as const,
        file: {
          fileId: "f",
          downloadUrl: "https://files.oaiusercontent.com/data",
          declaredSize: CLOUD_ATTACHMENT_MAX_BYTES + 1,
        },
      },
    },
  ])("records a source refusal before any effect for $name", async ({ source }) => {
    const sent: Buffer[] = [];
    const service = new ServerCloudDelivery(async (_user, _input, file) => {
      sent.push(file.bytes);
      return { status: "delivered", channels: [] };
    });
    const job = input(source);
    expect(await service.deliver(owner, job)).toMatchObject({
      state: "completed",
      outcome: { ok: false, error: { code: "SOURCE_REFUSED" } },
      stages: [],
    });
    expect(sent).toEqual([]);
  });
});
