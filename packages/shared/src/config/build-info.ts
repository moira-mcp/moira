import { readFileSync } from "node:fs";
import { isValidSemver } from "../utils/version-utils.js";

/** Public application metadata. Operational fields in BUILD_INFO stay local. */
export interface BuildInfo {
  /** Diagnostic version required by existing clients, including MCP initialize. */
  readonly version: string;
  readonly release: string | null;
  readonly packageVersion: string | null;
  readonly commit: string | null;
  readonly buildTime: string | null;
  readonly dirty: boolean | null;
}

function versionNumber(value: unknown): string | null {
  return typeof value === "string" && value.length <= 48 && isValidSemver(value) ? value : null;
}

function utcTime(value: string): string | null {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const iso = new Date(time).toISOString();
  return iso === value || iso === value.replace("Z", ".000Z") ? iso : null;
}

function readText(url: URL): string {
  try {
    return readFileSync(url, "utf8");
  } catch {
    // A source checkout or older image may lack optional diagnostic metadata.
    return "";
  }
}

/** Read both files from the same application root, independent of the launch directory. */
export function readBuildInfo(root: URL): BuildInfo {
  let packageVersion: string | null = null;
  try {
    packageVersion = versionNumber(JSON.parse(readText(new URL("package.json", root)))?.version);
  } catch {
    // A broken manifest cannot establish a package version.
  }

  const fields = new Map<string, string>();
  for (const line of readText(new URL("BUILD_INFO", root)).split(/\r?\n/)) {
    const match = /^(commit|build_time|release):[ \t]*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, value] = match;
    // Conflicting declarations cannot be resolved by file order.
    fields.set(key, fields.has(key) ? "" : value.trim());
  }
  const identity = /^([a-f0-9]{7,40}|[a-f0-9]{64})(-dirty-[a-f0-9]{16})?$/.exec(
    fields.get("commit") ?? "",
  );
  const commit = identity?.[1] ?? null;
  const dirty = identity ? Boolean(identity[2]) : null;
  const buildTime = utcTime(fields.get("build_time") ?? "");
  const release =
    commit && commit.length >= 40 && !dirty && buildTime
      ? versionNumber(fields.get("release"))
      : null;
  return {
    version: release ?? packageVersion ?? "0.0.0",
    release,
    packageVersion,
    commit,
    buildTime,
    dirty,
  };
}

let snapshot: BuildInfo | undefined;

export function getBuildInfo(): BuildInfo {
  return (snapshot ??= Object.freeze(readBuildInfo(new URL("../../../../", import.meta.url))));
}

/** MCP clients preserve the standard description field when parsing serverInfo. */
export function formatBuildDescription(info: BuildInfo): string {
  const source = info.release ? `release ${info.release}` : "release unknown";
  const revision = info.commit ? info.commit + (info.dirty ? " (modified)" : "") : "unknown";
  return `Moira workflow engine · ${source} · commit ${revision} · built ${info.buildTime ?? "unknown"}`;
}

export function getMcpServerVersion(): string {
  return getBuildInfo().version;
}

/** @deprecated The application reads its own diagnostic version at startup. */
export function setMcpServerVersion(_version: string): void {
  // Retained for callers using the original configuration API.
}
