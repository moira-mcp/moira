import { z } from "zod";
import { binaryControlsSchema } from "./binary-transport.js";
import { communicationVendorResultSchema } from "@mcp-moira/shared/communication-owner-protocol";

export const binaryInvocationSchema = z
  .object({
    channelId: z.string().min(1),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    message: z
      .object({
        text: z.string(),
        format: z.enum(["plain", "markdown", "html"]).optional(),
        silent: z.boolean().optional(),
      })
      .strict(),
    metadata: z
      .object({
        kind: z.enum(["image", "document"]),
        filename: z.string().min(1),
        mimeType: z.string().min(1),
        size: z.number().int().nonnegative().safe(),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict(),
    settings: z.record(z.string(), z.unknown()),
  })
  .strict();
export type BinaryInvocation = z.infer<typeof binaryInvocationSchema>;
export const binaryEventSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("send"),
      id: z.string().uuid(),
      operationId: z.string().min(1),
      controls: binaryControlsSchema,
    })
    .strict(),
  z.object({ type: z.literal("end"), ok: z.boolean() }).strict(),
]);
export const binaryAckSchema = communicationVendorResultSchema;
export type BinarySend = (
  operation: string,
  controls: z.infer<typeof binaryControlsSchema>,
  signal: AbortSignal,
) => Promise<z.infer<typeof binaryAckSchema>>;
