import { encodeReference } from "@mcp-moira/shared/workspace-references";
import type {
  CloudDelivery,
  CloudDeliveryInput,
  CloudDeliveryReceipt,
} from "./user-communication-provider.js";

/** Once submission starts, only an original receipt can establish that no provider received the message. */
export async function deliverNotificationAttachment(
  delivery: Pick<CloudDelivery, "deliver"> | null,
  userId: string,
  input: CloudDeliveryInput,
) {
  // A missing provider cannot have received the request. The caller can still send plain text.
  if (!delivery) throw new Error("attachment_unavailable");
  const operation = encodeReference("cloud-delivery", { requestId: input.requestId });
  let receipt: CloudDeliveryReceipt;
  try {
    receipt = await delivery.deliver(userId, input);
  } catch {
    return { operation, status: "unconfirmed" as const, stages: [] };
  }
  const result = receipt.outcome?.ok ? receipt.outcome.result : undefined;
  const stages = result?.channels ?? receipt.stages ?? [];
  if (
    receipt.state !== "completed" ||
    !receipt.outcome ||
    result?.status === "unconfirmed" ||
    stages.some((stage) => stage.status === "accepted" || stage.status === "unconfirmed")
  ) {
    return { operation, status: "unconfirmed" as const, stages };
  }
  if (result?.status === "delivered" || result?.status === "partial")
    return { operation, status: result.status, stages };
  if (stages.some((stage) => stage.status === "delivered"))
    return { operation, status: "partial" as const, stages };
  if (result?.status === "no_configured_channels")
    return { operation, status: result.status, stages };
  if (
    result?.status === "all_failed" ||
    (receipt.outcome.ok === false &&
      ["SOURCE_REFUSED", "COMMUNICATION_DELIVERY_REFUSED"].includes(receipt.outcome.error.code))
  ) {
    return { operation, status: "refused" as const, stages };
  }
  return { operation, status: "unconfirmed" as const, stages };
}
