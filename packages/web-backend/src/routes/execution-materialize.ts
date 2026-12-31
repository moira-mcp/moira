import { Router, type Response } from "express";
import { buffer } from "node:stream/consumers";
import { Readable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import {
  communicationOwnerReceiptSchema,
  createLogger,
  materializeDownloadsTotal,
  parseCommunicationOwnerReference,
  TokenManager,
  ValidationError,
} from "@mcp-moira/shared";
import {
  authorizeMaterializeDelivery,
  CommunicationChannelOwnerUnavailableError,
  type WorkflowRuntime,
  type CommunicationFileOwner,
  type MaterializeDenialReason,
  type MaterializeExecutionSource,
  type MaterializeGrantStore,
} from "@mcp-moira/workflow-engine";
import { renderMaterializeTar } from "@mcp-moira/workflow-engine/materialize-tar";

type ArchiveGrantStore = MaterializeGrantStore &
  Pick<TokenManager, "getMaterializeArchive" | "freezeMaterializeArchive">;

const logger = createLogger({ component: "MaterializeDownload" });

function denyMaterialize(res: Response, reason: MaterializeDenialReason): void {
  materializeDownloadsTotal.inc({ outcome: "denied", reason });
  logger.warn("Materialize download denied", { reason });
  res.status(401).json({ error: "Invalid or expired materialize token" });
}

type LegacyArchive = Extract<
  NonNullable<ReturnType<TokenManager["getMaterializeArchive"]>>,
  { requestId: string }
>;

/** Collect the original operation for grants assigned before server-side archiving. */
async function openLegacyArchive(
  owner: CommunicationFileOwner | undefined,
  archive: LegacyArchive,
  userId: string,
  res: Response,
) {
  if (!owner) throw new CommunicationChannelOwnerUnavailableError();
  const receipt = await owner.collect(userId, archive.requestId, {
    deviceId: archive.owner.deviceId,
  });
  const result = communicationOwnerReceiptSchema.parse({
    requestId: receipt.requestId,
    state: receipt.state,
    stages: receipt.stages,
    outcome: receipt.outcome,
  });
  if (result.requestId !== archive.requestId)
    throw new Error("Owner returned a different archive operation");
  if (result.state !== "completed" || !result.outcome) {
    res.status(409).json({
      error:
        "The original archive publication is unconfirmed. Reuse this grant to collect it; request a fresh current-step presentation for an explicit retry.",
      code: "COMMUNICATION_OUTCOME_UNCONFIRMED",
      request_id: archive.requestId,
    });
    return null;
  }
  if (!result.outcome.ok) {
    res.status(422).json({
      error: "The owner refused the archive source.",
      code: result.outcome.error.code,
      request_id: archive.requestId,
    });
    return null;
  }
  const file = result.outcome.result.file;
  const reference = parseCommunicationOwnerReference(file.referenceId);
  if (
    reference.kind !== "controller" ||
    reference.id !== archive.owner.deviceId ||
    file.fileName !== "materialize.tar" ||
    file.mimeType !== "application/x-tar"
  )
    throw new Error("Owner returned an invalid archive publication");
  const opened = await owner.openPublication(userId, file.referenceId);
  return { body: opened.body, size: file.size };
}

type ArchiveSource = {
  tokens: ArchiveGrantStore;
  repository: MaterializeExecutionSource;
  fileOwner?: CommunicationFileOwner;
  materialize: WorkflowRuntime["materialize"];
};

export function createExecutionMaterializeRoutes(source: () => ArchiveSource): Router {
  const router = Router();
  router.get("/materialize/:token", async (req, res, next) => {
    const token = req.params.token;
    try {
      const { tokens, repository, fileOwner, materialize } = source();
      const authorized = await authorizeMaterializeDelivery(token, tokens, repository);
      if (!authorized.authorized) {
        denyMaterialize(res, authorized.reason);
        return;
      }
      let archive = tokens.getMaterializeArchive(token);
      if (!archive) {
        const delivery = await materialize(token);
        if (!delivery.authorized) {
          denyMaterialize(res, delivery.reason);
          return;
        }
        const bytes = await buffer(await renderMaterializeTar(delivery.files));
        archive = await TokenManager.write(tokens, () =>
          tokens.freezeMaterializeArchive(
            token,
            authorized.executionId,
            authorized.nodeId,
            authorized.userId,
            authorized.contextRevision,
            bytes,
          ),
        );
        if (!archive) {
          denyMaterialize(res, "authorization_lost");
          return;
        }
      }
      const opened =
        "bytes" in archive
          ? { body: [archive.bytes], size: archive.bytes.length }
          : await openLegacyArchive(fileOwner, archive, authorized.userId, res);
      if (!opened) return;
      const stream = Readable.from(opened.body);
      const settled = finished(stream).catch(() => undefined);
      try {
        const current = await authorizeMaterializeDelivery(token, tokens, repository);
        if (!current.authorized || current.contextRevision !== authorized.contextRevision) {
          denyMaterialize(res, "authorization_lost");
          return;
        }
        res.setHeader("Content-Type", "application/x-tar");
        res.setHeader("Content-Length", opened.size);
        res.setHeader("Content-Disposition", 'attachment; filename="materialize.tar"');
        res.setHeader("Cache-Control", "no-store");
        await pipeline(stream, res);
        materializeDownloadsTotal.inc({ outcome: "success", reason: "authorized" });
      } finally {
        stream.destroy();
        await settled;
      }
    } catch (error) {
      if (error instanceof ValidationError) {
        materializeDownloadsTotal.inc({ outcome: "failed", reason: "archive_invalid" });
        res.status(400).json({ error: "Materialize archive could not be generated" });
        return;
      }
      next(error);
    }
  });
  return router;
}
