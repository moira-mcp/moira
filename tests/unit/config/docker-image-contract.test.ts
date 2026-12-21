import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, test } from "@jest/globals";
import { parse } from "yaml";

describe("OSS image contract", () => {
  const dockerfile = readFileSync(resolve(process.cwd(), "config", "Dockerfile"), "utf8");
  const dockerignore = readFileSync(resolve(process.cwd(), ".dockerignore"), "utf8");
  const ci = readFileSync(resolve(process.cwd(), ".github", "workflows", "ci.yml"), "utf8");
  const e2e = readFileSync(resolve(process.cwd(), ".github", "workflows", "e2e.yml"), "utf8");
  const apiTestConfig = readFileSync(
    resolve(process.cwd(), "tests", "config", "jest.api.config.js"),
    "utf8",
  );
  const publish = readFileSync(
    resolve(process.cwd(), ".github", "workflows", "publish-image.yml"),
    "utf8",
  );
  const capture = parse(publish).jobs.build.steps.find(
    (step: { id?: string }) => step.id === "release",
  );
  const buildScript = readFileSync(
    resolve(process.cwd(), "scripts", "docker-build-and-run.sh"),
    "utf8",
  );
  const rootPackage = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8"));
  const docsPackage = JSON.parse(
    readFileSync(resolve(process.cwd(), "packages", "docs", "package.json"), "utf8"),
  );

  test("exports the canonical parameterized runtime target", () => {
    expect(dockerfile).toContain("FROM alpine:${ALPINE_VERSION} AS runtime");
    expect(dockerfile).toContain("ARG APP_BASE_PATH=/");
    expect(dockerfile).toContain("ARG MOIRA_HOST=localhost:8080");
    expect(dockerfile).toContain("ARG STATIC_ARTIFACTS_DOMAIN=static.localhost:8080");
    expect(dockerfile).toContain('ENTRYPOINT ["/app/scripts/container-entrypoint.sh"]');
  });

  test("uses one supported Node runtime across local, CI, docs, and Docker contracts", () => {
    expect(rootPackage.engines.node).toBe(">=24.0.0");
    expect(docsPackage.engines.node).toBe(">=24.0.0");
    expect(dockerfile).toContain("FROM node:24-alpine${ALPINE_VERSION} AS core");
    expect(ci.match(/node-version: "24"/g)).toHaveLength(4);
    expect(e2e.match(/node-version: "24"/g)).toHaveLength(1);
  });

  test("does not accept or embed a deployment environment file", () => {
    expect(dockerfile).not.toContain("ARG ENV_FILE");
    expect(dockerfile).not.toContain("COPY ${ENV_FILE}");
    expect(dockerfile).toContain("COPY .env.example .env");
    expect(dockerfile).toContain("configuration: runtime-env");
  });

  test("excludes local env files and transfers selected runtime/release metadata", () => {
    expect(dockerignore).toContain(".env.*");
    expect(dockerignore).toContain("!.env.example");
    expect(ci).toContain("--env-file .env.ci");
    expect(e2e).toContain("--env-file .env.ci");
    expect(publish).toContain("GIT_COMMIT=${{ github.sha }}");
    expect(publish).toContain("id: build-time");
    expect(publish).toContain("date -u +%Y-%m-%dT%H:%M:%SZ");
    expect(publish).toContain("BUILD_TIME=${{ steps.build-time.outputs.value }}");
    expect(capture.env.RELEASE_VERSION).toBe("${{ inputs.version }}");
    expect(publish).toContain("RELEASE_VERSION=${{ steps.release.outputs.version }}");
    expect(dockerfile).toContain('ARG RELEASE_VERSION=""');
    expect(dockerfile).toContain("release: ${RELEASE_VERSION}");
    expect(buildScript).toContain("node scripts/git-tree-identity.mjs");
    expect(buildScript).not.toContain("git rev-parse --short HEAD");
  });

  test.each([
    ["refs/heads/master", "10.8.1", 0, "version=10.8.1\n"],
    ["refs/tags/v0.4.0", "", 0, "version=0.4.0\n"],
    ["refs/heads/v10.8.1", "", 0, ""],
    ["refs/tags/v01.2.3", "", 0, ""],
    ["refs/tags/v1.2.3-rc.1", "", 0, ""],
    ["refs/heads/master", "1.2.3\nversion=2.3.4", 1, ""],
  ])("selects release metadata for %s with input %j", (ref, version, status, output) => {
    const directory = mkdtempSync(resolve(tmpdir(), "moira-release-"));
    try {
      const file = resolve(directory, "output");
      writeFileSync(file, "");
      const result = spawnSync("bash", ["-ec", capture.run], {
        env: { GITHUB_REF: ref, RELEASE_VERSION: version, GITHUB_OUTPUT: file },
      });
      expect(result.status).toBe(status);
      expect(readFileSync(file, "utf8")).toBe(output);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("runs deployment-specific API suites through non-empty root commands", () => {
    expect(rootPackage.scripts["test:api"]).toBe("testfold api -e local");
    expect(rootPackage.scripts["test:api:ci"]).toBe("testfold api -e ci");
    expect(ci).toContain("run: npm run test:api");
    expect(ci).toContain("API_TEST_TARGET: saas");
    expect(ci).toContain("npm run test:api:ci -- --file tests/api/auth/self-host-auth.test.ts");
    expect(ci).toContain("npm run test:api:ci -- --file tests/api/capability-boundary-api.test.ts");
    expect(ci).not.toContain("testPathIgnorePatterns='");
    expect(apiTestConfig).toContain('process.env.API_TEST_TARGET === "saas"');
    expect(apiTestConfig).toContain('"self-host-auth\\\\.test\\\\.ts$"');
    expect(apiTestConfig).toContain('"capability-boundary-api\\\\.test\\\\.ts$"');
  });
});
