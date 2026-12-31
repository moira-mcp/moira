import { installedWorkflowRegistrations } from "@mcp-moira/workflow-engine";
import { createMoiraContainer } from "./application.js";
import { installedAdapters } from "./core/tool-context.js";

/** The MCP process owns this instance and closes it on shutdown. Resolve only after boot. */
export const installation = createMoiraContainer(installedWorkflowRegistrations).registerFactory(
  "adapters",
  installedAdapters,
);
