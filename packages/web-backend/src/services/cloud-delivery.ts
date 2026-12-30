import { createHash } from "node:crypto";
import { getSqliteInstance } from "@mcp-moira/shared/database/connection";
import { withSqliteWrite } from "@mcp-moira/shared/database/sqlite-write";
import { canonicalJson } from "@mcp-moira/shared/canonical-json";
import {
  CLOUD_ATTACHMENT_MAX_BYTES,
  CLOUD_ATTACHMENT_TIMEOUT_MS,
  communicationOwnerSubmitSchema,
  communicationFileMetadataSchema,
} from "@mcp-moira/shared/communication-owner-protocol";
import { WORKSPACE_REQUEST_ID_PATTERN } from "@mcp-moira/shared/workspace-request-id";
import {
  renderExecutionProgressStepsImage,
  type CloudDelivery,
  type CloudDeliveryInput,
  type CloudDeliveryReceipt,
  type CloudDeliverySelection,
  type CloudDeliveryStage,
  type WorkflowExecution,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import {
  nativeFileBytes,
  nativeFileIdentity,
  type NativeFileOpener,
} from "../../../workspace-service/src/native-source.mjs";
import type { cloudDispatcher } from "./cloud-attachment-dispatch.js";

// Each worker buffers whole files. Keep at most two captures live through vendor completion,
// reserving at most one for the same account, across all service instances in this process.
const MAX_ACTIVE_CLOUD_DELIVERIES = 2;
const NATIVE_BODY_IDLE_MS = 5 * 60_000;
const activeUsers = new Set<string>();

function failure(
  requestId: string,
  code: string,
  message: string,
  uncertain = false,
): CloudDeliveryReceipt {
  return {
    requestId,
    state: uncertain ? "unconfirmed" : "completed",
    outcome: { ok: false, error: { code, message } },
  };
}

function identity(input: CloudDeliveryInput) {
  const { source } = input;
  const stable =
    source.type === "native"
      ? { type: source.type, file: nativeFileIdentity(source.file) }
      : source.type === "inline"
        ? { ...source, data: createHash("sha256").update(source.data).digest("hex") }
        : source;
  return createHash("sha256")
    .update(canonicalJson({ ...input, source: stable }))
    .digest("hex");
}

function description(input: CloudDeliveryInput) {
  const source = input.source;
  const name =
    source.type === "native"
      ? source.file.fileName
      : source.type === "inline"
        ? source.fileName
        : "workflow-progress.png";
  const safe =
    name &&
    name.length <= 255 &&
    !Array.from(name).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) &&
    communicationFileMetadataSchema.shape.fileName.safeParse(name).success;
  return `Deliver ${input.kind}${safe ? ": " + name : ""}`;
}

function checkSize(bytes: number) {
  if (bytes > CLOUD_ATTACHMENT_MAX_BYTES) throw new Error("Attachment exceeds capture limit");
}

async function capture(
  userId: string,
  source: CloudDeliveryInput["source"],
  signal?: AbortSignal,
  opener?: NativeFileOpener,
) {
  signal?.throwIfAborted();
  if (source.type === "inline") {
    if (
      source.data.length % 4 ||
      source.data.length > 4 * Math.ceil(CLOUD_ATTACHMENT_MAX_BYTES / 3)
    )
      throw new Error("Invalid inline attachment");
    const bytes = Buffer.from(source.data, "base64");
    checkSize(bytes.length);
    if (bytes.toString("base64") !== source.data) throw new Error("Invalid inline attachment");
    return { fileName: source.fileName, mimeType: source.mimeType, bytes };
  }
  if (source.type === "progress") {
    const { descriptor } = source;
    if (
      descriptor.kind !== "steps" ||
      descriptor.run.userId !== userId ||
      descriptor.graph.id !== descriptor.run.workflowId
    )
      throw new Error("Invalid notification progress source");
    const png = await renderExecutionProgressStepsImage(
      descriptor.graph as unknown as WorkflowGraph,
      descriptor.run as unknown as WorkflowExecution,
      descriptor.renderContext,
    );
    if (!png) throw new Error("Progress unavailable");
    return { fileName: "workflow-progress.png", mimeType: png.mimeType, bytes: png.buffer };
  }
  const { file } = source;
  if (file.declaredSize !== undefined) checkSize(file.declaredSize);
  const idle = new AbortController();
  const opened = await nativeFileBytes(file, {
    sourceOpener: opener,
    signal: signal ? AbortSignal.any([signal, idle.signal]) : idle.signal,
  });
  // Header/redirect admission has its own bounds. A body can take longer than the idle
  // interval provided bytes keep arriving; an idle transfer must eventually give up its slot.
  const idleTimer = setTimeout(() => idle.abort(), NATIVE_BODY_IDLE_MS).unref();
  try {
    if (opened.contentLength !== null) checkSize(opened.contentLength);
    const mimeType = file.mimeType?.toLowerCase() ?? opened.mimeType;
    if (
      file.mimeType &&
      opened.mimeType !== "application/octet-stream" &&
      opened.mimeType.toLowerCase() !== mimeType
    )
      throw new Error("Native file media type mismatch");
    const fileName = file.fileName ?? "attachment";
    communicationFileMetadataSchema.parse({ fileName, mimeType, size: opened.contentLength ?? 0 });
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of opened.body) {
      if (chunk.byteLength) idleTimer.refresh();
      length += chunk.byteLength;
      checkSize(length);
      chunks.push(Buffer.from(chunk));
    }
    return { fileName, mimeType, bytes: Buffer.concat(chunks, length) };
  } finally {
    clearTimeout(idleTimer);
    await opened.close();
  }
}

interface Row {
  inputDigest: string;
  receipt: string;
}

/** The process that inserts the original is the only one authorized to capture and dispatch it. */
export class ServerCloudDelivery implements CloudDelivery {
  constructor(
    private readonly dispatch: ReturnType<typeof cloudDispatcher>,
    private readonly sourceOpener?: NativeFileOpener,
    private readonly sqlite = getSqliteInstance(),
  ) {}
  private row(userId: string, requestId: string) {
    return this.sqlite
      .prepare("SELECT inputDigest, receipt FROM cloudDelivery WHERE userId = ? AND requestId = ?")
      .get(userId, requestId) as Row | undefined;
  }
  async collect(userId: string, requestId: string): Promise<CloudDeliveryReceipt> {
    const row = this.row(userId, requestId);
    return row ? JSON.parse(row.receipt) : { requestId, state: "absent" };
  }
  async find(
    userId: string,
    selection: CloudDeliverySelection = {},
  ): ReturnType<CloudDelivery["find"]> {
    if (selection.cursor && !WORKSPACE_REQUEST_ID_PATTERN.test(selection.cursor))
      throw new Error("Invalid cloud delivery cursor");
    if (selection.kind && selection.kind !== "delivery") return { operations: [] };
    const rows = this.sqlite
      .prepare(
        `SELECT requestId, createdAt, description, json_extract(receipt, '$.state') AS state
      FROM cloudDelivery WHERE userId = ? AND requestId > ? AND instr(moira_lower(description), ?) > 0
      ORDER BY requestId LIMIT 51`,
      )
      .all(userId, selection.cursor ?? "", selection.query?.toLowerCase() ?? "") as Array<{
      requestId: string;
      createdAt: number;
      description: string;
      state: CloudDeliveryReceipt["state"];
    }>;
    const operations = rows.slice(0, 50).map((row) => ({ ...row, kind: "delivery" as const }));
    return { operations, ...(rows.length > 50 ? { nextCursor: operations[49].requestId } : {}) };
  }
  async deliver(
    userId: string,
    input: CloudDeliveryInput,
    signal?: AbortSignal,
  ): Promise<CloudDeliveryReceipt> {
    const parsed = communicationOwnerSubmitSchema.parse(input);
    if (
      parsed.action !== "deliver" ||
      parsed.expectedScope ||
      (parsed.source.type !== "native" &&
        parsed.source.type !== "inline" &&
        parsed.source.type !== "progress")
    )
      throw new Error("Invalid server delivery source");
    input = { ...parsed, source: parsed.source };
    const { requestId } = input;
    const digest = identity(input);
    const pending = failure(
      requestId,
      "COMMUNICATION_OUTCOME_UNCONFIRMED",
      "Collect this original delivery to check its outcome.",
      true,
    );
    const existing = await withSqliteWrite(() => {
      const row = this.row(userId, requestId);
      if (row) return row;
      this.sqlite
        .prepare(
          "INSERT INTO cloudDelivery (userId, requestId, inputDigest, createdAt, description, receipt) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(userId, requestId, digest, Date.now(), description(input), JSON.stringify(pending));
      return null;
    }, this.sqlite);
    if (existing)
      return existing.inputDigest === digest
        ? JSON.parse(existing.receipt)
        : failure(
            requestId,
            "COMMUNICATION_REQUEST_CONFLICT",
            "The request identifies a different original delivery.",
            true,
          );
    const stages: CloudDeliveryStage[] = [];
    const save = async (result: CloudDeliveryReceipt) => {
      const receipt = { ...result, stages: [...stages] };
      const stored = JSON.stringify(receipt);
      await withSqliteWrite(() => {
        const updated = this.sqlite
          .prepare(
            "UPDATE cloudDelivery SET receipt = ? WHERE userId = ? AND requestId = ? AND inputDigest = ?",
          )
          .run(stored, userId, requestId, digest);
        if (!updated.changes) throw new Error("Delivery admission lost");
      }, this.sqlite);
      return receipt;
    };
    if (activeUsers.has(userId) || activeUsers.size >= MAX_ACTIVE_CLOUD_DELIVERIES)
      return save(
        failure(
          requestId,
          "COMMUNICATION_DELIVERY_REFUSED",
          "Attachment capacity is in use. Start a new delivery after an active delivery finishes.",
        ),
      );
    activeUsers.add(userId);
    try {
      let file;
      try {
        file = await capture(userId, input.source, signal, this.sourceOpener);
        signal?.throwIfAborted();
      } catch {
        return save(
          failure(
            requestId,
            "SOURCE_REFUSED",
            "The attachment could not be prepared for delivery.",
          ),
        );
      }

      const record = async (stage: CloudDeliveryStage) => {
        const index = stages.findIndex(
          (item) => item.channelId === stage.channelId && item.operationId === stage.operationId,
        );
        const safe = {
          channelId: stage.channelId,
          operationId: stage.operationId,
          status: stage.status,
          ...(stage.result ? { result: { status: stage.result.status } } : {}),
        };
        if (index < 0) stages.push(safe);
        else stages[index] = safe;
        await save(pending);
      };
      try {
        const deadline = AbortSignal.timeout(CLOUD_ATTACHMENT_TIMEOUT_MS);
        const dispatchSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
        const result = await this.dispatch(
          userId,
          input,
          file,
          async (stage) => {
            dispatchSignal.throwIfAborted();
            await record(stage);
            dispatchSignal.throwIfAborted();
          },
          record,
          dispatchSignal,
        );
        return await save({
          requestId,
          state:
            result.status === "unconfirmed" ||
            stages.some((s) => s.status === "accepted" || s.status === "unconfirmed")
              ? "unconfirmed"
              : "completed",
          outcome: { ok: true, result: { status: result.status, channels: stages } },
        });
      } catch {
        return save(
          stages.some((s) => s.status !== "refused")
            ? pending
            : failure(
                requestId,
                "COMMUNICATION_DELIVERY_REFUSED",
                "The attachment was refused before delivery.",
              ),
        );
      }
    } finally {
      activeUsers.delete(userId);
    }
  }
}
