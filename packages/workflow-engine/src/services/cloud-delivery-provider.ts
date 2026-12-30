import type {
  CommunicationOwnerReceipt,
  CommunicationOwnerSubmit,
} from "@mcp-moira/shared/communication-owner-protocol";

type Delivery = Extract<CommunicationOwnerSubmit, { action: "deliver" }>;
export type CloudDeliveryInput = Omit<Delivery, "source" | "expectedScope"> & {
  source: Extract<Delivery["source"], { type: "native" | "inline" | "progress" }>;
};
export type CloudDeliveryStage = NonNullable<CommunicationOwnerReceipt["stages"]>[number];
export type CloudDeliveryStatus =
  "delivered" | "partial" | "all_failed" | "unconfirmed" | "no_configured_channels";
export type CloudDeliveryReceipt = {
  requestId: string;
  state: "completed" | "unconfirmed" | "absent";
  stages?: CloudDeliveryStage[];
  outcome?:
    | { ok: true; result: { status: CloudDeliveryStatus; channels: CloudDeliveryStage[] } }
    | { ok: false; error: { code: string; message: string } };
};
export type CloudDeliverySelection = { query?: string; cursor?: string; kind?: string };
export interface CloudDelivery {
  deliver(
    userId: string,
    input: CloudDeliveryInput,
    signal?: AbortSignal,
  ): Promise<CloudDeliveryReceipt>;
  collect(userId: string, requestId: string): Promise<CloudDeliveryReceipt>;
  find(
    userId: string,
    selection?: CloudDeliverySelection,
  ): Promise<{
    operations: Array<{
      requestId: string;
      kind: "delivery";
      description: string;
      state: CloudDeliveryReceipt["state"];
      createdAt: number;
    }>;
    nextCursor?: string;
  }>;
}

let active: CloudDelivery | undefined;
export function configuredCloudDelivery(): CloudDelivery | undefined {
  return active;
}
export function getActiveCloudDelivery(): CloudDelivery {
  if (!active) throw new Error("Cloud delivery is not initialized");
  return active;
}
export function setActiveCloudDelivery(service: CloudDelivery): void {
  active = service;
}
