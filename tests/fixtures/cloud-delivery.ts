import type {
  CloudDelivery,
  CloudDeliveryInput,
  CloudDeliveryReceipt,
} from "@mcp-moira/workflow-engine";

/** Records the workflow's server delivery request while leaving the channel provider under test control. */
export function cloudDeliveryFixture(
  observe?: (
    input: CloudDeliveryInput,
  ) => void | CloudDeliveryReceipt | Promise<void | CloudDeliveryReceipt>,
) {
  const submitted: CloudDeliveryInput[] = [];
  const delivery: Pick<CloudDelivery, "deliver"> = {
    async deliver(_userId, input): Promise<CloudDeliveryReceipt> {
      submitted.push(input);
      const observed = await observe?.(input);
      if (observed) return observed;
      return {
        requestId: input.requestId,
        state: "completed",
        outcome: {
          ok: true,
          result: {
            status: "delivered",
            channels: [{ channelId: "telegram", status: "delivered" }],
          },
        },
      };
    },
  };
  return { delivery, submitted };
}
