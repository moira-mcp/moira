import { afterEach, beforeEach, describe, expect, test, jest } from "@jest/globals";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PrivateState } from "../../../packages/local/src/private-state.js";
import { LocalRelay, relayOrigin } from "../../../packages/local/src/relay.js";
import { LocalManager } from "../../../packages/local/src/manager.js";
import { LocalController, startLocalController } from "../../../packages/local/src/controller.js";
import { main as cli } from "../../../packages/local/src/cli.js";
import { LocalRecords, type LocalStop } from "../../../packages/local/src/space-record.js";
import { encodeReference } from "../../../packages/shared/src/codespaces/workspace-references.mjs";
import { createWorkspaceRequestId } from "../../../packages/shared/src/codespaces/workspace-request-id.js";
import { SbxRuntime } from "../../../packages/local/src/sbx-runtime.js";
import { adaptSbxRuntime } from "../../../packages/local/src/local-vm-runtime-factory.js";
import { RuntimeDeviceOwner } from "../../../packages/local/src/runtime-device-owner.js";
import { RuntimeOwner } from "../../../packages/local/src/runtime-owner.js";
import { DeviceRuntimeControl } from "../../../packages/local/src/runtime-control.js";
import { publicPolicy, LocalRefusal } from "../../../packages/local/src/policy.js";
import { localFixture } from "./fixtures.js";
let directory: string;
beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "ml-owner-boundary-")));
});
afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});
const json = (data: unknown) => Response.json({ success: true, data });
async function fixture() {
  const state = await PrivateState.open(directory),
    local = await localFixture(state);
  return { ...local, state, manager: new LocalManager(local.records) };
}
describe("Native owner boundaries and device authority", () => {
  async function interruptedStop(interruption: "sdk" | "restart", warm = false) {
    const { state, space, records, policy } = await fixture();
    const identity = {
      userId: "owner",
      deviceId: policy.deviceId,
      deviceGeneration: 1,
      connectionId: randomUUID(),
    };
    await state.write("connection.json", {
      ...identity,
      origin: "https://moira.example",
      pairingId: randomUUID(),
      credential: randomBytes(32).toString("base64url"),
    });
    const requestId = createWorkspaceRequestId();
    const resourceId = randomUUID();
    const operation = encodeReference("operation", {
      owner: {
        kind: "controller",
        deviceId: identity.deviceId,
        connectionId: identity.connectionId,
      },
      requestId,
      kind: "lifecycle",
    });
    const vm = {
      id: space.runtimeId!,
      name: space.name,
      status: "running" as "running" | "stopped",
      agent: "shell",
    };
    const disk = new Map([[vm.id, "unpublished changes"]]);
    jest.spyOn(SbxRuntime.prototype, "list").mockImplementation(async () => [{ ...vm }]);
    jest.spyOn(SbxRuntime.prototype, "remove").mockImplementation(async (target) => {
      disk.delete(target.runtimeId);
    });
    const restart = await PrivateState.open(join(directory, "restart"));
    let stops = 0;
    jest.spyOn(SbxRuntime.prototype, "call").mockImplementation(async (argv) => {
      if (argv[0] !== "stop" || argv[1] !== vm.name) throw new Error("Unexpected SDK call");
      if (++stops === 1) {
        if (interruption === "restart") {
          // Freeze the actual durable state before the SDK has returned anything.
          for (const key of await state.keys(""))
            await restart.write(key, await state.read(key, (value) => value));
        }
        throw new LocalRefusal("LOCAL_RUNTIME_FAILED", "Controlled SDK refusal");
      }
      vm.status = "stopped";
      return Buffer.alloc(0);
    });
    function controllerFor(store: LocalRecords) {
      const owner = new RuntimeOwner(
        store,
        space.id,
        async () => {},
        async () => {},
      );
      const manager = new LocalManager(store, {
        storage: async () => {},
        brokerPorts: { http: 0, tunnel: 0 },
        guard: async () => ({
          active: true,
          observe: async () => [
            {
              ...vm,
              settledStopGeneration:
                vm.status === "stopped" ? (await store.get(space.id))?.generation : undefined,
            },
          ],
          retire: (_id, generation, target) => owner.manage(generation, false, false, target),
          stop: async () => {},
          release: () => owner.release(),
          remove: async () => {
            throw new Error("Must preserve this VM");
          },
          space: async () => {
            if (!warm) throw new Error("Must not start any VM");
            await owner.admit(true);
            return {
              active: true,
              prepare: async () => {},
              validate: async () => {},
              stop: () => owner.stop(),
            };
          },
        }),
      });
      manager.holdRunnerLock = async () => undefined;
      return new LocalController(manager, identity);
    }
    const original = controllerFor(records);
    await original.state.putBinding({
      ...identity,
      resourceId,
      resourceGeneration: 3,
      repositoryId: space.repositoryId,
      operationMarker: space.operationMarker,
      localSpaceId: space.id,
      localGeneration: 1,
      creationClosed: false,
    });
    if (warm) {
      await original.manager.open();
      await original.manager.start(space.id);
    }
    const stop = { requestId, action: "stop", expectedGeneration: 3 };
    await original.lifecycle(resourceId, stop, true);
    const controller = interruption === "sdk" ? original : controllerFor(new LocalRecords(restart));
    return {
      controller,
      vm,
      space,
      identity,
      requestId,
      operation,
      resourceId,
      stop,
      disk,
      stops: () => stops,
    };
  }
  test.each(["finish", "fresh stop"] as const)(
    "a refused start on a warm owner leaves the interrupted stop available for %s",
    async (resolution) => {
      const { controller, requestId, resourceId, identity, vm, stops } = await interruptedStop(
        "sdk",
        true,
      );
      try {
        const blocked = createWorkspaceRequestId();
        const before = await controller.state.binding(resourceId, identity);
        const refusal = await controller.lifecycle(resourceId, {
          action: "start",
          expectedGeneration: 4,
          requestId: blocked,
        });
        expect(refusal).toMatchObject({
          state: "completed",
          outcome: { ok: false, error: { code: "LOCAL_GENERATION_CONFLICT" } },
        });
        expect(await controller.state.binding(resourceId, identity)).toEqual(before);
        expect(await controller.snapshot()).toMatchObject({
          local: {
            resources: [
              {
                resourceGeneration: 4,
                space: { state: "running", stopRequestId: requestId },
                pendingRequestIds: [requestId],
              },
            ],
          },
        });
        expect(stops()).toBe(1);
        const completion =
          resolution === "finish"
            ? await controller.finishStop(requestId)
            : await controller.lifecycle(resourceId, {
                action: "stop",
                expectedGeneration: 4,
                requestId: createWorkspaceRequestId(),
              });
        expect(completion).toMatchObject({ state: "completed", outcome: { ok: true } });
        expect(vm.status).toBe("stopped");
        expect(stops()).toBe(2);
        expect(await controller.collectOperation(blocked)).toEqual(refusal);
        expect((await controller.state.pendingResources(identity)).has(resourceId)).toBe(false);
      } finally {
        await controller.manager.release();
      }
    },
  );
  test("a failed native retirement without a warm guard also fences activation and setup", async () => {
    const { controller, resourceId, identity, requestId, stops } = await interruptedStop("sdk");
    for (const action of ["start", "resume_setup"]) {
      const result = await controller.lifecycle(resourceId, {
        requestId: createWorkspaceRequestId(),
        expectedGeneration: 4,
        action,
      });
      expect(result).toMatchObject({
        state: "completed",
        outcome: { ok: false, error: { code: "LOCAL_GENERATION_CONFLICT" } },
      });
    }
    expect(await controller.state.binding(resourceId, identity)).toMatchObject({
      resourceGeneration: 4,
    });
    expect((await controller.state.pendingResources(identity)).get(resourceId)).toEqual([
      requestId,
    ]);
    expect(await controller.finishStop(requestId)).toMatchObject({ outcome: { ok: true } });
    expect(stops()).toBe(2);
  });
  test("a denied deletion preserves the original interrupted stop and its disk", async () => {
    const { controller, requestId, resourceId, identity, stops, disk, vm } =
      await interruptedStop("sdk");
    const before = await controller.state.binding(resourceId, identity);
    const denied = await controller.lifecycle(resourceId, {
      action: "delete",
      requestId: createWorkspaceRequestId(),
      expectedGeneration: 4,
      ownerConfirmed: false,
    });
    expect(denied).toMatchObject({
      state: "completed",
      outcome: { ok: false, error: { code: "LOCAL_DELETE_APPROVAL_REQUIRED" } },
    });
    expect(await controller.state.binding(resourceId, identity)).toEqual(before);
    expect((await controller.state.pendingResources(identity)).get(resourceId)).toEqual([
      requestId,
    ]);
    expect(stops()).toBe(1);
    expect(await controller.finishStop(requestId)).toMatchObject({ outcome: { ok: true } });
    expect(stops()).toBe(2);
    expect(disk.get(vm.id)).toBe("unpublished changes");
  });
  test("guest uncertainty after admission stays attached to the actual start", async () => {
    const { controller, resourceId, identity, requestId: original } = await interruptedStop("sdk");
    await controller.finishStop(original);
    const requestId = createWorkspaceRequestId();
    controller.manager.open = async () => {};
    controller.manager.start = async (_id, admitted) => {
      await admitted?.();
      throw new LocalRefusal(
        "LOCAL_STOP_PENDING",
        "Guest settlement not confirmed after dispatch.",
      );
    };
    const result = await controller.lifecycle(resourceId, {
      action: "start",
      expectedGeneration: 4,
      requestId,
    });
    expect(result).toMatchObject({ outcome: { ok: false, error: { code: "LOCAL_STOP_PENDING" } } });
    expect((await controller.state.pendingResources(identity)).get(resourceId)).toEqual([
      requestId,
    ]);
    expect(await controller.state.binding(resourceId, identity)).toMatchObject({
      resourceGeneration: 5,
    });
  });
  test.each(["sdk", "restart"] as const)(
    "a Local stop interrupted by %s stays visible until the owner finishes that exact operation",
    async (interruption) => {
      const { controller, vm, space, operation, resourceId, stop, disk, stops } =
        await interruptedStop(interruption);
      const endpoint = await startLocalController(controller);
      const output = jest.spyOn(process.stdout, "write").mockReturnValue(true);
      const command = async (...args: string[]) => {
        await cli([...args, "--state", controller.manager.records.state.root], {});
        return JSON.parse(String(output.mock.calls.at(-1)![0]));
      };
      try {
        expect(await command("workspaces")).toMatchObject({
          workspaces: [
            {
              state: "running",
              desiredState: "stopped",
              nativeStopConfirmed: false,
              failure: "LOCAL_STOP_PENDING",
              pendingOperations: [operation],
              interruptedStop: operation,
              instruction: expect.stringContaining("finish-stop"),
            },
          ],
        });
        expect(await command("collect", operation)).toMatchObject({
          state: "unconfirmed",
          outcome: {
            ok: false,
            error: {
              code: "LOCAL_STOP_PENDING",
              message: expect.stringContaining(
                interruption === "sdk" ? "LOCAL_RUNTIME_FAILED" : "interrupted",
              ),
            },
          },
        });
        await controller.lifecycle(resourceId, stop, true);
        await expect(command("finish-stop", operation)).rejects.toMatchObject({
          code: "LOCAL_RECOVERY_CONFIRM",
        });
        expect(stops()).toBe(1);
        expect(vm.status).toBe("running");
        const finished = await command("finish-stop", operation, "--confirm");
        expect(finished).toMatchObject({
          operation,
          state: "completed",
          outcome: {
            ok: true,
            result: { resourceId, resourceGeneration: 4, lifecycleAction: "stop" },
          },
        });
        expect(await command("collect", operation)).toEqual(finished);
        expect(await command("workspaces")).toMatchObject({
          workspaces: [{ state: "stopped", nativeStopConfirmed: true, pendingOperations: [] }],
        });
        expect(vm.status).toBe("stopped");
        expect(stops()).toBe(2);
        expect(disk.get(space.runtimeId!)).toBe("unpublished changes");
        expect(await controller.manager.records.get(space.id)).toMatchObject({
          generation: 2,
          runtimeId: space.runtimeId,
          brokerToken: space.brokerToken,
        });
      } finally {
        output.mockRestore();
        await endpoint.close();
      }
    },
  );
  test.each([
    "replacement",
    "new start",
    "other stop",
    "changed controller",
    "older journal",
  ] as const)(
    "finishing an interrupted stop after %s refuses without changing the VM or its original",
    async (change) => {
      const { controller, vm, space, requestId, identity, resourceId, stops } =
        await interruptedStop("restart");
      const { records } = controller.manager;
      const saved = (await records.get(space.id))!;
      const key = `controller-operation-${requestId}.json`;
      switch (change) {
        case "replacement":
          vm.id = randomUUID();
          break;
        case "new start": {
          const binding = (await controller.state.binding(resourceId, identity))!;
          await controller.state.putBinding({
            ...binding,
            resourceGeneration: 5,
            localGeneration: 3,
          });
          await records.put({ ...saved, generation: 3, desiredState: "running" });
          break;
        }
        case "other stop":
          await records.put({ ...saved, stopRequestId: createWorkspaceRequestId() });
          break;
        case "changed controller":
          await records.state.write("connection.json", {
            ...(await records.state.read("connection.json", (value) => value as object)),
            authorityRefused: true,
          });
          break;
        case "older journal": {
          const entry = (await records.state.read(
            key,
            (value) => value as Record<string, unknown>,
          ))!;
          delete entry.localStop;
          await records.state.write(key, entry);
          break;
        }
      }
      const before = await records.get(space.id);
      const receipt = await controller.collectOperation(requestId);
      await expect(controller.finishStop(requestId)).rejects.toBeInstanceOf(LocalRefusal);
      expect(await records.get(space.id)).toEqual(before);
      expect(await controller.collectOperation(requestId)).toEqual(receipt);
      expect(vm.status).toBe("running");
      expect(stops()).toBe(1);
    },
  );
  test("a lost finish publication permits confirmation without repeating the physical stop", async () => {
    const { controller, requestId, vm, stops } = await interruptedStop("restart");
    const { state } = controller.manager.records;
    const write = state.write.bind(state);
    const failure = jest.spyOn(state, "write").mockImplementation(async (key, value) => {
      if (key === `controller-operation-${requestId}.json`)
        throw new Error("Controlled publication failure");
      await write(key, value);
    });
    await expect(controller.finishStop(requestId)).rejects.toThrow(
      "Controlled publication failure",
    );
    failure.mockRestore();
    expect(vm.status).toBe("stopped");
    expect(await controller.collectOperation(requestId)).toMatchObject({ state: "unconfirmed" });
    expect(await controller.finishStop(requestId)).toMatchObject({
      state: "completed",
      outcome: { ok: true },
    });
    expect(stops()).toBe(2);
  });
  test("a late health check joins an admitted stop and cannot retry its failed SDK call", async () => {
    const { records, space } = await fixture();
    const owner = new RuntimeOwner(
      records,
      space.id,
      async () => {},
      async () => {},
    );
    await owner.admit();
    let checking!: () => void, releaseRead!: () => void;
    const entered = new Promise<void>((resolve) => {
      checking = resolve;
    });
    const read = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const get = records.get.bind(records);
    jest.spyOn(records, "get").mockImplementationOnce(async (id) => {
      checking();
      await read;
      return get(id);
    });
    let stopping!: () => void, releaseStop!: () => void;
    const enteredStop = new Promise<void>((resolve) => {
      stopping = resolve;
    });
    const heldStop = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    let attempts = 0;
    jest.spyOn(SbxRuntime.prototype, "stop").mockImplementation(async () => {
      attempts++;
      stopping();
      await heldStop;
      throw new LocalRefusal("LOCAL_RUNTIME_FAILED", "Controlled SDK refusal");
    });
    const check = owner.check();
    await entered;
    const management = owner.manage(space.generation, false);
    await Promise.race([enteredStop, management]);
    releaseRead();
    await expect(check).rejects.toMatchObject({ code: "LOCAL_NOT_RUNNING" });
    const closing = owner.stop();
    releaseStop();
    expect(await Promise.allSettled([management, closing])).toMatchObject([
      { status: "rejected", reason: { code: "LOCAL_RUNTIME_FAILED" } },
      { status: "rejected", reason: { code: "LOCAL_RUNTIME_FAILED" } },
    ]);
    expect(attempts).toBe(1);
    await expect(owner.requireRetired()).rejects.toBeInstanceOf(LocalRefusal);
    expect(await records.get(space.id)).toMatchObject({ desiredState: "stopped", phase: "usable" });
  });
  test("a late running observation contradicts ordinary stop success and keeps its original open", async () => {
    const { controller, vm, resourceId, identity } = await interruptedStop("sdk");
    const snapshot = controller.manager.snapshot.bind(controller.manager);
    const later = jest
      .spyOn(controller.manager, "snapshot")
      .mockImplementationOnce(async (...args) => {
        vm.status = "running";
        return snapshot(...args);
      });
    const requestId = createWorkspaceRequestId();
    const stop = await controller.lifecycle(resourceId, {
      action: "stop",
      expectedGeneration: 4,
      requestId,
    });
    later.mockRestore();
    expect(stop).toMatchObject({ outcome: { ok: false, error: { code: "LOCAL_STOP_PENDING" } } });
    expect((await controller.state.pendingResources(identity)).get(resourceId)).toEqual([
      requestId,
    ]);
    expect(await controller.finishStop(requestId)).toMatchObject({ outcome: { ok: true } });
    expect(vm.status).toBe("stopped");
  });
  test.each(["current", "legacy"] as const)(
    "a newer confirmed stop unblocks the resource without rewriting its %s original",
    async (edition) => {
      const { controller, requestId, resourceId, identity, stops } =
        await interruptedStop("restart");
      const { state } = controller.manager.records;
      const key = `controller-operation-${requestId}.json`;
      if (edition === "legacy") {
        const old = (await state.read(key, (value) => value as Record<string, unknown>))!;
        delete old.localStop;
        await state.write(key, old);
      }
      const journal = await state.read(key, (value) => value);
      const before = await controller.collectOperation(requestId);
      const current = await controller.lifecycle(resourceId, {
        action: "stop",
        expectedGeneration: 4,
        requestId: createWorkspaceRequestId(),
      });
      expect(current).toMatchObject({ outcome: { ok: true, result: { resourceGeneration: 5 } } });
      expect((await controller.state.pendingResources(identity)).has(resourceId)).toBe(false);
      expect(await controller.snapshot()).toMatchObject({
        local: { resources: [{ pendingRequestIds: [] }], pendingResourceOperations: [] },
      });
      expect(await controller.collectOperation(requestId)).toMatchObject({
        ...before,
        state: "unconfirmed",
        phase: {
          name: "local_stop",
          resourceGeneration: 4,
          superseded: {
            identity: encodeReference("workspace-identity", {
              resourceId,
              provider: "local-sandboxes",
              deviceId: identity.deviceId,
            }),
            resourceGeneration: 5,
          },
        },
      });
      expect(
        (await controller.state.find(identity, { kind: "lifecycle" })).operations,
      ).toContainEqual(expect.objectContaining({ requestId, state: "unconfirmed" }));
      await expect(controller.finishStop(requestId)).rejects.toBeInstanceOf(LocalRefusal);
      expect(await state.read(key, (value) => value)).toEqual(journal);
      expect(stops()).toBe(2);
    },
  );
  test("a created VM cannot prove a stop with another generation's observation", async () => {
    const { controller, requestId, vm, space } = await interruptedStop("restart");
    const open = controller.manager.dependencies.guard!;
    controller.manager.dependencies.guard = async (...args) => {
      const guard = await open(...args);
      jest
        .spyOn(guard, "observe")
        .mockResolvedValue([{ ...vm, status: "created", settledStopGeneration: space.generation }]);
      return guard;
    };
    await expect(controller.finishStop(requestId)).rejects.toMatchObject({
      code: "LOCAL_STOP_PENDING",
    });
    expect((await controller.collectOperation(requestId)).state).toBe("unconfirmed");
  });
  test("cold observation of an unsettled worker still offers verification of its exact stop", async () => {
    const { controller, requestId, vm, stops } = await interruptedStop("restart");
    vm.status = "stopped";
    const open = controller.manager.dependencies.guard!;
    controller.manager.dependencies.guard = async (...args) => {
      const guard = await open(...args);
      jest
        .spyOn(guard, "observe")
        .mockResolvedValueOnce([
          { ...vm, status: "unknown", failure: "LOCAL_OBSERVATION_UNKNOWN" },
        ]);
      return guard;
    };
    expect(await controller.snapshot()).toMatchObject({
      local: {
        resources: [
          { space: { stopRequestId: requestId, state: "unknown", nativeStopConfirmed: false } },
        ],
      },
    });
    expect(await controller.finishStop(requestId)).toMatchObject({ outcome: { ok: true } });
    expect(stops()).toBe(1);
  });
  test("explicit setup recovery retains the known VM and failure while only its admitted preparation can use egress", async () => {
    const local = await fixture();
    Object.assign(local.space, {
      phase: "failed",
      desiredState: "stopped",
      lastStartedAt: null,
      failure: "LOCAL_SETUP_INCOMPLETE",
      admittedMachine: {
        cpuCores: 1,
        memoryBytes: local.policy.runtime.memoryBytes,
        dockerBytes: local.policy.runtime.dockerBytes,
      },
    });
    await local.records.put(local.space);
    const original = {
      state: "completed",
      outcome: { ok: false, error: { code: "LOCAL_SETUP_INCOMPLETE" } },
    };
    await local.state.write("original-create.json", original);
    const owner = new RuntimeOwner(
      local.records,
      local.space.id,
      async () => {},
      async () => {},
    );
    await owner.admit("resume-setup");
    try {
      expect(await local.records.get(local.space.id)).toMatchObject({
        runtimeId: local.space.runtimeId,
        generation: 2,
        desiredState: "running",
        phase: "failed",
        failure: "LOCAL_SETUP_INCOMPLETE",
      });
      expect(await local.records.authorize(local.authorization)).toBeNull();
      expect(
        await local.records.authorize(
          local.authorization,
          (space) => space.generation === owner.admittedGeneration,
        ),
      ).toMatchObject({ spaceId: local.space.id, generation: 2 });
      expect(await local.records.authorize(local.authorization, () => false)).toBeNull();
      expect(
        await local.records.authorize(local.authorization, (space) => space.generation === 1),
      ).toBeNull();
      await local.state.write("policy.json", { ...local.policy, repositories: [] });
      expect(await local.records.authorize(local.authorization, () => true)).toBeNull();
      expect(await local.state.read("original-create.json", (value) => value)).toEqual(original);
    } finally {
      await owner.release();
    }
  });
  test.each(["identity-unknown", "settlement-unknown", "deleted", "machine-unknown"] as const)(
    "setup recovery preserves %s without adopting or rewriting the original record",
    async (reason) => {
      const local = await fixture();
      Object.assign(local.space, {
        phase: "failed",
        desiredState: "stopped",
        lastStartedAt: null,
        failure: "LOCAL_SETUP_INCOMPLETE",
        admittedMachine: {
          cpuCores: 1,
          memoryBytes: local.policy.runtime.memoryBytes,
          dockerBytes: local.policy.runtime.dockerBytes,
        },
      });
      if (reason === "identity-unknown") local.space.runtimeId = null;
      if (reason === "settlement-unknown") local.space.failure = "LOCAL_GUEST_SETTLEMENT_UNKNOWN";
      if (reason === "deleted") local.space.phase = "deleted";
      if (reason === "machine-unknown") delete local.space.admittedMachine;
      await local.records.put(local.space);
      const before = await local.records.get(local.space.id);
      const owner = new RuntimeOwner(
        local.records,
        local.space.id,
        async () => {
          throw new Error("Refused recovery reached native custody");
        },
        async () => {},
      );
      await expect(owner.admit("resume-setup")).rejects.toMatchObject({
        code:
          reason === "settlement-unknown"
            ? "LOCAL_GUEST_SETTLEMENT_UNKNOWN"
            : reason === "identity-unknown"
              ? "LOCAL_CREATE_UNKNOWN"
              : "LOCAL_SETUP_INCOMPLETE",
      });
      expect(await local.records.get(local.space.id)).toEqual(before);
    },
  );
  test.each([404, 503, "network"] as const)(
    "device authority distinguishes confirmed refusal from unavailability (%s)",
    async (failure) => {
      const local = await fixture();
      await local.state.write("connection.json", {
        origin: "https://moira.example",
        credential: randomBytes(32).toString("base64url"),
        deviceId: local.policy.deviceId,
        userId: "owner",
        deviceGeneration: 1,
        connectionId: randomUUID(),
        pairingId: randomUUID(),
      });
      const relay = new LocalRelay(local.records, async () => {
        if (failure === "network") throw new TypeError("Controlled transport loss");
        return new Response(null, { status: failure });
      });
      const outcome = await relay.confirmed().catch((error: unknown) => error);
      expect(outcome).toMatchObject({
        code: failure === 404 ? "LOCAL_RELAY_REFUSED" : "LOCAL_RELAY_UNAVAILABLE",
      });
      expect(relay.isUnavailable(outcome)).toBe(failure !== 404);
    },
  );
  test("legacy stopped record without first usability timestamp refuses work but retains exact cleanup", async () => {
    const local = await fixture();
    Object.assign(local.space, {
      generation: 2,
      desiredState: "stopped",
      phase: "stopped",
      failure: null,
      lastStartedAt: null,
    });
    await local.records.put(local.space);
    local.manager.dependencies.storage = async () => {};
    const protect = jest.fn(async () => {});
    const owner = new RuntimeOwner(local.records, local.space.id, protect, async () => {});
    await expect(owner.admit(true)).rejects.toMatchObject({ code: "LOCAL_SETUP_INCOMPLETE" });
    await expect(local.manager.start(local.space.id)).rejects.toMatchObject({
      code: "LOCAL_SETUP_INCOMPLETE",
    });
    expect(protect).not.toHaveBeenCalled();
    expect(await local.records.get(local.space.id)).toMatchObject({
      generation: 2,
      desiredState: "stopped",
      phase: "stopped",
      lastStartedAt: null,
    });
  });
  test.each(["manager-read", "owner-ready"] as const)(
    "stop expected generation remains fenced at native admission after %s changes it",
    async (boundary) => {
      const local = await fixture();
      local.space.generation = 2;
      await local.records.put(local.space);
      const owner = new RuntimeOwner(
        local.records,
        local.space.id,
        async () => {
          throw new Error("No stale native effect may reach custody");
        },
        async () => {},
      );
      const retire = jest.fn(async (_id: string, generation: number, target?: LocalStop) =>
        owner.manage(generation, false, false, target),
      );
      const actualGet = local.records.get.bind(local.records);
      let reads = 0;
      jest.spyOn(local.records, "get").mockImplementation(async (id) => {
        if (boundary === "manager-read" && ++reads === 1) {
          const space = (await actualGet(id))!;
          space.generation = 3;
          await local.records.put(space);
        }
        return actualGet(id);
      });
      local.manager.dependencies.guard = async () => {
        if (boundary === "owner-ready") {
          const space = (await actualGet(local.space.id))!;
          space.generation = 3;
          await local.records.put(space);
        }
        return {
          active: true,
          stop: async () => {},
          observe: async () => [],
          remove: async () => {},
          retire,
          space: async () => {
            throw new Error("Stop must not admit guest work");
          },
        };
      };
      await expect(local.manager.stop(local.space.id, 2)).rejects.toMatchObject({
        code: "LOCAL_GENERATION_CONFLICT",
      });
      expect(await actualGet(local.space.id)).toMatchObject({
        generation: 3,
        desiredState: "running",
        phase: "usable",
      });
      if (boundary === "manager-read") expect(retire).not.toHaveBeenCalled();
      else expect(retire).toHaveBeenCalledWith(local.space.id, 2, undefined);
    },
  );
  test.each([null, "LOCAL_NETWORK_CHANGED"] as const)(
    "injected runtime closure preserves creating-origin readiness and failure (%s)",
    async (failure) => {
      const local = await fixture();
      Object.assign(local.space, { phase: "creating", lastStartedAt: null, failure });
      await local.records.put(local.space);
      class ClosedRuntime extends SbxRuntime {
        override async stop() {}
        override async exact(identity: { name: string; runtimeId: string }) {
          return {
            id: identity.runtimeId,
            name: identity.name,
            agent: "shell",
            status: "stopped" as const,
          };
        }
      }
      local.manager.dependencies.runtime = (policy) => adaptSbxRuntime(new ClosedRuntime(policy));
      expect(await local.manager.stop(local.space.id)).toMatchObject({
        phase: "failed",
        desiredState: "stopped",
        generation: 2,
        failure: failure ?? "LOCAL_SETUP_INCOMPLETE",
      });
      await expect(local.manager.start(local.space.id)).rejects.toMatchObject({
        code: "LOCAL_SETUP_INCOMPLETE",
      });
    },
  );
  test.each([null, "LOCAL_NETWORK_CHANGED"] as const)(
    "creating-origin confirmed stop preserves incomplete guest readiness and original failure (%s)",
    async (failure) => {
      const local = await fixture();
      Object.assign(local.space, { phase: "creating", lastStartedAt: null, failure });
      await local.records.put(local.space);
      const owner = new RuntimeOwner(
        local.records,
        local.space.id,
        async () => {},
        async () => {},
      );
      await owner.admit();
      await owner.quiesce();
      // This isolated boundary substitutes physical completion, not bootstrap readiness.
      await owner.confirmStopped();
      const stopped = (await local.records.get(local.space.id))!;
      expect(stopped).toMatchObject({
        desiredState: "stopped",
        phase: "failed",
        generation: 2,
        lastStartedAt: null,
        failure: failure ?? "LOCAL_SETUP_INCOMPLETE",
      });
      await expect(local.manager.start(local.space.id)).rejects.toMatchObject({
        code: "LOCAL_SETUP_INCOMPLETE",
      });
      await expect(
        new RuntimeOwner(
          local.records,
          local.space.id,
          async () => {},
          async () => {},
        ).admit(true),
      ).rejects.toMatchObject({ code: "LOCAL_SETUP_INCOMPLETE" });
      expect(stopped.recoveryGeneration).toBeUndefined();
    },
  );
  test("held peer Engine metadata does not serialize healthy protection or scoped observation", async () => {
    const local = await fixture();
    local.space.runtimeId = randomUUID();
    await local.records.put(local.space);
    const peer = {
      ...local.space,
      id: randomUUID(),
      name: `moira-${randomUUID().replaceAll("-", "")}`,
      runtimeId: randomUUID(),
    };
    await local.records.put(peer);
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>((done) => {
      entered = done;
    });
    const held = new Promise<void>((done) => {
      release = done;
    });
    const native = jest
      .spyOn(DeviceRuntimeControl.prototype, "protect")
      .mockResolvedValue(undefined);
    jest.spyOn(DeviceRuntimeControl.prototype, "assertDockerHeld").mockResolvedValue(undefined);
    jest.spyOn(DeviceRuntimeControl.prototype, "holdsWorker").mockReturnValue(true);
    jest.spyOn(DeviceRuntimeControl.prototype, "hasUnindexedWorkers").mockReturnValue(false);
    jest.spyOn(SbxRuntime.prototype, "list").mockResolvedValue([
      { id: local.space.runtimeId!, name: local.space.name, status: "running", agent: "shell" },
      { id: peer.runtimeId!, name: peer.name, status: "running", agent: "shell" },
    ]);
    jest.spyOn(SbxRuntime.prototype, "verifySettings").mockResolvedValue(undefined);
    jest.spyOn(SbxRuntime.prototype, "verifyGlobalNetworkPolicy").mockResolvedValue(undefined);
    jest.spyOn(SbxRuntime.prototype, "containerIdentity").mockImplementation(async (name) => {
      if (name === peer.name) {
        entered();
        await held;
      }
      return {
        name,
        containerId: createHash("sha256").update(name).digest("hex"),
        state: "running",
      };
    });
    const owner = new RuntimeDeviceOwner(local.records, local.policy);
    const bad = owner.observe(peer.id);
    try {
      await Promise.race([
        waiting,
        bad.then(() => {
          throw new Error("Peer observation unexpectedly completed before barrier");
        }),
      ]);
      await owner.protect(local.space.id);
      const healthy = await owner.observe(local.space.id);
      expect(healthy).toEqual([
        { id: local.space.runtimeId, name: local.space.name, status: "running" },
      ]);
      expect(native).toHaveBeenCalled();
    } finally {
      release();
      await bad;
    }
  });
  test("an admitted native create does not block another VM's work or the short repository-policy append", async () => {
    const local = await fixture();
    let entered!: () => void, cancel!: () => void;
    const preparing = new Promise<void>((done) => {
      entered = done;
    });
    const held = new Promise<void>((done) => {
      cancel = done;
    });
    let creatingId = "";
    const manager = new LocalManager(local.records, {
      storage: async () => {},
      brokerPorts: { http: 0, tunnel: 0 },
      guard: async () => ({
        active: true,
        stop: async () => {},
        observe: async () => [],
        remove: async () => {},
        retire: async (id, generation) => {
          const space = await local.records.get(id);
          await local.records.put({
            ...space!,
            generation: generation + 1,
            desiredState: "stopped",
            phase: "stopped",
          });
          cancel();
        },
        space: async (id) => ({
          active: true,
          validate: async () => {},
          stop: async () => {},
          prepare: async () => {
            creatingId = id;
            entered();
            await held;
            throw new LocalRefusal("LOCAL_CANCELLED", "Own creation interrupted");
          },
        }),
      }),
    });
    await manager.open();
    const create = manager
      .create(local.space.repositoryId, "main", `moira-${"d".repeat(24)}`)
      .catch((error: unknown) => error);
    try {
      await preparing;
      expect((await manager.snapshot(local.space.id)).spaces).toHaveLength(1);
      const next = {
        ...local.policy,
        repositories: [
          ...local.policy.repositories,
          { ...local.policy.repositories[0], id: randomUUID(), fullName: "owner/another" },
        ],
      };
      await manager.applyLivePolicy(local.policy, next);
      expect((await local.records.policy()).repositories).toEqual(next.repositories);
      expect(await manager.stop(creatingId)).toMatchObject({
        desiredState: "stopped",
        phase: "stopped",
      });
      expect(await create).toMatchObject({ code: "LOCAL_CANCELLED" });
      expect(await local.records.get(local.space.id)).toMatchObject({
        desiredState: "running",
        generation: 1,
      });
    } finally {
      cancel();
      await create;
      await manager.close();
    }
  });
  test("controller stop retires an admitted native start before held preparation finishes; late completion cannot overwrite newer CAS", async () => {
    const local = await fixture();
    local.space.phase = "stopped";
    local.space.desiredState = "stopped";
    await local.records.put(local.space);
    const identity = {
      userId: "owner",
      deviceId: local.policy.deviceId,
      deviceGeneration: 1,
      connectionId: randomUUID(),
    };
    await local.state.write("connection.json", { ...identity, origin: "https://moira.example" });
    let entered!: () => void, release!: () => void;
    const preparing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const retire = jest.fn(async (id: string, generation: number, target?: LocalStop) => {
      const space = (await local.records.get(id))!;
      if (space.generation !== generation)
        throw new LocalRefusal(
          "LOCAL_GENERATION_CONFLICT",
          "Native retirement must address its exact admitted generation.",
        );
      await local.records.put({
        ...space,
        generation: generation + 1,
        stopRequestId: target?.requestId,
        desiredState: "stopped",
        phase: "stopped",
      });
    });
    const manager = new LocalManager(local.records, {
      storage: async () => {},
      brokerPorts: { http: 0, tunnel: 0 },
      guard: async () => ({
        active: true,
        stop: async () => {},
        remove: async () => {},
        retire,
        observe: async () =>
          (await local.records.list()).map((space) => ({
            id: space.runtimeId!,
            name: space.name,
            status: space.desiredState === "running" ? "running" : "stopped",
            settledStopGeneration: space.desiredState === "stopped" ? space.generation : undefined,
          })),
        space: async (id) => {
          const space = (await local.records.get(id))!;
          await local.records.put({
            ...space,
            generation: space.generation + 1,
            desiredState: "running",
            phase: "usable",
          });
          return {
            active: true,
            validate: async () => {},
            stop: async () => {},
            prepare: async () => {
              entered();
              await held;
            },
          };
        },
      }),
    });
    await manager.open();
    const controller = new LocalController(manager, identity),
      resourceId = randomUUID();
    await controller.initialize();
    await controller.state.putBinding({
      ...identity,
      resourceId,
      repositoryId: local.space.repositoryId,
      resourceGeneration: 3,
      routeGeneration: 3,
      operationMarker: local.space.operationMarker,
      localSpaceId: local.space.id,
      localGeneration: 1,
      creationClosed: false,
    });
    const startId = createWorkspaceRequestId();
    const start = controller.lifecycle(
      resourceId,
      { requestId: startId, expectedGeneration: 3, action: "start" },
      true,
    );
    try {
      await preparing;
      expect(await controller.state.binding(resourceId, identity)).toMatchObject({
        resourceGeneration: 4,
        localGeneration: 2,
      });
      const stopped = await controller.lifecycle(
        resourceId,
        { requestId: createWorkspaceRequestId(), expectedGeneration: 4, action: "stop" },
        true,
      );
      expect(stopped).toMatchObject({
        outcome: {
          ok: true,
          result: { resourceGeneration: 5, spaces: [{ desiredState: "stopped" }] },
        },
      });
      expect(retire).toHaveBeenCalledWith(
        local.space.id,
        2,
        expect.objectContaining({ generation: 3, runtimeId: local.space.runtimeId }),
      );
      expect(await controller.state.inspect(startId, identity)).toMatchObject({
        state: "accepted",
      });
      const binding = await controller.state.binding(resourceId, identity);
      expect(binding).toMatchObject({
        resourceGeneration: 5,
        routeGeneration: 3,
        localGeneration: 3,
      });
      release();
      const original = await start;
      expect(original).toMatchObject({
        outcome: { ok: false, error: { code: "LOCAL_GENERATION_CONFLICT" } },
      });
      expect(await controller.state.binding(resourceId, identity)).toEqual(binding);
      expect(await controller.state.inspect(startId, identity)).toEqual(original);
      expect(
        await controller.lifecycle(
          resourceId,
          { requestId: startId, expectedGeneration: 3, action: "start" },
          true,
        ),
      ).toEqual(original);
    } finally {
      release();
      await start;
      await controller.state.drain();
      await manager.close();
    }
  });
  test.each(["absent", "occupied", "inventory-error"] as const)(
    "pending manifest deletion handles %s without name adoption or effects on peers",
    async (observation) => {
      const local = await fixture();
      Object.assign(local.space, { runtimeId: null, phase: "creating", networkPolicy: null });
      await local.records.put(local.space);
      local.policy.repositories[0].allowDelete = true;
      await local.state.write("policy.json", local.policy);
      const peer = {
        id: randomUUID(),
        name: `moira-${"e".repeat(32)}`,
        status: "running" as const,
        agent: "shell" as const,
        workspaces: [],
        ports: [],
      };
      const inventory =
        observation === "occupied"
          ? [peer, { ...peer, id: randomUUID(), name: local.space.name }]
          : [peer];
      jest.spyOn(SbxRuntime.prototype, "list").mockImplementation(async () => {
        if (observation === "inventory-error")
          throw new LocalRefusal("LOCAL_COMMAND_TIMEOUT", "Controlled inventory failure");
        return inventory;
      });
      jest.spyOn(SbxRuntime.prototype, "stop").mockImplementation(async () => {
        throw new Error("No UUID: never stop by name");
      });
      jest.spyOn(SbxRuntime.prototype, "remove").mockImplementation(async () => {
        throw new Error("No UUID: never delete by name");
      });
      const owner = new RuntimeOwner(
        local.records,
        local.space.id,
        async () => {},
        async () => {},
      );
      if (observation === "absent") {
        await owner.manage(1, true);
        const deleted = await local.records.get(local.space.id);
        expect(deleted).toMatchObject({
          runtimeId: null,
          desiredState: "deleted",
          phase: "deleted",
        });
        await owner.manage(deleted!.generation, true);
        expect(await local.records.get(local.space.id)).toEqual(deleted);
      } else {
        await expect(owner.manage(1, true)).rejects.toMatchObject({
          code: observation === "occupied" ? "LOCAL_CREATE_UNKNOWN" : "LOCAL_COMMAND_TIMEOUT",
        });
        expect(await local.records.get(local.space.id)).toMatchObject({
          runtimeId: null,
          phase: "failed",
        });
      }
      expect(inventory[0]).toEqual(peer);
    },
  );
  test.each(["running", "stopped", "changed-network"])(
    "an active guard verifies the actual VM before accepting a %s start",
    async (state) => {
      const local = await fixture();
      let preparations = 0;
      local.manager.dependencies.storage = async () => {};
      local.manager.dependencies.brokerPorts = { http: 0, tunnel: 0 };
      const guard = {
        active: true,
        prepare: async () => {
          preparations++;
        },
        validate: async () => {
          if (state !== "running")
            throw new LocalRefusal(
              state === "stopped" ? "LOCAL_NOT_RUNNING" : "LOCAL_NETWORK_CHANGED",
              "Controlled observation",
            );
        },
        stop: async () => {},
      };
      local.manager.dependencies.guard = async () => ({
        active: true,
        stop: async () => {},
        observe: async () => [],
        retire: async () => {},
        remove: async () => {},
        space: async () => guard,
      });
      await local.manager.open();
      try {
        await local.manager.start(local.space.id);
        if (state === "changed-network")
          await expect(local.manager.start(local.space.id)).rejects.toMatchObject({
            code: "LOCAL_NETWORK_CHANGED",
          });
        else
          await expect(local.manager.start(local.space.id)).resolves.toMatchObject({
            runtimeId: local.space.runtimeId,
          });
        expect(preparations).toBe(state === "changed-network" ? 1 : 2);
      } finally {
        await local.manager.close();
      }
    },
  );
  test("an unsupported production worker platform refuses before any SDK home or VM startup", async () => {
    const state = await PrivateState.open(directory);
    const local = await localFixture(state);
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    try {
      const owner = new RuntimeDeviceOwner(local.records, local.policy);
      await expect(owner.open()).rejects.toMatchObject({
        code: "LOCAL_RUNTIME_WORKER_UNSUPPORTED",
      });
      await owner.stop();
      await expect(stat(owner.runtime.home)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await local.records.get(local.space.id)).toEqual(local.space);
    } finally {
      Object.defineProperty(process, "platform", descriptor);
    }
  });
  test("refuses credentials, query strings and non-HTTPS origins before transport", () => {
    for (const url of [
      "http://moira.example",
      "https://token@moira.example",
      "https://moira.example?token=x",
    ])
      expect(() => relayOrigin(url)).toThrow();
    expect(relayOrigin("https://moira.example/prefix/")).toBe("https://moira.example/prefix");
  });
  test("a lost enrollment response reuses the private credential and never sends local host paths", async () => {
    const state = await PrivateState.open(directory);
    const local = await localFixture(state);
    const requests: Array<Record<string, unknown>> = [];
    const relay = new LocalRelay(local.records, async (_url, options) => {
      const body = JSON.parse(String(options?.body));
      requests.push(body);
      if (requests.length === 1) throw new Error("Controlled lost enrollment response");
      return json({
        deviceId: local.policy.deviceId,
        userId: "fixture-owner",
        deviceGeneration: 1,
        connectionId: randomUUID(),
        status: "pending",
        policy: publicPolicy(local.policy),
      });
    });
    const pairing = randomUUID();
    const pairingToken = randomBytes(32).toString("base64url");
    await expect(relay.enroll("https://moira.example", pairing, pairingToken)).rejects.toThrow(
      "Device authority service is unavailable.",
    );
    await expect(
      relay.enroll("https://moira.example", pairing, pairingToken),
    ).resolves.toMatchObject({ status: "pending" });
    expect(requests[0].credential).toBe(requests[1].credential);
    expect(JSON.stringify(requests)).not.toContain(local.policy.runtime.binary);
    expect(JSON.stringify(requests)).not.toContain(local.policy.runtime.storageRoot);
    expect((await stat(join(directory, "connection.json"))).mode & 0o077).toBe(0);
  });
  test("read-only snapshot never adopts an SDK UUID by the name of a pending creation manifest", async () => {
    const state = await PrivateState.open(directory);
    const local = await localFixture(state);
    local.space.runtimeId = null;
    local.space.phase = "creating";
    await local.records.put(local.space);
    class ExternalInventory extends SbxRuntime {
      override async list() {
        return [
          {
            id: randomUUID(),
            name: local.space.name,
            agent: "shell" as const,
            status: "running" as const,
            workspaces: [],
            ports: [],
          },
        ];
      }
    }
    const manager = new LocalManager(local.records, {
      runtime: (policy) => adaptSbxRuntime(new ExternalInventory(policy)),
    });
    expect((await manager.snapshot()).spaces).toEqual([
      expect.objectContaining({
        id: local.space.id,
        state: "unknown",
        failure: "LOCAL_CREATE_UNKNOWN",
        phase: "creating",
        nativeStopConfirmed: false,
      }),
    ]);
    expect((await local.records.get(local.space.id))?.runtimeId).toBeNull();
    await expect(
      manager.create(local.space.repositoryId, "different-ref", local.space.operationMarker),
    ).rejects.toMatchObject({ code: "LOCAL_REPLAY_CONFLICT" });
  });
});
