import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { binaryAckSchema, binaryInvocationSchema } from "@mcp-moira/workflow-engine/extensions";
import {
  CLOUD_ATTACHMENT_MAX_BYTES,
  CLOUD_ATTACHMENT_TIMEOUT_MS,
  type CommunicationVendorResult,
} from "@mcp-moira/shared/communication-owner-protocol";
import {
  OWNER_STREAM_CONTENT_TYPE,
  readOwnerFrame,
} from "@mcp-moira/shared/http/owner-stream-frame";
import { deliverOwnerExtension } from "../../workspace-service/src/extension-owner.mjs";
import type { BinaryExtensionArtifact } from "./binary-artifact.js";

const MAX_CONTROL_BYTES = 1024 * 1024;
const MAX_ACTIVE_INVOCATIONS = 8;
const MAX_RESIDENT_BYTES = 4 * (CLOUD_ATTACHMENT_MAX_BYTES + MAX_CONTROL_BYTES + 4);

/** The original HTTP response carries handler callbacks. Each reply settles one pending send. */
export class BinaryChannelEndpoint {
  private readonly acknowledgements = new Map<
    string,
    (result: CommunicationVendorResult) => void
  >();
  private readonly active = new Map<AbortController, string>();
  private reservedBytes = 0;
  constructor(
    private readonly artifact: (channelId: string) => Promise<BinaryExtensionArtifact>,
    private readonly extensionByChannel: Map<string, string>,
    private readonly limit: number,
    private readonly timeoutMs = CLOUD_ATTACHMENT_TIMEOUT_MS,
  ) {}

  close() {
    for (const call of this.active.keys()) call.abort();
  }

  acknowledge(id: string, raw: unknown) {
    const resolve = this.acknowledgements.get(id);
    if (!resolve) return false;
    resolve(binaryAckSchema.parse(raw));
    return true;
  }

  async run(request: IncomingMessage, response: ServerResponse, channelId: string) {
    const length = Number(request.headers["content-length"]);
    const extension = this.extensionByChannel.get(channelId);
    if (
      !extension ||
      request.headers["content-type"] !== OWNER_STREAM_CONTENT_TYPE ||
      !Number.isSafeInteger(length) ||
      length < 4 ||
      length > CLOUD_ATTACHMENT_MAX_BYTES + 4 + MAX_CONTROL_BYTES
    ) {
      response.writeHead(400, { connection: "close" }).end();
      return;
    }
    if (
      this.active.size >= MAX_ACTIVE_INVOCATIONS ||
      this.reservedBytes + length > MAX_RESIDENT_BYTES ||
      [...this.active.values()].filter((name) => name === extension).length >= this.limit
    ) {
      response.writeHead(429, { connection: "close" }).end();
      return;
    }
    const controller = new AbortController();
    this.active.set(controller, extension);
    this.reservedBytes += length;
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    timeout.unref();
    response.once("close", () => controller.abort());
    controller.signal.addEventListener(
      "abort",
      () => {
        if (!request.readableEnded) request.destroy();
      },
      { once: true },
    );
    try {
      const { control, body, prefixLength } = await readOwnerFrame(request, MAX_CONTROL_BYTES);
      const input = binaryInvocationSchema.parse(control);
      if (
        input.channelId !== channelId ||
        input.metadata.size > CLOUD_ATTACHMENT_MAX_BYTES ||
        length !== prefixLength + input.metadata.size
      )
        throw new Error("Invalid binary frame");
      const bytes = Buffer.alloc(input.metadata.size);
      let offset = 0;
      for await (const chunk of body) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      if (
        offset !== bytes.length ||
        createHash("sha256").update(bytes).digest("hex") !== input.metadata.sha256
      )
        throw new Error("Binary source mismatch");
      const artifact = await this.artifact(input.channelId);
      if (artifact.digest !== input.digest) throw new Error("Binary channel changed");
      controller.signal.throwIfAborted();
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.flushHeaders();
      await deliverOwnerExtension({
        artifact,
        directory: join(tmpdir(), "moira-runner-binary-" + process.getuid?.()),
        handlerHost: fileURLToPath(new URL("./binary-handler-host.mjs", import.meta.url)),
        helperPath: fileURLToPath(
          new URL("../../local/dist/process-group-helper", import.meta.url),
        ),
        channelId: input.channelId,
        message: input.message,
        settings: input.settings,
        signal: controller.signal,
        source: {
          metadata: input.metadata,
          open: async () => ({
            stream: Readable.from([bytes]),
            close: async () => {},
            settled: Promise.resolve(),
          }),
        },
        send: async (operationId, controls, signal) => {
          const id = randomUUID();
          let abort: () => void = () => {};
          try {
            const result = await new Promise<CommunicationVendorResult>((resolve, reject) => {
              abort = () => reject(new Error("Binary callback cancelled"));
              signal.throwIfAborted();
              signal.addEventListener("abort", abort, { once: true });
              this.acknowledgements.set(id, resolve);
              response.write(JSON.stringify({ type: "send", id, operationId, controls }) + "\n");
            });
            if (result.status !== "delivered")
              throw new Error("Binary transport did not confirm delivery");
            return result;
          } finally {
            this.acknowledgements.delete(id);
            signal.removeEventListener("abort", abort);
          }
        },
      });
      response.end(JSON.stringify({ type: "end", ok: true }) + "\n");
    } catch {
      if (!response.headersSent) response.writeHead(422, { connection: "close" });
      response.end(JSON.stringify({ type: "end", ok: false }) + "\n");
    } finally {
      clearTimeout(timeout);
      controller.abort();
      this.active.delete(controller);
      this.reservedBytes -= length;
    }
  }
}
