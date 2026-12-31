import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TEST_WORKFLOWS_PATH, TEST_USER_ID } from "../utils/test-helpers.js";
import { afterEach, afterAll } from "@jest/globals";
import Database from "better-sqlite3";
import { memoryRegistrations } from "@mcp-moira/workflow-engine";
import { memoryContainer, runtimeDatabase } from "./runtime.js";

const cleanups = new Set<() => Promise<void>>();
const suiteCleanups = new Set<() => Promise<void>>();
async function drain(owners: typeof cleanups) {
  const current = [...owners];
  owners.clear();
  await Promise.all(current.map((close) => close()));
}
afterEach(() => drain(cleanups));
afterAll(() => drain(suiteCleanups));

/** Stateful graph with isolated services. Present a path without issuing a usable grant. */
export function executionContainer(
  issue = () => "scenario-token",
  scope: "test" | "suite" = "test",
) {
  const sqlite = new Database(":memory:");
  const container = memoryContainer(runtimeDatabase(sqlite))
    .register("baseUrl", "https://moira.example")
    .registerFactory("tokens", (services, onClose) =>
      Object.assign(memoryRegistrations.tokens(services, onClose), {
        createMaterializeToken: issue,
      }),
    );
  (scope === "suite" ? suiteCleanups : cleanups).add(async () => {
    try {
      await container.close();
    } finally {
      sqlite.close();
    }
  });
  return container;
}

export function executionFixture(issue?: () => string) {
  return executionContainer(issue).resolve("runtime");
}

export async function createTestExecutor(scope: "test" | "suite" = "test") {
  const runtime = executionContainer(undefined, scope).resolve("runtime");
  for (const file of readdirSync(TEST_WORKFLOWS_PATH)) {
    if (!file.endsWith(".json")) continue;
    const workflow = JSON.parse(readFileSync(join(TEST_WORKFLOWS_PATH, file), "utf8"));
    if (!workflow.id && workflow.slug) workflow.id = workflow.slug;
    await runtime.repository.saveWorkflow(workflow, TEST_USER_ID, "public");
  }
  return runtime;
}
