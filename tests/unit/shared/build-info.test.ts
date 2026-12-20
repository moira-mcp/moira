import { afterEach, beforeEach, expect, test } from "@jest/globals";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  formatBuildDescription,
  readBuildInfo,
} from "../../../packages/shared/src/config/build-info.js";

const commit = "a01b".repeat(10);
const stamp = "2026-07-18T10:01:22Z";
let root: URL;

beforeEach(() => {
  root = pathToFileURL(mkdtempSync(join(tmpdir(), "moira-version-")) + sep);
  writeFileSync(new URL("package.json", root), '{"version":"0.3.5"}');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function build(...lines: string[]) {
  writeFileSync(new URL("BUILD_INFO", root), lines.join("\n"));
  return readBuildInfo(root);
}

test("a release and a rebuild can share a package and commit but have different build times", () => {
  const released = build("release: 11.2.3", "commit: " + commit, "build_time: " + stamp);
  expect(released).toEqual({
    version: "11.2.3",
    release: "11.2.3",
    packageVersion: "0.3.5",
    commit,
    buildTime: "2026-07-18T10:01:22.000Z",
    dirty: false,
  });
  const rebuilt = build(
    "commit: " + commit,
    "build_time: 2026-07-19T11:02:33.060Z",
    "operator_commit: " + "b".repeat(40),
    "operator_build_time: " + stamp,
    "configuration: /private/config",
    "build_id: internal",
  );
  expect(rebuilt).toEqual({
    ...released,
    version: "0.3.5",
    release: null,
    buildTime: "2026-07-19T11:02:33.060Z",
  });
  expect(formatBuildDescription(rebuilt)).toContain("release unknown");
});

test("a modified tree retains its source revision without claiming a clean release", () => {
  const info = build(
    "release: 1.0.0",
    "commit: " + commit + "-dirty-1234567890abcdef",
    "build_time: " + stamp,
  );
  expect(info).toMatchObject({ dirty: true, commit, release: null, version: "0.3.5" });
  expect(formatBuildDescription(info)).toContain(commit + " (modified)");
});

test("missing, malformed or ambiguous metadata cannot publish an arbitrary value", () => {
  const local = readBuildInfo(root);
  expect(local).toEqual({
    version: "0.3.5",
    packageVersion: "0.3.5",
    release: null,
    commit: null,
    dirty: null,
    buildTime: null,
  });
  expect(build("commit: /private", "release: 2.0.0", "build_time: 2026-02-30T12:00:00Z")).toEqual(
    local,
  );
  expect(build("commit: " + commit, "commit: 1234567", "release: 2.0.0")).toEqual(local);
  const valid = ["commit: " + commit, "build_time: " + stamp];
  expect(build(...valid, "release: 2.0.0", "release: 3.0.0").release).toBeNull();
  expect(build(...valid, "release: 2.0.0+operator-secret").release).toBeNull();
  expect(build("commit: " + commit, "release: 2.0.0").release).toBeNull();
  writeFileSync(new URL("package.json", root), "broken");
  expect(build("commit: unknown")).toEqual({ ...local, version: "0.0.0", packageVersion: null });
});
