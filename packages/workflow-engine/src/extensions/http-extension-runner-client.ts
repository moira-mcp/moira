/**
 * Moira's side of the boundary: an HTTP client for the extension runner service.
 *
 * Its whole job is to turn network reality into the four failure classes the node handler already
 * routes: a service that cannot be reached is `runner-unavailable`, a call that outlives its
 * deadline is `timeout`, a handler that failed is `handler-error`, and a result that does not match
 * its declared schema is `invalid-output`. Collapsing them would leave a workflow author unable to
 * tell "my extension is broken" from "the runner is not running".
 */

import {
  ExtensionInvocationError,
  type ExtensionFailureKind,
  type ExtensionInvocationRequest,
  type ExtensionInvocationResult,
  type ExtensionCommunicationChannelRequest,
  type IExtensionRunnerClient,
} from "./extension-runner-client.js";
import type { ExtensionManifest } from "./extension-contract.js";
import { EXTENSION_API_VERSION, EXTENSION_RUNNER_API_VERSION } from "./extension-contract.js";
import { fetchWork } from "@mcp-moira/shared/http/work-fetch";
import {
  OWNER_STREAM_CONTENT_TYPE,
  encodeOwnerFrame,
} from "@mcp-moira/shared/http/owner-stream-frame";
import {
  binaryEventSchema,
  type BinaryInvocation,
  type BinarySend,
} from "./binary-runner-protocol.js";
import { Readable } from "node:stream";
import { CLOUD_ATTACHMENT_TIMEOUT_MS } from "@mcp-moira/shared/communication-owner-protocol";

export interface HttpExtensionRunnerClientOptions {
  /** Base URL of the runner service, for example `http://moira-extension-runner:9110`. */
  baseUrl: string;
  /** Extra margin over the call deadline before the transport itself gives up. */
  transportGraceMs?: number;
  /**
   * Deadline for the requests that carry no deadline of their own — asking what the runner provides
   * and whether it is ready. Without one, a runner that accepts the connection and says nothing
   * would hold up whoever is waiting: at startup that is the server process itself, and "the runner
   * is silent" must cost an installation a warning, not its start.
   */
  metadataTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface RunnerFailureBody {
  ok: false;
  kind: ExtensionFailureKind;
  message: string;
}

interface RunnerSuccessBody {
  ok: true;
  output: Record<string, unknown>;
  artifacts?: Array<{ name: string; content: string }>;
}

export class HttpExtensionRunnerClient implements IExtensionRunnerClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: HttpExtensionRunnerClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** Declarations the runner currently provides, for filling the registry. */
  async listExtensions(): Promise<ExtensionManifest[]> {
    const response = await this.requestWithDeadline("/nodes");
    if (!response.ok) {
      throw new ExtensionInvocationError(
        "runner-unavailable",
        `the extension runner metadata endpoint answered with HTTP ${response.status}`,
      );
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw new ExtensionInvocationError(
        "runner-unavailable",
        `the extension runner metadata response is not JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new ExtensionInvocationError(
        "runner-unavailable",
        "the extension runner metadata response is not an object",
      );
    }
    const envelope = body as {
      apiVersion?: unknown;
      extensions?: unknown;
    };
    if (envelope.apiVersion !== EXTENSION_RUNNER_API_VERSION) {
      throw new ExtensionInvocationError(
        "runner-unavailable",
        `the extension runner metadata uses incompatible apiVersion '${String(envelope.apiVersion ?? "missing")}', expected '${EXTENSION_RUNNER_API_VERSION}'`,
      );
    }
    if (!Array.isArray(envelope.extensions)) {
      throw new ExtensionInvocationError(
        "runner-unavailable",
        "the extension runner metadata response has no extensions array",
      );
    }
    return envelope.extensions.map((extension) => ({
      ...(extension as Omit<ExtensionManifest, "apiVersion">),
      apiVersion: EXTENSION_API_VERSION,
    })) as ExtensionManifest[];
  }

  async health(): Promise<{ ready: boolean; body: unknown }> {
    const response = await this.requestWithDeadline("/health");
    const body = await response.json();
    return { ready: response.ok, body };
  }

  async binaryArtifact(
    channelId: string,
    signal?: AbortSignal,
  ): Promise<{ digest: string; bytes: Uint8Array }> {
    const path = `/channels/${encodeURIComponent(channelId)}/binary-artifact`;
    const response = signal
      ? await this.request(path, { method: "GET", signal, redirect: "error" })
      : await this.requestWithDeadline(path);
    const digest = response.headers.get("x-moira-artifact-digest");
    if (!response.ok || !digest || !/^[a-f0-9]{64}$/.test(digest))
      throw new ExtensionInvocationError(
        "invalid-input",
        "Installed extension has no portable binary artifact",
      );
    return { digest, bytes: new Uint8Array(await response.arrayBuffer()) };
  }

  async deliverBinary(
    input: BinaryInvocation,
    bytes: Buffer,
    send: BinarySend,
    callerSignal?: AbortSignal,
  ) {
    const abort = new AbortController();
    const signal = AbortSignal.any([
      abort.signal,
      callerSignal ?? AbortSignal.timeout(CLOUD_ATTACHMENT_TIMEOUT_MS),
    ]);
    const frame = encodeOwnerFrame(input, Readable.from([bytes]));
    try {
      const response = await this.request(
        "/channels/binary/" + encodeURIComponent(input.channelId),
        {
          method: "POST",
          headers: {
            "content-type": OWNER_STREAM_CONTENT_TYPE,
            "content-length": String(frame.prefixLength + bytes.length),
          },
          body: Readable.toWeb(Readable.from(frame.body)) as ReadableStream<Uint8Array>,
          duplex: "half",
          signal,
          redirect: "error",
        } as RequestInit & { duplex: "half" },
      );
      if (!response.ok || !response.body) throw new Error("Binary runner unavailable");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error("Binary runner disconnected");
        pending += value;
        let newline;
        while ((newline = pending.indexOf("\n")) >= 0) {
          if (newline > 64 * 1024) throw new Error("Invalid binary runner event");
          const event = binaryEventSchema.parse(JSON.parse(pending.slice(0, newline)));
          pending = pending.slice(newline + 1);
          if (event.type === "end") {
            if (!event.ok) throw new Error("Binary handler failed");
            return;
          }
          const result = await send(event.operationId, event.controls, signal);
          const ack = await this.request("/channels/binary/ack/" + event.id, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(result),
            signal,
            redirect: "error",
          });
          if (!ack.ok) throw new Error("Binary handler acknowledgement lost");
        }
        if (pending.length > 64 * 1024) throw new Error("Invalid binary runner event");
      }
    } finally {
      abort.abort();
    }
  }

  async invoke(request: ExtensionInvocationRequest): Promise<ExtensionInvocationResult> {
    // The transport waits a little longer than the call itself: the service is the one that owns
    // the deadline and kills the handler, and its typed timeout answer is more useful than a
    // transport abort that cannot say what happened on the other side.
    const grace = this.options.transportGraceMs ?? 5_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), request.timeoutMs + grace);

    let response: Response;
    try {
      response = await this.request("/invoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
    } catch (error) {
      const aborted = controller.signal.aborted;
      throw new ExtensionInvocationError(
        aborted ? "timeout" : "runner-unavailable",
        aborted
          ? `the runner did not answer within ${request.timeoutMs + grace} ms`
          : `the extension runner could not be reached: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new ExtensionInvocationError(
        "runner-unavailable",
        `the extension runner answered with HTTP ${response.status}`,
      );
    }

    const body = (await response.json()) as RunnerSuccessBody | RunnerFailureBody;
    if (body.ok) {
      const success = body as RunnerSuccessBody;
      return success.artifacts?.length
        ? { output: success.output, artifacts: success.artifacts }
        : { output: success.output };
    }

    // Read through an explicit type rather than relying on narrowing: this file is also compiled by
    // the frontend project, whose compiler options narrow the union less eagerly.
    const failure = body as RunnerFailureBody;
    throw new ExtensionInvocationError(failure.kind, failure.message);
  }

  async checkCommunicationChannel(
    channelId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.callCommunicationEndpoint(
      "/channels/check",
      { channelId, timeoutMs },
      timeoutMs,
      signal,
    );
  }

  async deliverCommunicationChannel(
    request: ExtensionCommunicationChannelRequest,
    signal?: AbortSignal,
  ): Promise<void> {
    if ("attachment" in request.message) {
      throw new ExtensionInvocationError(
        "invalid-input",
        "Binary delivery belongs to the original file owner",
      );
    }
    await this.callCommunicationEndpoint("/channels/deliver", request, undefined, signal);
  }

  private async callCommunicationEndpoint(
    pathname: string,
    body: unknown,
    timeoutMs: number | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      throw new ExtensionInvocationError("runner-unavailable", "communication call was cancelled");
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const grace = this.options.transportGraceMs ?? 5_000;
    const timer =
      timeoutMs === undefined ? undefined : setTimeout(() => controller.abort(), timeoutMs + grace);
    try {
      const response = await this.request(pathname, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new ExtensionInvocationError(
          "runner-unavailable",
          `the extension runner answered with HTTP ${response.status}`,
        );
      }
      const result = (await response.json()) as RunnerSuccessBody | RunnerFailureBody;
      if (result.ok) return;
      const failure = result as RunnerFailureBody;
      throw new ExtensionInvocationError(failure.kind, failure.message);
    } catch (error) {
      if (error instanceof ExtensionInvocationError) throw error;
      throw new ExtensionInvocationError(
        signal?.aborted
          ? "runner-unavailable"
          : controller.signal.aborted
            ? "timeout"
            : "runner-unavailable",
        signal?.aborted
          ? "communication call was cancelled"
          : controller.signal.aborted
            ? `the runner did not answer within the selected deadline`
            : `the extension runner could not be reached: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /** A GET with its own deadline, so a silent runner fails instead of waiting indefinitely. */
  private async requestWithDeadline(pathname: string): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.metadataTimeoutMs ?? 5_000);
    try {
      return await this.request(pathname, { method: "GET", signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new ExtensionInvocationError(
          "runner-unavailable",
          `the extension runner did not answer ${pathname} within ${this.options.metadataTimeoutMs ?? 5_000} ms`,
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async request(pathname: string, init: RequestInit): Promise<Response> {
    const url = new URL(pathname, this.options.baseUrl).toString();
    if (pathname === "/channels/deliver" || pathname.startsWith("/channels/binary/"))
      return fetchWork(url, init, this.fetchImpl);
    return this.fetchImpl(url, init);
  }
}
