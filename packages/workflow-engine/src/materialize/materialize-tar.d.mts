import type { MaterializeTextFile } from "@mcp-moira/shared/communication-owner-protocol";

export function renderMaterializeTar(
  files: MaterializeTextFile[],
  options?: { signal?: AbortSignal },
): Promise<AsyncIterable<Uint8Array> & { close(): Promise<void>; settled: Promise<void> }>;
