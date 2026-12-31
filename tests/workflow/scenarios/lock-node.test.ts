import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import {
  createSettingsEncryption,
  generateEncryptionKey,
} from "@mcp-moira/shared/settings-encryption";
import type { WorkflowGraph } from "@mcp-moira/workflow-engine";
import { configureTelegram, createTestMoira, userId } from "../../fixtures/runtime.js";

const graph: WorkflowGraph = {
  metadata: { name: "Lock Test Workflow", version: "1.0.0", description: "Tests lock node" },
  nodes: [
    { type: "start", id: "start", connections: { default: "lock-gate" } },
    {
      type: "lock",
      id: "lock-gate",
      reason: "Approval required for deployment",
      connections: { unlocked: "end-success" },
    },
    { type: "end", id: "end-success" },
  ],
};

describe("Lock Node Scenarios", () => {
  let instance: ReturnType<typeof createTestMoira>;
  let executionId: string;
  let pins: string[];
  beforeEach(async () => {
    pins = [];
    const key = generateEncryptionKey();
    instance = createTestMoira()
      .register(
        "encryption",
        createSettingsEncryption(() => key),
      )
      .register("telegram", (token, chat) => {
        if (token !== "test-provider" || chat !== "1234") return null;
        return {
          getDefaultChatId: () => chat,
          async sendMessage({ text, chatId }) {
            if (String(chatId) !== chat) throw new Error("Wrong lock destination");
            pins.push(text.match(/PIN: (\d{6})/)?.[1] ?? "");
            return { ok: true };
          },
        };
      });
    const runtime = instance.resolve("runtime");
    runtime.bindings.services.sqlite
      .prepare(
        "INSERT INTO user (id,email,handle,createdAt,updatedAt) VALUES (?,?,?,datetime('now'),datetime('now'))",
      )
      .run(userId, "actor@example.test", userId);
    await configureTelegram(runtime);
    const saved = await runtime.bindings.services.workflow.save({
      graph: structuredClone(graph),
      userId,
      visibility: "private",
    });
    const current = await runtime.repository.getWorkflowGraph(saved.id, userId);
    if (!current) throw new Error("Missing lock workflow");
    executionId = await runtime.executor.startWorkflow(current, undefined, userId);
    expect(await runtime.executor.executeStep(executionId)).toContain("lock_created");
    expect(pins).toEqual([expect.stringMatching(/^\d{6}$/)]);
  });
  afterEach(async () => {
    await instance.close();
  });

  async function unlock() {
    const { executor, repository } = instance.resolve("runtime");
    expect(await executor.executeStep(executionId, { pin: pins[0] })).toContain(
      "Workflow completed successfully",
    );
    const done = await repository.getExecution(executionId);
    expect(done?.status).toBe("completed");
    expect(done?.visits?.some((v) => v.nodeId === "end-success")).toBe(true);
    expect(done?.globalContext.variables._lockId).toBeUndefined();
    expect(await instance.resolve("lock").getActiveLock(executionId)).toBeNull();
    expect(pins).toHaveLength(1);
  }

  describe("Unlock flow (correct PIN)", () => {
    it("should create lock, pause, then unlock on correct PIN", unlock);
  });
  describe("Wrong PIN keeps lock active", () => {
    it("should not reject on wrong PIN (no max attempts)", async () => {
      const { repository, executor } = instance.resolve("runtime");
      const gate = await instance.resolve("lock").getActiveLock(executionId);
      const wrong = pins[0] === "999999" ? "000000" : "999999";
      expect(await executor.executeStep(executionId, { pin: wrong })).toContain("pin_invalid");
      expect((await repository.getExecution(executionId))?.currentNodeId).toBe("lock-gate");
      expect((await instance.resolve("lock").getActiveLock(executionId))?.id).toBe(gate!.id);
      await unlock();
    });
  });
  describe("Context variables", () => {
    it("should store _lockId in context after lock creation", async () => {
      const { repository, executor } = instance.resolve("runtime");
      const active = await instance.resolve("lock").getActiveLock(executionId);
      expect(active?.id).toEqual(expect.any(String));
      expect((await repository.getExecution(executionId))?.globalContext.variables._lockId).toBe(
        active!.id,
      );
      await executor.executeStep(executionId);
      expect((await repository.getExecution(executionId))?.globalContext.variables._lockId).toBe(
        active!.id,
      );
      await unlock();
    });
  });
});
