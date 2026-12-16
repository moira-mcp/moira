import { afterEach, expect, jest, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBrokerTunnel } from "../../../packages/local/src/broker-tunnel.js";
import { PrivateState } from "../../../packages/local/src/private-state.js";
import { DeviceRuntimeControl } from "../../../packages/local/src/runtime-control.js";
import { RuntimeDeviceOwner } from "../../../packages/local/src/runtime-device-owner.js";
import { SbxRuntime } from "../../../packages/local/src/sbx-runtime.js";
import { localFixture } from "../../integration/local/fixtures.js";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test("one inventory preserves the healthy VM when the first Engine lookup stalls", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moira-observe-")));
  const stalled = barrier();
  const ready = barrier();
  const release = barrier();
  try {
    const { policy, records, space } = await localFixture(await PrivateState.open(root));
    const slow = { ...space, runtimeId: randomUUID() };
    const peer = {
      ...space,
      id: randomUUID(),
      name: `moira-${randomUUID().replaceAll("-", "")}`,
      runtimeId: randomUUID(),
      operationMarker: `moira-${"c".repeat(24)}`,
    };
    await records.put(slow);
    await records.put(peer);
    jest.spyOn(DeviceRuntimeControl.prototype, "protect").mockResolvedValue(undefined);
    jest.spyOn(DeviceRuntimeControl.prototype, "assertDockerHeld").mockResolvedValue(undefined);
    jest.spyOn(DeviceRuntimeControl.prototype, "holdsWorker").mockReturnValue(true);
    jest.spyOn(DeviceRuntimeControl.prototype, "hasUnindexedWorkers").mockReturnValue(false);
    jest.spyOn(SbxRuntime.prototype, "verifySettings").mockResolvedValue(undefined);
    jest.spyOn(SbxRuntime.prototype, "verifyGlobalNetworkPolicy").mockResolvedValue(undefined);
    jest.spyOn(SbxRuntime.prototype, "prepareCredentials").mockResolvedValue(undefined);
    const owner = new RuntimeDeviceOwner(records, policy, "work", async (request) => {
      const ok = (data: unknown) => ({
        exitCode: 0,
        stdout: Buffer.from(JSON.stringify(data)),
        stderr: Buffer.alloc(0),
      });
      if (request.argv[0] === "ls")
        return ok({
          sandboxes: [slow, peer].map((s) => ({
            id: s.runtimeId,
            name: s.name,
            status: "running",
            agent: "shell",
          })),
        });
      const name = request.argv[4];
      if (name === slow.name) {
        stalled.resolve();
        request.signal?.addEventListener("abort", () => release.resolve(), { once: true });
        await release.promise;
        throw new Error("Observation interrupted");
      }
      ready.resolve();
      return ok({ name, state: "running", containerId: "e".repeat(64) });
    });
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
    const listing = owner.observe();
    try {
      await stalled.promise;
      await ready.promise;
      await jest.advanceTimersByTimeAsync(30_000);
      expect(await listing).toEqual([
        {
          id: slow.runtimeId,
          name: slow.name,
          status: "unknown",
          failure: "LOCAL_OBSERVATION_UNKNOWN",
        },
        { id: peer.runtimeId, name: peer.name, status: "running" },
      ]);
    } finally {
      release.resolve();
      await owner.release();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a second profile cannot take an occupied broker port and gets an actionable diagnostic", async () => {
  const owner = await startBrokerTunnel(0);
  try {
    await expect(startBrokerTunnel(0, owner.port)).rejects.toMatchObject({
      code: "LOCAL_BROKER_PORT_IN_USE",
      message: expect.stringContaining(String(owner.port)),
    });
  } finally {
    await owner.close();
  }
});
