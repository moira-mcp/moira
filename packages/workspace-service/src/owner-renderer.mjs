import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
import process from "node:process";
export { renderMaterializeTar as renderOwnerMaterialize } from "../../workflow-engine/src/materialize/materialize-tar.mjs";

/** Loaded as a private release asset, before importing the native rasterizer. */
export async function renderOwnerProgress(descriptor, { signal, cacheRoot } = {}) {
  signal?.throwIfAborted();
  const root = dirname(fileURLToPath(import.meta.url));
  process.env.FONTCONFIG_FILE = join(root, "fonts", "fonts.conf");
  if (cacheRoot) {
    await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
    process.env.XDG_CACHE_HOME = cacheRoot;
  }
  if (
    !descriptor ||
    !["steps", "map"].includes(descriptor.kind) ||
    !Array.isArray(descriptor.graph?.nodes) ||
    typeof descriptor.run?.executionId !== "string"
  )
    throw Object.assign(new Error("Invalid progress descriptor"), {
      publicCode: "PROGRESS_DESCRIPTOR_INVALID",
      status: 400,
    });
  const rendered =
    descriptor.kind === "steps"
      ? await (
          await import("../../workflow-engine/src/utils/execution-progress-steps.ts")
        ).renderExecutionProgressStepsImage(
          descriptor.graph,
          descriptor.run,
          descriptor.renderContext,
        )
      : await (
          await import("../../workflow-engine/src/utils/execution-progress-image.ts")
        ).renderExecutionProgressImage(
          descriptor.graph,
          descriptor.run,
          descriptor.options,
          descriptor.statistics,
          descriptor.renderContext,
        );
  signal?.throwIfAborted();
  if (!rendered)
    throw Object.assign(new Error("Progress is unavailable"), {
      publicCode: "PROGRESS_UNAVAILABLE",
      status: 409,
    });
  return rendered.buffer;
}
