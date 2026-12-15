import { PassThrough } from "node:stream";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { LocalRefusal, type LocalPolicy } from "./policy.js";
import { runProcess, type ProcessResult } from "./process.js";
import { SbxRuntime } from "./sbx-runtime.js";
import { runtimeControlAsset } from "./assets.js";

/** Locally selected kernel peers. This contract is never deserialized from a cloud request. */
export interface RuntimeControlIdentity {
  root: string;
  executable: string;
  sockets: readonly string[];
  /** Fixed Darwin SDK worker mode; its executable is derived in the native helper. */
  transport?: "vm";
}
interface RuntimeLaunchIdentity {
  root: string;
  executable: string;
  environment: Readonly<Record<string, string>>;
  initialize: boolean;
}

/** An unchanged directory entry is necessary to use this scan's absence hint. */
async function socketEntry(path: string): Promise<string | undefined> {
  const stat = await lstat(path, { bigint: true }).catch(() => undefined);
  return stat?.isSocket()
    ? `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mode}:${stat.uid}`
    : undefined;
}

async function absentVmEntries(identity: RuntimeControlIdentity): Promise<Map<string, string>> {
  const absent = new Map<string, string>();
  if (!identity.sockets.length) return absent;
  const entries = await Promise.all(identity.sockets.map(socketEntry));
  try {
    const result = await runProcess({
      binary: runtimeControlAsset(),
      argv: ["--vm-absent", identity.root, identity.executable, ...identity.sockets],
      cwd: identity.root,
      env: {},
      timeoutMs: null,
      // One byte per supplied path and its terminating newline; no custody frames.
      maxBytes: identity.sockets.length + 1,
    });
    const bitmap = result.stdout.toString("utf8");
    if (
      result.exitCode !== 0 ||
      bitmap.length !== identity.sockets.length + 1 ||
      !/^[01]+\n$/.test(bitmap)
    )
      return absent;
    identity.sockets.forEach((socket, index) => {
      const entry = entries[index];
      if (bitmap[index] === "0" && entry !== undefined) absent.set(socket, entry);
    });
  } catch {
    // A failed candidate filter does not suppress the ordinary native inventory.
  }
  return absent;
}

export interface RuntimeCoverage {
  runtimeId: string;
  name: string;
  containerId?: string;
  state: "running" | "stopped" | "created" | "starting" | "stopping" | "error";
  workerRequired?: boolean;
  /** The actual native creator's original durable generation, not an adopted SDK identity. */
  creationGeneration?: number;
  containerState?: "created" | "running" | "paused" | "restarting" | "removing" | "exited" | "dead";
  observationUnknown?: boolean;
  generation?: number;
  stopIntent?: {
    generation: number;
    confirmedByOwner?: boolean;
    isCurrent: () => Promise<boolean>;
  };
}
interface CapturedBinding {
  runtimeId: string;
  name: string;
  generation?: number;
}

/** Fixed private SDK control paths; unknown executables are refused by the native capture. */
export class DeviceRuntimeControl {
  private readonly controls = new Map<string, RuntimeControl>();
  private tail: Promise<void> = Promise.resolve();
  private stopping?: Promise<void>;
  private releasing?: Promise<void>;
  private retired = false;
  private readonly bindings = new Map<string, CapturedBinding>();
  constructor(
    private readonly policy: LocalPolicy,
    private readonly readCoverage?: (control: DeviceRuntimeControl) => Promise<RuntimeCoverage[]>,
  ) {}

  async assertDaemonHeld(): Promise<void> {
    const context = new SbxRuntime(this.policy);
    const socket = join(
      context.home,
      ".sbx",
      `run_${context.environment.DOCKER_SANDBOXES_APP_NAME}`,
      "d",
      "sandboxd.sock",
    );
    if (this.stopping || this.retired || !this.controls.get(socket)?.active)
      throw new LocalRefusal(
        "LOCAL_CONTROL_RETIRED",
        "The captured daemon incarnation is no longer held.",
      );
    await this.controls.get(socket)!.check();
  }

  async assertDockerHeld(): Promise<void> {
    await this.assertDaemonHeld();
    const context = new SbxRuntime(this.policy);
    const socket = join(
      context.home,
      ".sbx",
      `run_${context.environment.DOCKER_SANDBOXES_APP_NAME}`,
      "d",
      "docker.sock",
    );
    const control = this.controls.get(socket);
    if (!control?.active)
      throw new LocalRefusal(
        "LOCAL_CONTROL_RETIRED",
        "The captured SDK Engine incarnation is no longer held.",
      );
    await control.check();
  }

  get captured(): boolean {
    return this.controls.size > 0;
  }

  /** Physical custody only. SDK resource names and UUIDs never admit a new incarnation here. */
  holdsWorker(containerId: string): boolean {
    return [...this.controls.values()].some(
      (control) => control.containerId === containerId && control.active,
    );
  }

  hasWorker(containerId: string): boolean {
    return [...this.controls.values()].some((control) => control.containerId === containerId);
  }

  hasBoundWorker(runtimeId: string, name: string): boolean {
    return [...this.bindings].some(
      ([containerId, binding]) =>
        binding.runtimeId === runtimeId && binding.name === name && this.hasWorker(containerId),
    );
  }

  /** A socket prefix can block an observation, but never establishes ownership. */
  hasConflictingWorker(row: RuntimeCoverage, allowExactCreated = false): boolean {
    return [...this.controls.values()].some((control) => {
      const id = control.containerId;
      if (!id) return false;
      const binding = this.bindings.get(id);
      const bound = binding?.runtimeId === row.runtimeId && binding.name === row.name;
      if (allowExactCreated && bound && control.active && id === row.containerId) return false;
      return bound || id.slice(0, 12) === row.containerId?.slice(0, 12);
    });
  }

  hasUnindexedWorkers(
    containerIds: ReadonlySet<string>,
    knownOthers: readonly { runtimeId: string; name: string }[] = [],
  ): boolean {
    return [...this.controls.values()].some((control) => {
      if (!control.containerId || containerIds.has(control.containerId)) return false;
      const binding = this.bindings.get(control.containerId);
      return (
        !binding ||
        !knownOthers.some(
          (other) => other.runtimeId === binding.runtimeId && other.name === binding.name,
        )
      );
    });
  }

  private capture(shutdown: boolean, rows: RuntimeCoverage[] = []): Promise<void> {
    const work = this.tail.then(async () => {
      if (this.stopping || (!shutdown && this.retired))
        throw new LocalRefusal("LOCAL_CONTROL_RETIRED", "The owned runtime incarnation changed.");
      const context = new SbxRuntime(this.policy);
      const root = context.home;
      const namespace = context.environment.DOCKER_SANDBOXES_APP_NAME;
      const directory = join(root, ".sbx", `run_${namespace}`);
      const entries = await readdir(directory, { withFileTypes: true }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT")
            throw new LocalRefusal(
              "LOCAL_CONTROL_ABSENT",
              "The private runtime control directory is absent.",
            );
          throw error;
        },
      );
      const daemonSocket = join(directory, "d", "sandboxd.sock");
      const dockerSocket = join(directory, "d", "docker.sock");
      const sockets = [
        daemonSocket,
        dockerSocket,
        ...entries
          .filter((entry) => entry.isSocket() && /^[a-f0-9]{12}-vm\.sock$/.test(entry.name))
          .map((entry) => join(directory, entry.name)),
      ];
      const absent = await absentVmEntries({
        root,
        executable: this.policy.runtime.binary,
        sockets: sockets.slice(2).filter((socket) => !this.controls.has(socket)),
        transport: "vm",
      });
      for (const socket of sockets) {
        const entry = absent.get(socket);
        if (entry !== undefined && (await socketEntry(socket)) === entry) continue;
        const existing = this.controls.get(socket);
        if (existing) {
          if (!shutdown || existing.active) continue;
          await existing.stop();
          this.controls.delete(socket);
        }
        const control = await RuntimeControl.capture({
          root,
          executable: this.policy.runtime.binary,
          sockets: [socket],
          transport: socket === daemonSocket || socket === dockerSocket ? undefined : "vm",
        }).catch(async (error: unknown) => {
          if (error instanceof LocalRefusal && error.code === "LOCAL_CONTROL_ABSENT") {
            if (socket === daemonSocket && !shutdown) throw error;
            if (socket === dockerSocket && !shutdown)
              throw new LocalRefusal(
                "LOCAL_CONTROL_WORKER_UNVERIFIED",
                "The SDK Engine endpoint is absent.",
              );
            return undefined;
          }
          if (socket !== daemonSocket && socket !== dockerSocket && !shutdown) return undefined;
          throw error;
        });
        if (!control) continue;
        this.controls.set(socket, control);
        if (this.stopping) {
          await control.stop();
          throw new LocalRefusal("LOCAL_NOT_RUNNING", "Runtime work was revoked during capture.");
        }
      }
      if (shutdown) {
        this.retired = true;
        if (!this.controls.size)
          throw new LocalRefusal(
            "LOCAL_CONTROL_ABSENT",
            "The complete private kernel endpoint set is absent.",
          );
        return;
      }
      await this.assertDockerHeld();
      await this.assertDockerHeld();
      if (
        new Set(rows.map((row) => row.runtimeId)).size !== rows.length ||
        new Set(rows.map((row) => row.name)).size !== rows.length ||
        new Set(rows.filter((row) => row.containerId).map((row) => row.containerId)).size !==
          rows.filter((row) => row.containerId).length
      )
        rows = [];
      const byContainer = new Map(
        rows.filter((row) => row.containerId).map((row) => [row.containerId!, row]),
      );
      // Workers can be born after the directory scan. Capture their exact Engine CID endpoint
      // using the existing kernel helper; its returned CID and incarnation must agree.
      for (const row of rows.filter((item) => item.workerRequired ?? item.state === "running")) {
        if (!row.containerId) continue;
        const existing = [...this.controls.values()].find(
          (control) => control.containerId === row.containerId,
        );
        if (existing?.active) continue;
        if (existing) continue;
        const socket = join(directory, `${row.containerId.slice(0, 12)}-vm.sock`);
        // A metadata CID mismatch cannot supersede custody of the socket's actual peer.
        if (this.controls.has(socket)) continue;
        const control = await RuntimeControl.capture({
          root,
          executable: this.policy.runtime.binary,
          sockets: [socket],
          transport: "vm",
        }).catch(() => undefined);
        if (!control) continue;
        // The helper attests the physical incarnation. A different SDK CID is only an
        // unverifiable metadata row, never authority to stop or forget this worker.
        this.controls.set(socket, control);
      }
      for (const [socket, control] of this.controls) {
        if (socket === daemonSocket || socket === dockerSocket) continue;
        const id = control.containerId;
        const row = id ? byContainer.get(id) : undefined;
        let binding = id ? this.bindings.get(id) : undefined;
        if (!id)
          throw new LocalRefusal(
            "LOCAL_CONTROL_WORKER_UNVERIFIED",
            "The held native worker has no verified kernel container identity.",
          );
        const indexed =
          row && (!binding || (binding.runtimeId === row.runtimeId && binding.name === row.name));
        if (!binding && indexed && row.creationGeneration !== undefined) {
          binding = {
            runtimeId: row.runtimeId,
            name: row.name,
            generation: row.creationGeneration,
          };
          this.bindings.set(id, binding);
        }
        // An explicit newer stop retains its original attested binding even if
        // current SDK container metadata contradicts the captured kernel CID.
        // That metadata never selects a replacement handle or establishes a binding.
        const stopRow = binding
          ? rows.find((item) => item.runtimeId === binding.runtimeId && item.name === binding.name)
          : undefined;
        if (
          binding?.generation !== undefined &&
          stopRow?.stopIntent &&
          (stopRow.stopIntent.generation > binding.generation ||
            (stopRow.stopIntent.confirmedByOwner &&
              stopRow.stopIntent.generation === binding.generation &&
              stopRow.containerId === id &&
              !stopRow.observationUnknown)) &&
          (stopRow.containerState === "exited" ||
            stopRow.containerState === "created" ||
            (stopRow.containerState === undefined &&
              (stopRow.state === "stopped" || stopRow.state === "created"))) &&
          (await stopRow.stopIntent.isCurrent())
        ) {
          try {
            await control.stop();
          } catch {
            continue;
          }
          this.controls.delete(socket);
          this.bindings.delete(id);
          continue;
        }
        // A retired observation still holds the original identities for explicit stop.
        // Metadata refresh must neither signal those peers nor discard their custody.
        if (!control.active) continue;
        try {
          await control.check();
        } catch {
          continue;
        }
        if (!binding && indexed)
          this.bindings.set(id, {
            runtimeId: row.runtimeId,
            name: row.name,
            generation: row.generation,
          });
        else if (
          binding &&
          indexed &&
          binding.generation === undefined &&
          row.generation !== undefined
        )
          binding.generation = row.generation;
      }
    });
    // A refused observation cannot revoke custody already held for another peer.
    // Preserve both the handles and their bindings for a later observation or explicit stop.
    this.tail = work.catch(() => undefined);
    return work;
  }

  async protect(rows?: RuntimeCoverage[]): Promise<void> {
    if (rows !== undefined) return this.capture(false, rows);
    await this.capture(false);
    // SDK observation never owns the shared kernel-custody serialization boundary.
    if (this.readCoverage) {
      let coverage: RuntimeCoverage[] = [];
      try {
        coverage = await this.readCoverage(this);
      } catch {
        await this.assertDockerHeld();
      }
      await this.capture(false, coverage);
    }
  }

  /** Closure only: captures fixed kernel peers without SDK credentials or work admission. */
  captureForShutdown(): Promise<void> {
    return this.capture(true);
  }

  stop(): Promise<void> {
    if (this.releasing)
      return Promise.reject(
        new LocalRefusal(
          "LOCAL_STOP_PENDING",
          "Released custody cannot confirm physical shutdown.",
        ),
      );
    this.stopping ??= (async () => {
      await this.tail;
      const results = await Promise.allSettled([...this.controls.values()].map((c) => c.stop()));
      if (!this.controls.size || results.some((result) => result.status === "rejected"))
        throw new LocalRefusal("LOCAL_STOP_PENDING", "Kernel runtime shutdown is unconfirmed.");
    })();
    return this.stopping;
  }

  /** Relinquish observation only; this is never a physical settlement receipt. */
  release(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.retired = true;
    this.releasing ??= (async () => {
      await this.tail;
      const results = await Promise.allSettled(
        [...this.controls.values()].map((control) => control.release()),
      );
      if (results.some((result) => result.status === "rejected"))
        throw new LocalRefusal(
          "LOCAL_CONTROL_RELEASE_UNCONFIRMED",
          "Native observation release is unconfirmed; physical shutdown is not confirmed.",
        );
      this.controls.clear();
      this.bindings.clear();
    })();
    return this.releasing;
  }
}

/** Hold audit tokens/pidfds; observation release never signals the captured incarnation. */
export class RuntimeControl {
  private readonly input = new PassThrough();
  private completion: Promise<ProcessResult>;
  private stopping?: Promise<void>;
  private releasing?: Promise<void>;
  private alive = true;
  private checkTail: Promise<void> = Promise.resolve();
  private acknowledge?: () => void;
  private rejectCheck?: (error: Error) => void;
  private container?: string;
  private constructor(
    identity: RuntimeControlIdentity | RuntimeLaunchIdentity,
    ready: (value: void) => void,
  ) {
    let frame = "";
    this.completion = runProcess({
      binary: runtimeControlAsset(),
      argv:
        "sockets" in identity
          ? [
              ...(identity.transport === "vm" ? ["--vm"] : []),
              identity.root,
              identity.executable,
              ...identity.sockets,
            ]
          : [identity.initialize ? "--initialize" : "--launch", identity.root, identity.executable],
      cwd: identity.root,
      env: "environment" in identity ? identity.environment : {},
      input: this.input,
      timeoutMs: null,
      maxBytes: 1024,
      retainOutput: true,
      onStdout: (chunk) => {
        frame += chunk.toString("utf8");
        for (;;) {
          const newline = frame.indexOf("\n");
          if (newline < 0) break;
          const line = frame.slice(0, newline);
          frame = frame.slice(newline + 1);
          if (line === '{"ready":true}') ready();
          else if (/^\{"ready":true,"containerId":"[a-f0-9]{64}"\}$/.test(line)) {
            this.container = JSON.parse(line).containerId;
            ready();
          } else if (line === '{"held":true}') this.acknowledge?.();
          else if (line === '{"retired":true}') {
            this.alive = false;
            this.rejectCheck?.(
              new LocalRefusal("LOCAL_CONTROL_RETIRED", "The captured incarnation retired."),
            );
          } else if (line !== '{"settled":true}' && line !== '{"released":true}')
            throw new Error("Invalid fixed control response");
        }
        if (frame.length > 1024) throw new Error("Control response exceeds its bound");
      },
    });
    void this.completion.then(
      () => {
        this.alive = false;
      },
      () => {
        this.alive = false;
      },
    );
  }

  get active(): boolean {
    return this.alive && !this.stopping && !this.releasing;
  }

  get containerId(): string | undefined {
    return this.container;
  }

  check(): Promise<void> {
    const work = this.checkTail.then(async () => {
      if (!this.active)
        throw new LocalRefusal("LOCAL_CONTROL_RETIRED", "The captured incarnation retired.");
      const acknowledgement = new Promise<void>((done, reject) => {
        this.acknowledge = done;
        this.rejectCheck = reject;
      });
      this.input.write("check\n");
      try {
        await Promise.race([
          acknowledgement,
          this.completion.then(() => {
            throw new LocalRefusal(
              "LOCAL_CONTROL_RETIRED",
              "The captured incarnation retired before confirmation.",
            );
          }),
        ]);
        if (!this.active)
          throw new LocalRefusal("LOCAL_CONTROL_RETIRED", "The captured incarnation retired.");
      } finally {
        this.acknowledge = undefined;
        this.rejectCheck = undefined;
      }
    });
    this.checkTail = work.catch(() => undefined);
    return work;
  }

  static async capture(identity: RuntimeControlIdentity): Promise<RuntimeControl> {
    if (!identity.sockets.length || identity.sockets.length > 32)
      throw new LocalRefusal("LOCAL_CONTROL_UNOWNED", "No bounded owned runtime peer set.");
    if (identity.transport === "vm" && identity.sockets.length !== 1)
      throw new LocalRefusal(
        "LOCAL_CONTROL_UNOWNED",
        "One VM incarnation is required per watcher.",
      );
    return this.start(identity);
  }

  static launch(identity: RuntimeLaunchIdentity): Promise<RuntimeControl> {
    return this.start(identity);
  }

  private static async start(
    identity: RuntimeControlIdentity | RuntimeLaunchIdentity,
  ): Promise<RuntimeControl> {
    let ready!: () => void;
    const readiness = new Promise<void>((done) => {
      ready = done;
    });
    const owner = new RuntimeControl(identity, ready);
    // The native helper owns bounded capture and refusal cleanup. A parallel JS
    // timer can expire before its valid deadline plus spawn/IPC delivery.
    try {
      await Promise.race([
        readiness,
        owner.completion.then((result) => {
          throw new LocalRefusal(
            result.exitCode === 3
              ? "LOCAL_STOP_PENDING"
              : result.exitCode === 4
                ? "LOCAL_CONTROL_ABSENT"
                : "LOCAL_CONTROL_UNOWNED",
            "Kernel runtime ownership was refused.",
          );
        }),
      ]);
      return owner;
    } catch (error) {
      owner.input.end();
      await owner.completion.catch(() => undefined);
      throw error;
    }
  }

  /** Call only after all SDK work children have been cancelled and reaped. */
  stop(): Promise<void> {
    if (this.releasing)
      return Promise.reject(
        new LocalRefusal(
          "LOCAL_STOP_PENDING",
          "Released custody cannot confirm physical shutdown.",
        ),
      );
    this.stopping ??= (async () => {
      this.input.end("stop\n");
      const result = await this.completion;
      if (result.exitCode !== 0 || !result.stdout.toString("utf8").endsWith('{"settled":true}\n'))
        throw new LocalRefusal("LOCAL_STOP_PENDING", "Captured runtime processes did not exit.");
    })();
    return this.stopping;
  }

  release(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.releasing ??= (async () => {
      this.input.end("release\n");
      const result = await this.completion;
      if (result.exitCode !== 0 || !result.stdout.toString("utf8").endsWith('{"released":true}\n'))
        throw new LocalRefusal(
          "LOCAL_CONTROL_RELEASE_UNCONFIRMED",
          "Captured observation release is unconfirmed.",
        );
    })();
    return this.releasing;
  }
}
