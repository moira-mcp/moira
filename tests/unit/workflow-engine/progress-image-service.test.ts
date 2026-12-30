import { beforeEach, describe, expect, jest, test } from "@jest/globals";
import {
  communicationOwnerFixture,
  communicationDeviceId,
} from "../../fixtures/communication-owner.js";
import {
  ProgressImageService,
  statisticsForRun,
  setActiveCommunicationFileOwner,
  type ProgressImageTokenStore,
  type WorkflowExecution,
  type WorkflowGraph,
  type IDataRepository,
  type WorkflowVersionStatistics,
} from "@mcp-moira/workflow-engine";
import type { WorkflowToken } from "@mcp-moira/shared";

beforeEach(() => setActiveCommunicationFileOwner(communicationOwnerFixture().owner));

function fixture() {
  const graph: WorkflowGraph = {
    metadata: { name: "Progress", version: "2.0.0", description: "" },
    progress: { nodes: [{ id: "work", label: "Work" }] },
    nodes: [
      { id: "start", type: "start", connections: { default: "work" } },
      {
        id: "work",
        type: "agent-directive",
        progressNodeId: "work",
        directive: "Work",
        completionCondition: "Done",
        connections: { success: "end" },
      },
      { id: "end", type: "end" },
    ],
  };
  const execution: WorkflowExecution = {
    executionId: "execution",
    workflowId: "workflow",
    userId: "owner",
    currentNodeId: "work",
    waitingForInputNodeId: "work",
    status: "running",
    revision: 4,
    createdAt: 1,
    updatedAt: 1,
    globalContext: {
      variables: {},
      nodeStates: {},
      executionId: "execution",
      workflowId: "workflow",
      userId: "owner",
    },
  };
  let grant: WorkflowToken | null = null;
  let claimed = false;
  let reserved: string | null = null;
  const tokens: ProgressImageTokenStore = {
    createProgressImageToken(
      executionId,
      workflowId,
      userId,
      workflowVersion,
      executionRevision,
      optionsJson,
      ttlMs,
    ) {
      const createdAt = Date.now();
      grant = {
        token: "opaque",
        executionId,
        workflowId,
        userId,
        workflowVersion,
        executionRevision,
        optionsJson,
        nodeId: null,
        type: "progress-image",
        expiresAt: createdAt + (ttlMs ?? 1000),
        used: false,
        createdAt,
      };
      return "opaque";
    },
    validateToken() {
      return claimed || !grant ? null : { ...grant, claimId: reserved };
    },
    reserveProgressImageToken(_token, claimId) {
      if (claimed || reserved) return false;
      reserved = claimId;
      return true;
    },
    completeProgressImageToken(_token, claimId) {
      if (reserved !== claimId) return false;
      reserved = null;
      claimed = true;
      return true;
    },
    releaseProgressImageToken(_token, claimId) {
      if (reserved !== claimId) return false;
      reserved = null;
      return true;
    },
  };
  const repository = {
    getExecution: async () => execution,
    getWorkflowGraph: async () => graph,
  } as unknown as IDataRepository;
  return {
    graph,
    execution,
    tokens,
    repository,
    wasClaimed: () => claimed,
    isReserved: () => reserved !== null,
    currentGrant: () => grant,
  };
}

describe("progress image grants", () => {
  test("mints normalized revision/version-bound metadata and redeems once", async () => {
    const f = fixture();
    const service = new ProgressImageService(f.repository, f.tokens, () => "https://moira.test/");
    const minted = await service.mint("execution", "owner", { theme: "dark", viewportWidth: 200 });
    expect(minted).toMatchObject({
      downloadUrl: "https://moira.test/api/public/execution-progress-image/opaque",
      workflowVersion: "2.0.0",
      executionRevision: 4,
      contextRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
      taskIdentityRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
      options: { theme: "dark", viewportWidth: 480 },
      mimeType: "image/png",
    });
    const redemption = await service.redeem("opaque");
    expect(redemption && "png" in redemption && redemption.png.subarray(0, 8).toString("hex")).toBe(
      "89504e470d0a1a0a",
    );
    expect(JSON.parse(f.currentGrant()!.optionsJson!)).not.toHaveProperty("deviceId");
    expect(await service.redeem("opaque")).toBeNull();
    expect(await service.complete("opaque", redemption!.claimId)).toBe(true);
    expect(await service.redeem("opaque")).toBeNull();
  });

  test("stores the view and resolves hide/collapse to blocks; unknown ids are refused before a token exists", async () => {
    const f = fixture();
    const service = new ProgressImageService(f.repository, f.tokens, () => "https://moira.test");
    const minted = await service.mint("execution", "owner", {
      view: "process",
      hide: ["work"],
      collapse: ["work", "work"],
    });
    expect(minted.options).toMatchObject({ view: "process", hide: ["work"], collapse: ["work"] });
    expect(JSON.parse(f.currentGrant()!.optionsJson!).options).toMatchObject({
      view: "process",
      hide: ["work"],
      collapse: ["work"],
    });

    const fresh = fixture();
    const refusing = new ProgressImageService(fresh.repository, fresh.tokens);
    await expect(refusing.mint("execution", "owner", { hide: ["nowhere"] })).rejects.toThrow(
      /hide names no block or node.*nowhere/,
    );
    expect(fresh.currentGrant()).toBeNull();
    await expect(
      new ProgressImageService(fixture().repository, fixture().tokens).mint(
        "execution",
        "owner",
        {},
      ),
    ).resolves.toMatchObject({ options: { view: "cards", hide: [], collapse: [] } });
  });

  test("a grant issued for a controller stays pinned to it when redeemed", async () => {
    const f = fixture();
    const device = communicationOwnerFixture();
    const service = new ProgressImageService(f.repository, f.tokens, undefined, device.owner);
    await service.mint("execution", "owner", {}, communicationDeviceId);
    expect(JSON.parse(f.currentGrant()!.optionsJson!)).toHaveProperty(
      "deviceId",
      communicationDeviceId,
    );
    expect(await service.redeem("opaque")).toMatchObject({ referenceId: device.file.referenceId });
    expect(device.submitted).toHaveLength(1);
  });

  test("does not consume a grant when rendering fails and rejects stale revision", async () => {
    const f = fixture();
    const failing = new ProgressImageService(
      f.repository,
      f.tokens,
      () => "https://moira.test",
      communicationOwnerFixture(async () => {
        throw new Error("render failed");
      }).owner,
    );
    await failing.mint("execution", "owner", {}, communicationDeviceId);
    await expect(failing.redeem("opaque")).rejects.toThrow("render failed");
    expect(f.wasClaimed()).toBe(false);
    expect(f.isReserved()).toBe(false);
    f.execution.revision++;
    const normal = new ProgressImageService(f.repository, f.tokens);
    expect(await normal.redeem("opaque")).toBeNull();
    expect(f.wasClaimed()).toBe(false);
  });

  test("rejects a grant after context changes within the same step revision", async () => {
    const f = fixture();
    const service = new ProgressImageService(f.repository, f.tokens);
    await service.mint("execution", "owner");
    f.execution.globalContext.variables.changed = true;

    expect(await service.redeem("opaque")).toBeNull();
    expect(f.wasClaimed()).toBe(false);
  });

  test.each(["owner", "workflow"] as const)(
    "refuses a grant whose %s binding changed without reservation",
    async (binding) => {
      const f = fixture();
      const service = new ProgressImageService(f.repository, f.tokens);
      await service.mint("execution", "owner");
      if (binding === "owner") f.execution.userId = "other";
      else f.execution.workflowId = "other";
      expect(await service.redeem("opaque")).toBeNull();
      expect(f.isReserved()).toBe(false);
      expect(f.wasClaimed()).toBe(false);
    },
  );

  test("refuses same-clock title ABA and leaves the grant unreserved; fresh title renders once", async () => {
    const f = fixture();
    f.execution.note = "Unrelated note";
    f.execution.taskIdentity = { title: "A", changedAt: 1, changeId: "a1" };
    const titles: string[] = [];
    const service = new ProgressImageService(
      f.repository,
      f.tokens,
      undefined,
      communicationOwnerFixture(async (input) => {
        if (input.source.type === "progress")
          titles.push(
            (input.source.descriptor.run as unknown as WorkflowExecution).taskIdentity!.title,
          );
      }).owner,
    );
    await service.mint("execution", "owner", {}, communicationDeviceId);
    f.execution.taskIdentity = { title: "B", changedAt: 1, changeId: "b1" };
    f.execution.taskIdentity = { title: "A", changedAt: 1, changeId: "a2" };
    expect(await service.redeem("opaque")).toBeNull();
    expect(f.isReserved()).toBe(false);
    expect(f.wasClaimed()).toBe(false);
    expect(titles).toEqual([]);
    await service.mint("execution", "owner", {}, communicationDeviceId);
    const redeemed = await service.redeem("opaque");
    expect(titles).toEqual(["A"]);
    expect(await service.complete("opaque", redeemed!.claimId)).toBe(true);
    expect(await service.redeem("opaque")).toBeNull();
  });

  test.each(["graph", "render"] as const)(
    "a rename during awaited %s refuses stale output without consumption",
    async (phase) => {
      const f = fixture();
      f.execution.taskIdentity = { title: "Before", changedAt: 1, changeId: "before" };
      let rename = false;
      const repository = {
        ...f.repository,
        getExecution: async () => structuredClone(f.execution),
        getWorkflowGraph: async () => {
          if (rename && phase === "graph")
            f.execution.taskIdentity = { title: "After", changedAt: 1, changeId: "after" };
          return f.graph;
        },
      } as IDataRepository;
      const service = new ProgressImageService(
        repository,
        f.tokens,
        undefined,
        communicationOwnerFixture(async () => {
          if (phase === "render")
            f.execution.taskIdentity = { title: "After", changedAt: 1, changeId: "after" };
        }).owner,
      );
      await service.mint("execution", "owner", {}, communicationDeviceId);
      rename = true;
      expect(await service.redeem("opaque")).toBeNull();
      expect(f.isReserved()).toBe(false);
      expect(f.wasClaimed()).toBe(false);
    },
  );

  test("reports an expiry no later than the persisted token expiry", async () => {
    const f = fixture();
    const clock = jest.spyOn(Date, "now");
    clock.mockReturnValueOnce(100).mockReturnValueOnce(110).mockReturnValue(120);
    const minted = await new ProgressImageService(f.repository, f.tokens).mint(
      "execution",
      "owner",
    );
    expect(minted.expiresAt).toBe(100 + 5 * 60 * 1000);
    expect(minted.expiresAt).toBeLessThanOrEqual(f.currentGrant()!.expiresAt);
    clock.mockRestore();
  });
});

/** The typical durations a picture would draw: one block with a measured pass. */
function versionStatistics(workflowVersion: string): WorkflowVersionStatistics {
  const sample = {
    sampleCount: 2,
    medianMs: 60000,
    p25Ms: 50000,
    p75Ms: 70000,
    minMs: 50000,
    maxMs: 70000,
  };
  return {
    workflowId: "workflow",
    workflowVersion,
    sampledRuns: 2,
    versionNotRecorded: 0,
    blocks: [{ blockId: "work", pass: sample, run: sample, typicalPasses: 1, items: [] }],
    computedAt: 1,
  };
}

describe("the statistics a picture is drawn with", () => {
  test("a version-stamped run gets its version's statistics for its owner with itself excluded; an unstamped run gets none", async () => {
    const f = fixture();
    const asked: unknown[] = [];
    const statistics = {
      forVersion: async (...args: unknown[]) => {
        asked.push(args);
        return versionStatistics("2.0.0");
      },
    };
    const stamped = { ...f.execution, workflowVersion: "2.0.0" };
    expect(await statisticsForRun(statistics, f.graph, stamped)).toEqual(
      versionStatistics("2.0.0"),
    );
    expect(asked).toEqual([
      ["workflow", f.graph, "2.0.0", { userId: "owner", excludeExecutionId: "execution" }],
    ]);
    expect(
      await statisticsForRun(statistics, f.graph, { ...f.execution, workflowVersion: null }),
    ).toBeNull();
    expect(asked).toHaveLength(1);
  });

  test("picture and completed samples resolve links with the same instance", async () => {
    const f = fixture();
    f.execution.workflowVersion = "2.0.0";
    f.graph.progress!.facts = [{ label: "Run {{runUrl}}", value: "sample" }];
    const prior = {
      ...f.execution,
      executionId: "prior",
      globalContext: { ...f.execution.globalContext, executionId: "prior" },
      status: "completed" as const,
      completedAt: 2,
      currentNodeId: null,
      waitingForInputNodeId: null,
    };
    const repository = {
      ...f.repository,
      summarizeExecutionsByWorkflowVersion: async () => ({
        count: 1,
        lastCompletedAt: 2,
        unstamped: 0,
      }),
      listExecutionsByWorkflowVersion: async () => [prior],
    } as IDataRepository;
    const links = new Set<string>();
    const service = new ProgressImageService(
      repository,
      f.tokens,
      () => "https://a.test",
      null,
      undefined,
      ({ executionId }) => {
        links.add(executionId);
        return "https://a.test/executions/" + executionId;
      },
    );
    await service.mint("execution", "owner");
    const result = await service.redeem("opaque");
    expect(result && "png" in result && result.png.length).toBeGreaterThan(0);
    expect(links).toEqual(new Set(["prior", "execution"]));
  });

  test("redeeming a grant hands the run's statistics to the renderer, so the picture carries them", async () => {
    const f = fixture();
    const stamped = { ...f.execution, workflowVersion: "2.0.0" };
    const repository = {
      getExecution: async () => stamped,
      getWorkflowGraph: async () => f.graph,
    } as unknown as IDataRepository;
    const received: unknown[] = [];
    const owner = communicationOwnerFixture((input) => {
      if (input.source.type === "progress") received.push(input.source.descriptor.statistics);
    }).owner;
    const service = new ProgressImageService(
      repository,
      f.tokens,
      () => "https://moira.test/",
      owner,
      { forVersion: async () => versionStatistics("2.0.0") },
    );
    await service.mint("execution", "owner", {}, communicationDeviceId);
    expect(await service.redeem("opaque")).not.toBeNull();
    expect(received).toEqual([versionStatistics("2.0.0")]);
  });
});
