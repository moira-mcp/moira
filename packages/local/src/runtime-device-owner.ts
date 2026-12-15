import { setTimeout as pause } from "node:timers/promises";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { LocalRefusal, physicalRuntimeProfile, type LocalPolicy } from "./policy.js";
import {
  LocalRecords,
  ownsStop,
  requireSpaceGrant,
  type LocalSpace,
  type LocalStop,
} from "./space-record.js";
import { FIXED_RUNTIME_OBSERVATION_MS, SbxRuntime, type ContainerIdentity } from "./sbx-runtime.js";
import { runProcess, type RunProcess, type ProcessRequest } from "./process.js";
import { DeviceRuntimeControl, RuntimeControl, type RuntimeCoverage } from "./runtime-control.js";
import { runtimeApiAsset } from "./assets.js";

/** Local device ownership; bootstrap is selected only by the fixed local CLI entry. */
export class RuntimeDeviceOwner {
  readonly runtime: SbxRuntime;
  private control: DeviceRuntimeControl;
  private launch?: RuntimeControl;
  private readonly controller = new AbortController();
  private readonly children = new Set<Promise<unknown>>();
  private opening = true;
  private stopping?: Promise<void>;
  private startup?: Promise<void>;
  private unknownStartup = false;
  private readonly preparations = new Map<string, { origin: LocalSpace; active: boolean }>();

  constructor(
    private readonly records: LocalRecords,
    private readonly initial: LocalPolicy,
    private readonly mode: "work" | "setup" | "cleanup" = "work",
    private readonly execute: RunProcess = runProcess,
  ) {
    this.control = this.createControl();
    this.runtime = new SbxRuntime(initial, this.run);
  }

  private get bootstrap(): boolean {
    return this.mode === "setup";
  }

  private createControl(): DeviceRuntimeControl {
    return new DeviceRuntimeControl(this.initial);
  }

  /** The native owner admits this prepare; a retained unknown create is never re-dispatched. */
  async prepareSpace<T>(spaceId: string, generation: number, work: () => Promise<T>): Promise<T> {
    if (this.mode === "cleanup")
      throw new LocalRefusal("LOCAL_UNAUTHORIZED", "The cleanup owner cannot prepare guest work.");
    await this.current();
    const space = await this.records.get(spaceId);
    if (!space || space.generation !== generation || space.desiredState !== "running")
      throw new LocalRefusal("LOCAL_GENERATION_CONFLICT", "Native preparation admission changed.");
    requireSpaceGrant(await this.records.policy(), space);
    const preparation = { origin: { ...space }, active: true };
    this.preparations.set(spaceId, preparation);
    try {
      return await work();
    } finally {
      // Keep the creator identity after cancellation: a lost API response may have a late native birth.
      // This only proves coverage, never a runtime UUID adoption or renewed work admission.
      preparation.active = false;
    }
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.children.add(work);
    void work.then(
      () => this.children.delete(work),
      () => this.children.delete(work),
    );
    return work;
  }

  private fixedObservation(request: ProcessRequest, names: ReadonlySet<string>): boolean {
    if (request.stdin || request.input) return false;
    const args = request.argv;
    if (request.binary === this.initial.runtime.binary) {
      return (
        (args.length === 1 && args[0] === "version") ||
        (args.length === 2 && args[0] === "ls" && args[1] === "--json") ||
        (args.length === 3 &&
          args[0] === "daemon" &&
          args[1] === "status" &&
          args[2] === "--json") ||
        (args.length === 3 &&
          args[0] === "settings" &&
          args[1] === "list" &&
          args[2] === "--json") ||
        (args.length === 4 &&
          args[0] === "settings" &&
          args[1] === "get" &&
          args[2] === "feature.network-user-prompts" &&
          args[3] === "--json") ||
        (args.length === 3 &&
          args[0] === "inspect" &&
          args[1] === "--json" &&
          names.has(args[2])) ||
        (args.length === 3 && args[0] === "policy" && args[1] === "ls" && args[2] === "--json") ||
        (args.length === 4 &&
          args[0] === "policy" &&
          args[1] === "ls" &&
          names.has(args[2]) &&
          args[3] === "--json")
      );
    }
    return (
      request.binary === process.execPath &&
      args.length === 5 &&
      args[0] === runtimeApiAsset() &&
      args[1] === this.runtime.home &&
      args[2] === this.runtime.environment.DOCKER_SANDBOXES_APP_NAME &&
      args[3] === "container-identity" &&
      names.has(args[4])
    );
  }

  private inventoryRead(
    control: DeviceRuntimeControl,
    request: ProcessRequest,
    names: ReadonlySet<string>,
    admission: () => Promise<void> = () => this.current(),
  ) {
    return this.track(
      (async () => {
        await admission();
        await control.assertDockerHeld();
        if (!this.fixedObservation(request, names))
          throw new LocalRefusal(
            "LOCAL_CONTROL_WORKER_UNVERIFIED",
            "Only fixed owned runtime metadata can use observation custody.",
          );
        const result = await this.execute({
          ...request,
          signal: request.signal
            ? AbortSignal.any([request.signal, this.controller.signal])
            : this.controller.signal,
        });
        await admission();
        await control.assertDockerHeld();
        return result;
      })(),
    );
  }

  /** Fixed metadata is not guest admission; its scope and native custody remain fresh. */
  async readRuntime(space: LocalSpace, request: ProcessRequest) {
    const names = new Set([space.name]);
    if (!this.fixedObservation(request, names)) return undefined;
    const admission = async () => {
      await this.current();
      const current = await this.records.get(space.id);
      if (
        !current ||
        current.generation !== space.generation ||
        current.name !== space.name ||
        current.runtimeId !== space.runtimeId ||
        current.repositoryId !== space.repositoryId ||
        current.operationMarker !== space.operationMarker ||
        current.desiredState !== "running"
      )
        throw new LocalRefusal(
          "LOCAL_GENERATION_CONFLICT",
          "The runtime observation admission changed.",
        );
      requireSpaceGrant(await this.records.policy(), current);
    };
    return this.inventoryRead(this.control, request, names, admission);
  }

  private async coverage(
    control: DeviceRuntimeControl,
    spaceId?: string,
    settling?: LocalStop,
  ): Promise<RuntimeCoverage[]> {
    await this.current();
    await control.assertDockerHeld();
    const names = new Set<string>();
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), FIXED_RUNTIME_OBSERVATION_MS);
    const observer = new SbxRuntime(
      this.initial,
      (request) => this.inventoryRead(control, { ...request, signal: deadline.signal }, names),
      () => this.runtime.prepareCredentials(),
    );
    try {
      const rows = await observer.list();
      if (
        rows.some(
          (row) =>
            !z.string().uuid().safeParse(row.id).success ||
            !/^moira-[a-f0-9]{32}$/.test(row.name) ||
            !["running", "stopped", "created", "starting", "stopping", "error"].includes(
              row.status,
            ),
        ) ||
        new Set(rows.map((row) => row.id)).size !== rows.length ||
        new Set(rows.map((row) => row.name)).size !== rows.length
      )
        throw new LocalRefusal(
          "LOCAL_CONTROL_WORKER_UNVERIFIED",
          "The SDK inventory is not a unique stable VM snapshot.",
        );
      for (const row of rows) names.add(row.name);
      const records = await this.records.list();
      const result: RuntimeCoverage[] = [];
      const target = spaceId ? records.find((record) => record.id === spaceId) : undefined;
      const selected = rows.filter((row) => !spaceId || row.name === target?.name);
      // Share a single deadline. A slow Engine read must not serialize peers or
      // turn an unobserved row into absence. Bound the number of child processes.
      const containers = new Map<string, ContainerIdentity>();
      const pending = selected.values();
      const inspect = async () => {
        for (const row of pending) {
          if (deadline.signal.aborted) break;
          try {
            // The signal cancels outstanding child reads. A completed read still
            // has to finish the post-read custody check, even at the deadline.
            containers.set(row.name, await observer.containerIdentity(row.name));
          } catch {
            // No identity means unknown. Recheck shared custody before projection.
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, selected.length) }, inspect));
      for (const row of selected) {
        const container = containers.get(row.name);
        const matching = records.filter(
          (record) => record.runtimeId === row.id && record.name === row.name,
        );
        const pending = records.filter(
          (record) => record.runtimeId === null && record.name === row.name,
        );
        if (matching.length > 1 || pending.length > 1)
          throw new LocalRefusal(
            "LOCAL_CONTROL_WORKER_UNVERIFIED",
            "The SDK identity maps to ambiguous durable records.",
          );
        const record = matching[0] ?? pending[0];
        const preparation = record ? this.preparations.get(record.id) : undefined;
        const origin = preparation?.origin;
        const ownPreparation = Boolean(
          record &&
          origin &&
          origin.name === record.name &&
          origin.repositoryId === record.repositoryId &&
          origin.operationMarker === record.operationMarker &&
          (record.generation === origin.generation ||
            (origin.runtimeId === null &&
              record.generation === origin.generation + 1 &&
              record.desiredState !== "running")),
        );
        const unadmittedTransition =
          (row.status === "starting" &&
            (!record ||
              !ownPreparation ||
              (!preparation!.active &&
                !(origin!.runtimeId === null && record.desiredState !== "running")))) ||
          (row.status === "stopping" && (!matching[0] || record!.desiredState === "running"));
        const inconsistent =
          !container ||
          row.status === "error" ||
          (row.status === "running" && container.state !== "running") ||
          (row.status === "stopped" && container.state !== "exited") ||
          (row.status === "created" && !["created", "exited"].includes(container.state)) ||
          (row.status === "starting" &&
            !["created", "running", "exited"].includes(container.state)) ||
          (row.status === "stopping" && !["running", "exited"].includes(container.state));
        result.push({
          runtimeId: row.id,
          name: row.name,
          containerId: container?.containerId,
          state: row.status as RuntimeCoverage["state"],
          generation: record?.generation,
          workerRequired: container?.state === "running",
          containerState: container?.state,
          observationUnknown: inconsistent || unadmittedTransition,
          creationGeneration:
            ownPreparation && origin!.runtimeId === null ? origin!.generation : undefined,
          stopIntent:
            record &&
            record.runtimeId === row.id &&
            (record.desiredState === "stopped" || record.desiredState === "deleted")
              ? {
                  generation: record.generation,
                  // A cold capture may already be bound at the stop generation.
                  // Only the explicit settlement of this original may finish it.
                  confirmedByOwner: !!settling && ownsStop(record, settling),
                  // Engine reads and kernel capture can outlive the observed stop.
                  isCurrent: async () => {
                    await this.current();
                    const latest = await this.records.get(record.id);
                    return (
                      latest?.generation === record.generation &&
                      latest.stopRequestId === record.stopRequestId &&
                      latest.desiredState === record.desiredState &&
                      latest.name === record.name &&
                      latest.runtimeId === record.runtimeId &&
                      latest.operationMarker === record.operationMarker &&
                      latest.repositoryId === record.repositoryId
                    );
                  },
                }
              : undefined,
        });
      }
      await this.current();
      await control.assertDockerHeld();
      return result;
    } catch (error) {
      if (error instanceof LocalRefusal && error.code !== "LOCAL_CONTAINER_UNKNOWN") throw error;
      throw new LocalRefusal(
        "LOCAL_CONTROL_WORKER_UNVERIFIED",
        "The fixed SDK container identity could not be verified.",
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async current(): Promise<void> {
    const policy = await this.records.policy();
    if (
      JSON.stringify(physicalRuntimeProfile(policy)) !==
      JSON.stringify(physicalRuntimeProfile(this.initial))
    )
      throw new LocalRefusal("LOCAL_RUNTIME_CHANGED", "The local runtime profile changed.");
    if (this.mode === "work" && !policy.enabled)
      throw new LocalRefusal("LOCAL_NOT_RUNNING", "Local work is disabled.");
    if (this.stopping || this.controller.signal.aborted)
      throw new LocalRefusal("LOCAL_NOT_RUNNING", "The local device is stopping.");
  }

  private readonly run: RunProcess = (request) => {
    const work = (async () => {
      await this.current();
      if (request.binary === process.execPath && request.argv[0] === runtimeApiAsset())
        await this.protect();
      if (request.binary === this.initial.runtime.binary) {
        const argv = request.argv;
        if (this.bootstrap && argv[0] === "daemon" && argv[1] === "start") {
          if (!this.launch?.active && !this.control.captured) await this.startDaemon(true);
          return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
        }
        if (this.bootstrap && argv.length === 2 && argv[0] === "daemon" && argv[1] === "restart") {
          await this.restart();
          return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
        }
        const startupRead =
          this.opening &&
          ((argv.length === 1 && argv[0] === "version") ||
            (argv.length === 3 &&
              argv[0] === "daemon" &&
              argv[1] === "status" &&
              argv[2] === "--json"));
        if (!startupRead) await this.protect();
      }
      return this.execute({
        ...request,
        signal: request.signal
          ? AbortSignal.any([request.signal, this.controller.signal])
          : this.controller.signal,
      });
    })();
    return this.track(work);
  };

  open(): Promise<void> {
    this.startup ??= (async () => {
      await this.current();
      if (process.platform !== "darwin")
        throw new LocalRefusal(
          "LOCAL_RUNTIME_WORKER_UNSUPPORTED",
          "This host lacks a verified kernel-identity capture contract for Docker Sandboxes VM workers.",
        );
      try {
        await this.control.protect();
      } catch (error) {
        if (!(error instanceof LocalRefusal) || error.code !== "LOCAL_CONTROL_ABSENT") throw error;
        this.control = this.createControl();
        await this.startDaemon(this.bootstrap);
      }
      this.opening = false;
      await this.current();
      if (!this.bootstrap) {
        await this.runtime.verifySettings();
        await this.runtime.verifyGlobalNetworkPolicy();
      }
    })();
    return this.startup;
  }

  private async startDaemon(initialize: boolean): Promise<void> {
    await this.current();
    await mkdir(this.runtime.home, { recursive: true, mode: 0o700 });
    await mkdir(join(this.runtime.home, "tmp"), { recursive: true, mode: 0o700 });
    await this.runtime.prepareCredentials();
    await this.runtime.validateExecutable();
    await this.runtime.verifyDaemonOwnership(true);
    await this.current();
    try {
      this.launch = await RuntimeControl.launch({
        root: this.runtime.home,
        executable: this.initial.runtime.binary,
        environment: this.runtime.environment,
        initialize,
      });
    } catch (error) {
      if (error instanceof LocalRefusal && error.code === "LOCAL_STOP_PENDING")
        this.unknownStartup = true;
      throw error;
    }
    for (;;) {
      await this.current();
      if (!this.launch.active)
        throw new LocalRefusal("LOCAL_RUNTIME_FAILED", "The owned daemon exited during startup.");
      const status = z
        .object({ status: z.enum(["running", "stopped"]) })
        .passthrough()
        .parse(
          JSON.parse((await this.runtime.call(["daemon", "status", "--json"])).toString("utf8")),
        );
      if (status.status === "running") break;
      await pause(25, undefined, { signal: this.controller.signal });
    }
    await this.control.protect();
  }

  private async restart(): Promise<void> {
    // No sibling SDK operation may overlap a deliberate local initializer restart.
    await this.control.stop();
    await this.launch?.stop();
    this.control = this.createControl();
    this.launch = undefined;
    this.opening = true;
    try {
      await this.startDaemon(false);
    } finally {
      this.opening = false;
    }
  }

  async protect(
    spaceId?: string,
    closure: boolean | { target?: LocalStop } = false,
  ): Promise<void> {
    await this.current();
    if (this.launch && !this.launch.active)
      throw new LocalRefusal("LOCAL_CONTROL_RETIRED", "The owned SDK incarnation retired.");
    await this.control.protect();
    await this.current();
    if (!spaceId) return;
    const space = await this.records.get(spaceId);
    if (!space)
      throw new LocalRefusal("LOCAL_OBSERVATION_UNKNOWN", "The owned VM manifest is unavailable.");
    // Only cleanup effects use this mode. Their caller fences the exact generation first;
    // completion still uses normal protection and requires kernel worker settlement.
    if (closure === true) return;
    const settlement = closure || undefined;
    if (
      settlement &&
      (space.desiredState === "running" ||
        (settlement.target && !ownsStop(space, settlement.target)))
    )
      throw new LocalRefusal("LOCAL_GENERATION_CONFLICT", "The stop target changed.");
    // Management only closes already admitted work; it never grants guest execution.
    const rows = await this.coverage(this.control, spaceId, settlement?.target).catch(async () => {
      await this.current();
      await this.control.assertDockerHeld();
      return undefined;
    });
    if (rows) await this.control.protect(rows);
    if (space.desiredState !== "running") {
      const own = rows?.find(
        (item) =>
          item.name === space.name && (!space.runtimeId || item.runtimeId === space.runtimeId),
      );
      if (
        (settlement &&
          (!rows ||
            (rows.length &&
              (!own ||
                own.observationUnknown ||
                (own.state !== "stopped" && own.state !== "created"))))) ||
        (own &&
          (own.containerState === "exited" || own.containerState === "created") &&
          this.control.hasConflictingWorker(own)) ||
        (own && !own.containerId) ||
        ((!own?.containerId || own.observationUnknown) &&
          space.runtimeId &&
          this.control.hasBoundWorker(space.runtimeId, space.name))
      )
        throw new LocalRefusal(
          "LOCAL_STOP_PENDING",
          "The exact native worker has not confirmed kernel settlement.",
        );
      return;
    }
    if (!rows)
      throw new LocalRefusal(
        "LOCAL_OBSERVATION_UNKNOWN",
        "The SDK could not verify this VM; its captured peers remain preserved.",
      );
    const row = rows.find((item) => item.name === space.name);
    if (!row && !space.runtimeId && space.phase === "creating") return;
    if (
      !row ||
      (space.runtimeId && row.runtimeId !== space.runtimeId) ||
      row.observationUnknown ||
      (row.workerRequired && (!row.containerId || !this.control.holdsWorker(row.containerId)))
    )
      throw new LocalRefusal(
        "LOCAL_OBSERVATION_UNKNOWN",
        "This VM has no matching fresh metadata and held native worker; check its state again.",
      );
    if (!space.runtimeId && !this.preparations.get(spaceId)?.active)
      throw new LocalRefusal(
        "LOCAL_OBSERVATION_UNKNOWN",
        "An unknown creation cannot admit new native work.",
      );
  }

  async observe(spaceId?: string) {
    await this.protect();
    await this.runtime.verifySettings();
    await this.runtime.verifyGlobalNetworkPolicy();
    let rows: RuntimeCoverage[];
    try {
      // A management-only owner has no work admissions to index surviving peer workers.
      // Read their fixed SDK identities for custody, then project only the addressed VM.
      rows = await this.coverage(this.control, this.mode === "cleanup" ? undefined : spaceId);
      await this.control.protect(rows);
    } catch {
      await this.current();
      await this.control.assertDockerHeld();
      throw new LocalRefusal(
        "LOCAL_OBSERVATION_UNKNOWN",
        "The SDK could not confirm VM metadata. Native custody is retained; inspect this same VM.",
      );
    }
    const records = await this.records.list();
    if (this.mode === "cleanup" && spaceId) {
      const target = records.find((record) => record.id === spaceId);
      rows = rows.filter((row) => row.name === target?.name);
    }
    if (
      this.control.hasUnindexedWorkers(
        new Set(rows.flatMap((row) => (row.containerId ? [row.containerId] : []))),
        spaceId
          ? records
              .filter((record) => record.id !== spaceId && record.runtimeId)
              .map((record) => ({ runtimeId: record.runtimeId!, name: record.name }))
          : [],
      )
    ) {
      // Missing metadata is projected only onto missing durable identities. Healthy indexed
      // peers remain observable; native custody never invents a UUID or adopts a saved name.
      for (const space of records.filter((record) => !spaceId || record.id === spaceId))
        if (
          space.runtimeId &&
          !rows.some((row) => row.runtimeId === space.runtimeId && row.name === space.name)
        )
          rows.push({
            runtimeId: space.runtimeId,
            name: space.name,
            state: "error",
            observationUnknown: true,
          });
    }
    return rows.map((row) => {
      const required = row.workerRequired === true;
      // A newly created VM can legitimately retain its worker. Once a stop
      // is requested that same observation cannot establish shutdown.
      const inactive = row.state === "stopped" || row.state === "created";
      const unknown =
        row.observationUnknown ||
        (required && (!row.containerId || !this.control.holdsWorker(row.containerId))) ||
        (inactive &&
          this.control.hasConflictingWorker(row, row.state === "created" && !row.stopIntent));
      return {
        id: row.runtimeId,
        name: row.name,
        status: unknown ? ("unknown" as const) : row.state,
        ...(inactive && !unknown && row.stopIntent
          ? { settledStopGeneration: row.stopIntent.generation }
          : {}),
        ...(unknown ? { failure: "LOCAL_OBSERVATION_UNKNOWN" } : {}),
      };
    });
  }

  prepareCredentials(): Promise<void> {
    return this.runtime.prepareCredentials();
  }

  revoke(): void {
    this.controller.abort();
  }

  /** Drop observations without declaring or causing physical shutdown. */
  async release(): Promise<void> {
    this.revoke();
    await Promise.allSettled([...this.children]);
    await this.startup?.catch(() => undefined);
    const results = await Promise.allSettled([
      this.control.release(),
      ...(this.launch ? [this.launch.release()] : []),
    ]);
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length)
      throw new AggregateError(
        failures.map((result) => result.reason),
        "Native observation release is unconfirmed.",
      );
  }

  stop(): Promise<void> {
    this.stopping ??= (async () => {
      this.revoke();
      await Promise.allSettled([...this.children]);
      await this.startup?.catch(() => undefined);
      let unknown = false;
      {
        try {
          await this.control.captureForShutdown();
        } catch (error) {
          if (!(error instanceof LocalRefusal) || error.code !== "LOCAL_CONTROL_ABSENT")
            unknown = true;
        }
      }
      const results = await Promise.allSettled([
        ...(this.control.captured ? [this.control.stop()] : []),
        ...(this.launch ? [this.launch.stop()] : []),
      ]);
      {
        const remaining = new DeviceRuntimeControl(this.initial);
        try {
          await remaining.captureForShutdown();
          await remaining.stop();
        } catch (error) {
          if (!(error instanceof LocalRefusal) || error.code !== "LOCAL_CONTROL_ABSENT")
            unknown = true;
        } finally {
          await remaining.release().catch(() => {
            unknown = true;
          });
        }
      }
      if (unknown || this.unknownStartup || results.some((result) => result.status === "rejected"))
        throw new LocalRefusal("LOCAL_STOP_PENDING", "Owned kernel processes did not settle.");
    })();
    return this.stopping;
  }
}
