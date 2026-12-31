import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import {
  communicationFileMetadataSchema,
  CLOUD_ATTACHMENT_TIMEOUT_MS,
  type CommunicationVendorResult,
} from "@mcp-moira/shared/communication-owner-protocol";
import type {
  CloudDeliveryInput,
  CloudDeliveryStage,
  CloudDeliveryStatus,
} from "@mcp-moira/workflow-engine";
import { binaryControlsSchema } from "@mcp-moira/workflow-engine/extensions/contract";
import { CommunicationVendorTransport } from "./communication-owner-transport.js";

type RecordStage = (stage: CloudDeliveryStage) => Promise<void>;

/** The authenticated caller owns the source and journal. Only the vendor transport handles secrets. */
export async function dispatchCloudAttachment(
  userId: string,
  input: CloudDeliveryInput,
  file: { fileName: string; mimeType: string; bytes: Buffer },
  beforeStage: RecordStage,
  afterStage: RecordStage,
  signal: AbortSignal = AbortSignal.timeout(CLOUD_ATTACHMENT_TIMEOUT_MS),
  transport: CommunicationVendorTransport,
): Promise<{ status: CloudDeliveryStatus; channels: CloudDeliveryStage[] }> {
  const metadata = communicationFileMetadataSchema.parse({
    fileName: file.fileName,
    mimeType: file.mimeType,
    size: file.bytes.length,
  });
  let failed = false;
  const channels = await transport.channels(
    userId,
    input,
    () => {
      failed = true;
    },
    signal,
  );
  const eligible = channels.filter((channel) => {
    const constraints = channel.constraints?.file?.[input.kind];
    return (
      channel.capabilities[input.kind] &&
      (!constraints?.mimeTypes || constraints.mimeTypes.includes(metadata.mimeType)) &&
      metadata.size >= (constraints?.minBytes ?? 0) &&
      metadata.size <= (constraints?.maxBytes ?? Infinity) &&
      input.text.length <= (channel.constraints?.text?.maxLength ?? Infinity)
    );
  });
  if (input.channelIds && eligible.length !== new Set(input.channelIds).size)
    throw new Error("Requested binary channel is unavailable");
  if (!eligible.length)
    return {
      status: failed || channels.length ? "all_failed" : "no_configured_channels",
      channels: [],
    };
  const stages: CloudDeliveryStage[] = [];
  for (const channel of eligible) {
    if (signal.aborted) {
      failed = true;
      break;
    }
    const channelId = channel.channelId;
    const followup =
      channel.provider === "telegram" &&
      input.text.length > (channel.constraints?.caption?.maxLength ?? Infinity);
    const used = new Set<string | undefined>();
    let journalFailure: { error: unknown } | undefined;
    const send = async (
      operationId?: string,
      controls?: Record<string, unknown>,
      stageSignal = signal,
    ): Promise<CommunicationVendorResult> => {
      if (
        used.has(operationId) ||
        (operationId !== undefined && !channel.operations.includes(operationId))
      )
        throw new Error("Invalid binary operation");
      used.add(operationId);
      const textStage = channel.provider === "telegram" && operationId === "send_message";
      const stage = { channelId, ...(operationId ? { operationId } : {}) };
      stageSignal.throwIfAborted();
      try {
        await beforeStage({ ...stage, status: "accepted" });
      } catch (error) {
        journalFailure = { error };
        throw error;
      }
      const result = await transport.sendVendor(
        userId,
        {
          ...stage,
          requestId: input.requestId,
          authorityDigest: channel.authorityDigest,
          bundleDigest: channel.bundleDigest,
          kind: input.kind,
          text: followup && !textStage ? "" : input.text,
          format: input.format,
          silent: input.silent,
          workflowFrame: input.workflowFrame,
          controls: controls ? binaryControlsSchema.parse(controls) : undefined,
          file: { ...metadata, size: textStage ? 0 : metadata.size },
        },
        Readable.from(textStage ? [] : [file.bytes]),
        stageSignal,
      );
      const outcome = { ...stage, status: result.status, result };
      try {
        await afterStage(outcome);
      } catch (error) {
        journalFailure = { error };
        throw error;
      }
      stages.push(outcome);
      return result;
    };
    try {
      if (channel.provider === "telegram") {
        const result = await send();
        if (result.status === "delivered" && followup) await send("send_message");
      } else {
        const current = await transport.channel(userId, channelId, signal);
        if (
          current.kind !== "extension" ||
          !channel.bundleDigest ||
          current.public.authorityDigest !== channel.authorityDigest
        )
          throw new Error("Binary channel changed");
        await transport.frame(userId, input.workflowFrame);
        await current.adapter.deliverBinary(
          {
            channelId,
            digest: channel.bundleDigest,
            settings: channel.settings ?? {},
            message: { text: input.text, format: input.format, silent: input.silent },
            metadata: {
              kind: input.kind,
              filename: metadata.fileName,
              mimeType: metadata.mimeType,
              size: metadata.size,
              sha256: createHash("sha256").update(file.bytes).digest("hex"),
            },
          },
          file.bytes,
          send,
          signal,
        );
        if (!used.size) throw new Error("Binary handler did not dispatch an operation");
      }
    } catch (error) {
      if (journalFailure) throw journalFailure.error;
      failed = true;
    }
  }
  const delivered = stages.some((stage) => stage.status === "delivered");
  failed ||= stages.some((stage) => stage.status === "refused");
  const status = stages.some((stage) => stage.status === "unconfirmed")
    ? "unconfirmed"
    : delivered
      ? failed
        ? "partial"
        : "delivered"
      : "all_failed";
  return { status, channels: stages };
}

export function cloudDispatcher(transport: CommunicationVendorTransport) {
  return (
    userId: string,
    input: CloudDeliveryInput,
    file: Parameters<typeof dispatchCloudAttachment>[2],
    beforeStage: RecordStage,
    afterStage: RecordStage,
    signal: AbortSignal,
  ) => dispatchCloudAttachment(userId, input, file, beforeStage, afterStage, signal, transport);
}
