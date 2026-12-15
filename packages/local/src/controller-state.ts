import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "../../shared/src/utils/canonical-json.js";
import {
  controllerIdentitySchema,
  controllerRequestIdSchema,
  controllerOperationDescriptorSchema,
  controllerOperationFindSchema,
  controllerOperationSchema,
  controllerOperationPhaseSchema,
  githubControllerResourceSchema,
  githubPreparedCreateSchema,
  githubProvisionProofSchema,
  type GitHubPreparedCreate,
  type GitHubProvisionProof,
  providerFailureSchema,
  type GitHubControllerResource,
  type ControllerIdentity,
  type ControllerOperation,
} from "../../shared/src/codespaces/local-controller-protocol.js";
import {
  LocalRecords,
  localStopSchema,
  matchesStop,
  type LocalStop,
  type LocalSpace,
} from "./space-record.js";
import { LocalRefusal } from "./policy.js";
import { operationState } from "../../shared/src/codespaces/workspace-operation-state.mjs";
import { encodeReference } from "../../shared/src/codespaces/workspace-references.mjs";
import { processCustodyWitnessSchema, type ProcessCustodyWitness } from "./process-custody.js";

export const controllerBindingSchema = controllerIdentitySchema
  .extend({
    resourceId: z.string().uuid(),
    resourceGeneration: z.number().int().positive(),
    routeGeneration: z.number().int().positive().optional(),
    repositoryId: z.string().uuid(),
    operationMarker: z.string().regex(/^moira-[a-f0-9]{24}$/),
    localSpaceId: z.string().uuid().nullable(),
    localGeneration: z.number().int().positive().nullable(),
    creationClosed: z.boolean().default(false),
  })
  .strict();
const activeIndexKey = "controller-active-operations.json";
const activeIndexSchema = z
  .object({
    version: z.literal(1),
    requestIds: z
      .array(controllerRequestIdSchema)
      .refine((ids) => new Set(ids).size === ids.length, "Duplicate active controller operation"),
  })
  .strict();
export type ControllerBinding = z.infer<typeof controllerBindingSchema>;
const githubBindingSchema = githubControllerResourceSchema
  .extend({
    ...controllerIdentitySchema.shape,
    setupRequestId: controllerRequestIdSchema.optional(),
  })
  .strict();
export type ControllerGitHubBinding = z.infer<typeof githubBindingSchema>;
const operationSchema = z
  .object({
    requestId: controllerRequestIdSchema,
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    identity: controllerIdentitySchema,
    resourceId: z.string().uuid().optional(),
    descriptor: controllerOperationDescriptorSchema.optional(),
    state: z.enum(["accepted", "completed"]),
    outcome: z.unknown().optional(),
    originalOutcome: z.unknown().optional(),
    preparedCreate: githubPreparedCreateSchema.optional(),
    enrollmentProof: githubProvisionProofSchema.optional(),
    custody: z
      .object({
        securityRequestId: controllerRequestIdSchema,
        witnesses: z.array(processCustodyWitnessSchema),
      })
      .strict()
      .optional(),
    phase: controllerOperationPhaseSchema.refine((phase) => !phase.superseded).optional(),
    localStop: localStopSchema.optional(),
  })
  .strict();
type OperationRecord = z.infer<typeof operationSchema>;
const operationDigest = (input: unknown) =>
  createHash("sha256").update(canonicalJson(input)).digest("hex");
const sameIdentity = (left: ControllerIdentity, right: ControllerIdentity) =>
  (["userId", "deviceId", "deviceGeneration", "connectionId"] as const).every(
    (key) => left[key] === right[key],
  );

export interface ControllerRunOptions {
  /** Return the durable original admission without waiting for its physical effect. */
  waitForCompletion?: boolean;
}

/** New controller records never execute an archived relay request. */
export class ControllerState {
  private pending = new Map<string, Promise<ControllerOperation>>();
  private tail: Promise<unknown> = Promise.resolve();
  constructor(readonly records: LocalRecords) {}
  private serial<T>(action: () => Promise<T>): Promise<T> {
    const work = this.tail.catch(() => undefined).then(action);
    this.tail = work;
    return work;
  }
  private unresolved(entry: OperationRecord): boolean {
    const outcome = controllerOperationSchema.shape.outcome.safeParse(entry.outcome);
    return (
      entry.state === "accepted" ||
      !outcome.success ||
      !outcome.data ||
      operationState({ state: entry.state, outcome: outcome.data }) === "unconfirmed"
    );
  }
  private async indexedOriginal(requestId: string): Promise<OperationRecord> {
    const entry = await this.records.state.read(
      `controller-operation-${requestId}.json`,
      operationSchema.parse,
    );
    if (!entry || entry.requestId !== requestId)
      throw new LocalRefusal(
        "LOCAL_STATE_UNSAFE",
        "An indexed original controller operation is missing or has changed identity.",
      );
    return entry;
  }
  /** Called inside the existing owner lane; the first inventory precedes admission. */
  private async activeOriginals() {
    let index = await this.records.state.read(activeIndexKey, activeIndexSchema.parse);
    if (!index) {
      const requestIds: string[] = [];
      for (const key of await this.records.state.keys("controller-operation-")) {
        const requestId = controllerRequestIdSchema.parse(
          key.slice("controller-operation-".length, -".json".length),
        );
        if (this.unresolved(await this.indexedOriginal(requestId))) requestIds.push(requestId);
      }
      index = { version: 1, requestIds: requestIds.sort() };
      await this.records.state.write(activeIndexKey, index);
    }
    return {
      index,
      originals: await Promise.all(index.requestIds.map((id) => this.indexedOriginal(id))),
    };
  }
  /** Membership before admission, original proof before retirement; failure leaves a surplus. */
  private async writeOriginal(entry: OperationRecord): Promise<void> {
    const { index } = await this.activeOriginals();
    if (!index.requestIds.includes(entry.requestId)) {
      index.requestIds.push(entry.requestId);
      index.requestIds.sort();
      await this.records.state.write(activeIndexKey, index);
    }
    await this.records.state.write(`controller-operation-${entry.requestId}.json`, entry);
    if (!this.unresolved(entry))
      await this.records.state.write(activeIndexKey, {
        version: 1,
        requestIds: index.requestIds.filter((id) => id !== entry.requestId),
      });
  }
  async importBindings(identity: ControllerIdentity): Promise<void> {
    identity = controllerIdentitySchema.parse(identity);
    // The companion already holds the native private-state runner gate.
    await this.serial(() => this.activeOriginals());
    if (
      await this.records.state.read("controller-legacy-archive.json", (value) =>
        z
          .object({ version: z.literal(1), keys: z.array(z.string()) })
          .strict()
          .parse(value),
      )
    )
      return;
    for (const key of await this.records.state.keys("relay-space-")) {
      const old = await this.records.state.read(key, (value) =>
        z
          .object({
            ...controllerIdentitySchema.shape,
            resourceId: z.string().uuid(),
            serverGeneration: z.number().int().positive(),
            repositoryId: z.string().uuid(),
            createMarker: z.string().regex(/^moira-[a-f0-9]{24}$/),
            localSpaceId: z.string().uuid().nullable(),
            localGeneration: z.number().int().positive().nullable(),
            creationClosed: z.boolean().optional(),
          })
          .passthrough()
          .parse(value),
      );
      if (!old || !sameIdentity(old, identity)) continue;
      const existing = await this.binding(old.resourceId, identity);
      if (existing) continue;
      if (old.localSpaceId) {
        const space = await this.records.get(old.localSpaceId);
        if (
          !space ||
          space.repositoryId !== old.repositoryId ||
          space.operationMarker !== old.createMarker
        )
          throw new LocalRefusal(
            "LOCAL_IDENTITY_CHANGED",
            "Archived binding does not match its owned native record.",
          );
      }
      await this.putBinding({
        ...identity,
        resourceId: old.resourceId,
        resourceGeneration: old.serverGeneration,
        routeGeneration: old.serverGeneration,
        repositoryId: old.repositoryId,
        operationMarker: old.createMarker,
        localSpaceId: old.localSpaceId,
        localGeneration: old.localGeneration,
        creationClosed: old.creationClosed === true || old.localSpaceId === null,
      });
    }
    // Retain every legacy byte in place, isolated from the new dispatcher. This marker
    // records the inventory; no old intent or accepted receipt is converted to runnable work.
    const keys = (
      await Promise.all(
        ["relay-space-", "lifecycle-", "request-", "result-"].map((prefix) =>
          this.records.state.keys(prefix),
        ),
      )
    ).flat();
    await this.records.state.write("controller-legacy-archive.json", {
      version: 1,
      keys: [...new Set(keys)].sort(),
    });
  }
  async binding(
    resourceId: string,
    identity: ControllerIdentity,
  ): Promise<ControllerBinding | null> {
    z.string().uuid().parse(resourceId);
    const binding = await this.records.state.read(
      `controller-resource-${resourceId}.json`,
      controllerBindingSchema.parse,
    );
    if (binding && !sameIdentity(binding, identity))
      throw new LocalRefusal(
        "LOCAL_IDENTITY_CHANGED",
        "Controller binding belongs to another device authority.",
      );
    return binding;
  }
  async bindings(identity: ControllerIdentity): Promise<ControllerBinding[]> {
    const bindings: ControllerBinding[] = [];
    for (const key of await this.records.state.keys("controller-resource-")) {
      const binding = await this.records.state.read(key, controllerBindingSchema.parse);
      if (binding && sameIdentity(binding, identity)) bindings.push(binding);
    }
    return bindings;
  }
  async putBinding(binding: ControllerBinding): Promise<void> {
    await this.records.state.write(
      `controller-resource-${binding.resourceId}.json`,
      controllerBindingSchema.parse(binding),
    );
  }
  async githubBinding(
    resourceId: string,
    identity: ControllerIdentity,
  ): Promise<ControllerGitHubBinding | null> {
    z.string().uuid().parse(resourceId);
    const binding = await this.records.state.read(
      `controller-github-${resourceId}.json`,
      githubBindingSchema.parse,
    );
    if (binding && !sameIdentity(binding, identity))
      throw new LocalRefusal(
        "LOCAL_IDENTITY_CHANGED",
        "GitHub resource belongs to another paired controller authority.",
      );
    return binding;
  }
  async githubBindings(identity: ControllerIdentity): Promise<ControllerGitHubBinding[]> {
    const bindings: ControllerGitHubBinding[] = [];
    for (const key of await this.records.state.keys("controller-github-")) {
      const binding = await this.records.state.read(key, githubBindingSchema.parse);
      if (binding && sameIdentity(binding, identity)) bindings.push(binding);
    }
    return bindings;
  }
  /** Explicit reauthorization may retain the same physical device while advancing its epoch. */
  async githubBindingForAdoption(
    resourceId: string,
    identity: ControllerIdentity,
  ): Promise<ControllerGitHubBinding | null> {
    const binding = await this.records.state.read(
      `controller-github-${z.string().uuid().parse(resourceId)}.json`,
      githubBindingSchema.parse,
    );
    if (binding && (binding.userId !== identity.userId || binding.deviceId !== identity.deviceId))
      throw new LocalRefusal(
        "LOCAL_IDENTITY_CHANGED",
        "Explicit adoption cannot reparent another physical owner's journal.",
      );
    return binding;
  }
  async putGitHubBinding(
    binding: GitHubControllerResource & { setupRequestId?: string },
    identity: ControllerIdentity,
  ): Promise<void> {
    await this.records.state.write(
      `controller-github-${binding.resourceId}.json`,
      githubBindingSchema.parse({ ...binding, ...identity }),
    );
  }
  /** Owner loss cannot turn an accepted SSH phase into proof of physical closure. */
  async requireGitHubCustodySettled(
    resourceId: string,
    activeRequestIds: ReadonlySet<string>,
  ): Promise<void> {
    const entries = await this.serial(async () => (await this.activeOriginals()).originals);
    for (const entry of entries) {
      if (
        !entry ||
        entry.resourceId !== resourceId ||
        entry.phase?.name !== "provision" ||
        activeRequestIds.has(entry.requestId)
      )
        continue;
      const outcome = entry.outcome as ControllerOperation["outcome"];
      if (
        entry.state === "accepted" ||
        (outcome?.ok === false && outcome.error.code === "LOCAL_CUSTODY_UNCONFIRMED")
      )
        throw new LocalRefusal(
          "LOCAL_CUSTODY_UNCONFIRMED",
          "Original provisioning process custody is unconfirmed; no new physical operation is admitted.",
        );
    }
  }
  async forSpace(space: LocalSpace, identity: ControllerIdentity): Promise<ControllerBinding> {
    const found = (await this.bindings(identity)).filter(
      (binding) =>
        binding.repositoryId === space.repositoryId &&
        binding.operationMarker === space.operationMarker &&
        (binding.localSpaceId === space.id ||
          (binding.localSpaceId === null && !binding.creationClosed && space.phase === "creating")),
    );
    if (found.length !== 1)
      throw new LocalRefusal(
        "LOCAL_IDENTITY_CHANGED",
        "Native space has no unique current controller binding.",
      );
    return found[0];
  }
  async inspect(requestId: string, identity: ControllerIdentity): Promise<ControllerOperation> {
    controllerRequestIdSchema.parse(requestId);
    const entry = await this.records.state.read(
      `controller-operation-${requestId}.json`,
      operationSchema.parse,
    );
    if (!entry) {
      const index = await this.records.state.read(activeIndexKey, activeIndexSchema.parse);
      if (index?.requestIds.includes(requestId))
        throw new LocalRefusal(
          "LOCAL_STATE_UNSAFE",
          "An indexed original controller operation is missing; absence is not confirmed.",
        );
      return { requestId, state: "absent" };
    }
    if (entry.requestId !== requestId || !sameIdentity(entry.identity, identity))
      throw new LocalRefusal("LOCAL_UNAUTHORIZED", "Operation belongs to another authority.");
    const interruptedStop =
      entry.state === "accepted" && entry.localStop && !this.pending.has(requestId);
    const historicalStop = entry.phase?.name === "local_stop" && this.unresolved(entry);
    const superseded = historicalStop ? await this.supersedingBinding(entry, identity) : undefined;
    return {
      requestId,
      state:
        entry.state === "completed"
          ? "completed"
          : this.pending.has(requestId)
            ? "accepted"
            : "unconfirmed",
      ...(entry.outcome ? { outcome: entry.outcome as ControllerOperation["outcome"] } : {}),
      ...(interruptedStop
        ? {
            outcome: {
              ok: false as const,
              error: {
                code: "LOCAL_STOP_PENDING",
                message:
                  "The controller was interrupted before recording shutdown. Run moira-local workspaces on this computer to check which recovery actions are available.",
              },
            },
          }
        : {}),
      ...((entry.state === "accepted" || historicalStop) && entry.phase
        ? { phase: superseded ? { ...entry.phase, superseded } : entry.phase }
        : {}),
      ...(entry.state === "accepted" && entry.descriptor ? { descriptor: entry.descriptor } : {}),
    };
  }

  /** Read original admissions only; never wait for, replay or collect their effects. */
  async find(identity: ControllerIdentity, input: unknown) {
    const selection = controllerOperationFindSchema.parse(input);
    const operations = [];
    const keys = (await this.records.state.keys("controller-operation-")).sort();
    for (const key of keys) {
      if (selection.cursor && key <= `controller-operation-${selection.cursor}.json`) continue;
      const entry = await this.records.state.read(key, operationSchema.parse);
      if (
        !entry ||
        !sameIdentity(entry.identity, identity) ||
        (selection.cursor && entry.requestId <= selection.cursor)
      )
        continue;
      const kind = entry.descriptor?.kind ?? "unknown";
      if (selection.kind && selection.kind !== kind) continue;
      if (
        selection.query &&
        !(entry.descriptor?.description ?? "Retained controller operation")
          .toLowerCase()
          .includes(selection.query.toLowerCase())
      )
        continue;
      operations.push({
        ...(await this.inspect(entry.requestId, identity)),
        kind,
        ...(entry.descriptor ? { descriptor: entry.descriptor } : {}),
      });
      if (operations.length === 50) return { operations, nextCursor: entry.requestId };
    }
    return { operations };
  }
  async recordPhase(
    requestId: string,
    identity: ControllerIdentity,
    phase: NonNullable<z.infer<typeof operationSchema>["phase"]>,
    localStop?: LocalStop,
  ): Promise<void> {
    await this.serial(async () => {
      const key = `controller-operation-${controllerRequestIdSchema.parse(requestId)}.json`;
      const entry = await this.records.state.read(key, operationSchema.parse);
      if (!entry || entry.state !== "accepted" || !sameIdentity(entry.identity, identity))
        throw new LocalRefusal(
          "LOCAL_REPLAY_CONFLICT",
          "Only the original accepted owner operation may enter a physical phase.",
        );
      await this.writeOriginal(operationSchema.parse({ ...entry, phase, localStop }));
    });
  }
  /** The stored digest also identifies older stops that have no native recovery proof. */
  private isStopIntent(entry: OperationRecord) {
    if (entry.phase?.name !== "local_stop" || !entry.resourceId) return false;
    const expectedGeneration = entry.phase.resourceGeneration - 1;
    return (entry.localStop ? [entry.localStop.localOwner] : [true, false]).some(
      (localOwner) =>
        entry.digest ===
        operationDigest({
          resourceId: entry.resourceId,
          requestId: entry.requestId,
          localOwner,
          action: "stop",
          expectedGeneration,
        }),
    );
  }
  /** A superseded stop stays in history but cannot block a newer bound generation. */
  private async supersedingBinding(entry: OperationRecord, identity: ControllerIdentity) {
    if (
      !entry.resourceId ||
      entry.phase?.name !== "local_stop" ||
      this.pending.has(entry.requestId) ||
      !this.isStopIntent(entry)
    )
      return;
    const binding = await this.binding(entry.resourceId, identity);
    if (
      !binding?.localSpaceId ||
      binding.resourceId !== entry.resourceId ||
      binding.resourceGeneration <= entry.phase.resourceGeneration
    )
      return;
    const space = await this.records.get(binding.localSpaceId);
    if (
      !space?.runtimeId ||
      space.id !== binding.localSpaceId ||
      space.repositoryId !== binding.repositoryId ||
      space.operationMarker !== binding.operationMarker ||
      space.generation !== binding.localGeneration
    )
      return;
    const target = entry.localStop;
    if (
      target &&
      (target.requestId !== entry.requestId ||
        !sameIdentity(target.controller, identity) ||
        !matchesStop(space, target))
    )
      return;
    return {
      identity: encodeReference("workspace-identity", {
        provider: "local-sandboxes",
        resourceId: binding.resourceId,
        deviceId: identity.deviceId,
      }),
      resourceGeneration: binding.resourceGeneration,
    };
  }
  private localStop(entry: OperationRecord, identity: ControllerIdentity) {
    if (
      !sameIdentity(entry.identity, identity) ||
      entry.phase?.name !== "local_stop" ||
      !entry.resourceId ||
      entry.localStop?.requestId !== entry.requestId ||
      !sameIdentity(entry.localStop.controller, identity) ||
      this.pending.has(entry.requestId) ||
      !this.isStopIntent(entry)
    )
      return null;
    if (entry.state === "completed") {
      const outcome = controllerOperationSchema.shape.outcome.safeParse(entry.outcome);
      if (
        !outcome.success ||
        outcome.data?.ok !== false ||
        outcome.data.error.code !== "LOCAL_STOP_PENDING"
      )
        return null;
    } else if (entry.outcome !== undefined) return null;
    return {
      resourceId: entry.resourceId,
      resourceGeneration: entry.phase.resourceGeneration,
      target: entry.localStop,
    };
  }
  /** Only a detached original with a durable native target can be finished. */
  async originalLocalStop(requestId: string, identity: ControllerIdentity) {
    const entry = await this.indexedOriginal(controllerRequestIdSchema.parse(requestId));
    const stop = this.localStop(entry, identity);
    if (!stop)
      throw new LocalRefusal(
        "LOCAL_RECOVERY_REFUSED",
        "Collect the original stop. It is still active, already completed or has no matching target.",
      );
    return stop;
  }
  async settleLocalStop(
    original: Awaited<ReturnType<ControllerState["originalLocalStop"]>>,
    identity: ControllerIdentity,
    result: unknown,
  ): Promise<ControllerOperation> {
    return this.serial(async () => {
      const requestId = original.target.requestId;
      const entry = await this.indexedOriginal(requestId);
      const current = this.localStop(entry, identity);
      if (canonicalJson(current) !== canonicalJson(original))
        throw new LocalRefusal("LOCAL_REPLAY_CONFLICT", "The original stop target changed.");
      const outcome = { ok: true as const, result };
      await this.writeOriginal({
        ...entry,
        state: "completed",
        originalOutcome: entry.originalOutcome ?? entry.outcome,
        outcome,
      });
      return { requestId, state: "completed", outcome };
    });
  }
  async recordGitHubPreparedCreate(
    requestId: string,
    identity: ControllerIdentity,
    choice: GitHubPreparedCreate,
  ): Promise<void> {
    await this.recordGitHubPreparation(
      requestId,
      identity,
      "preparedCreate",
      githubPreparedCreateSchema.parse(choice),
    );
  }
  async recordGitHubEnrollmentProof(
    requestId: string,
    identity: ControllerIdentity,
    proof: GitHubProvisionProof,
  ): Promise<void> {
    proof = githubProvisionProofSchema.parse(proof);
    if (proof.requestId !== requestId)
      throw new LocalRefusal(
        "LOCAL_REPLAY_CONFLICT",
        "Setup proof must retain its original request.",
      );
    await this.recordGitHubPreparation(requestId, identity, "enrollmentProof", proof);
  }
  private async recordGitHubPreparation(
    requestId: string,
    identity: ControllerIdentity,
    field: "preparedCreate" | "enrollmentProof",
    value: GitHubPreparedCreate | GitHubProvisionProof,
  ): Promise<void> {
    await this.serial(async () => {
      const key = `controller-operation-${controllerRequestIdSchema.parse(requestId)}.json`;
      const entry = await this.records.state.read(key, operationSchema.parse);
      if (
        !entry ||
        entry.state !== "accepted" ||
        !entry.resourceId ||
        !sameIdentity(entry.identity, identity) ||
        (field === "enrollmentProof" &&
          (entry.phase?.name !== "provision" ||
            entry.phase.resourceGeneration !==
              ("resourceGeneration" in value ? value.resourceGeneration : undefined))) ||
        (entry[field] && canonicalJson(entry[field]) !== canonicalJson(value))
      )
        throw new LocalRefusal(
          "LOCAL_REPLAY_CONFLICT",
          "Original GitHub preparation cannot change or be attached to another operation.",
        );
      await this.writeOriginal(operationSchema.parse({ ...entry, [field]: value }));
    });
  }
  async githubSetupProof(
    resourceId: string,
    identity: ControllerIdentity,
  ): Promise<GitHubProvisionProof> {
    const binding = await this.githubBinding(resourceId, identity);
    const entry = binding?.setupRequestId
      ? await this.records.state.read(
          `controller-operation-${binding.setupRequestId}.json`,
          operationSchema.parse,
        )
      : null;
    const proof = entry?.enrollmentProof;
    if (
      !binding ||
      !entry ||
      !proof ||
      !sameIdentity(entry.identity, identity) ||
      entry.resourceId !== resourceId ||
      proof.requestId !== binding.setupRequestId ||
      proof.resourceGeneration !== binding.resourceGeneration ||
      proof.authorizationGeneration !== binding.authorizationGeneration ||
      proof.providerResourceName !== binding.providerResourceName ||
      proof.repositoryId !== binding.repositoryId ||
      proof.repositoryFullName !== binding.repositoryFullName ||
      (binding.environmentIdentity !== null &&
        proof.environmentIdentity !== binding.environmentIdentity)
    )
      throw new LocalRefusal(
        "GITHUB_PROVISIONING_INCOMPLETE",
        "No exact original setup proof is available; do not infer a new identity.",
      );
    return proof;
  }
  async originalProviderCreation(requestId: string, identity: ControllerIdentity) {
    const entry = await this.records.state.read(
      `controller-operation-${controllerRequestIdSchema.parse(requestId)}.json`,
      operationSchema.parse,
    );
    if (
      !entry ||
      !sameIdentity(entry.identity, identity) ||
      !entry.resourceId ||
      entry.phase?.name !== "provider_create" ||
      this.pending.has(requestId)
    )
      return null;
    return { resourceId: entry.resourceId, resourceGeneration: entry.phase.resourceGeneration };
  }
  async settleObservedCreation(requestId: string, identity: ControllerIdentity): Promise<void> {
    await this.serial(async () => {
      const key = `controller-operation-${controllerRequestIdSchema.parse(requestId)}.json`;
      const entry = await this.records.state.read(key, operationSchema.parse);
      if (
        !entry ||
        !sameIdentity(entry.identity, identity) ||
        entry.phase?.name !== "provider_create" ||
        this.pending.has(requestId)
      )
        throw new LocalRefusal(
          "LOCAL_REPLAY_CONFLICT",
          "The original creation is not available for observation.",
        );
      const prior = entry.outcome as ControllerOperation["outcome"];
      const diagnostic =
        prior?.ok === false && /^[A-Z][A-Z0-9_]{1,79}$/.test(prior.error.code)
          ? ` Original diagnostic: ${prior.error.code}.`
          : "";
      await this.writeOriginal({
        ...entry,
        state: "completed",
        originalOutcome: entry.originalOutcome ?? entry.outcome,
        outcome: {
          ok: false,
          error: {
            code: "GITHUB_PROVISIONING_INCOMPLETE",
            message:
              "The original provider resource was found; provisioning is incomplete. No creation, start or SSH was repeated. Explicitly adopt this resource to prepare it." +
              diagnostic,
            ...(prior?.ok === false && prior.error.providerFailure
              ? { providerFailure: prior.error.providerFailure }
              : {}),
          },
        },
      });
    });
  }
  async recordCustody(
    requestId: string,
    identity: ControllerIdentity,
    witness: ProcessCustodyWitness,
    securityRequestId: string,
  ): Promise<void> {
    await this.serial(async () => {
      const key = `controller-operation-${controllerRequestIdSchema.parse(requestId)}.json`;
      const entry = await this.records.state.read(key, operationSchema.parse);
      witness = processCustodyWitnessSchema.parse(witness);
      controllerRequestIdSchema.parse(securityRequestId);
      if (
        !entry ||
        entry.state !== "accepted" ||
        entry.phase?.name !== "provision" ||
        !sameIdentity(entry.identity, identity) ||
        (entry.custody && entry.custody.securityRequestId !== securityRequestId) ||
        witness.path !== `${this.records.state.root}/.custody-${witness.nonce}`
      )
        throw new LocalRefusal(
          "LOCAL_CUSTODY_UNCONFIRMED",
          "Provisioning custody differs from its original journal.",
        );
      const witnesses = entry.custody?.witnesses ?? [];
      if (witnesses.some((prior) => prior.nonce === witness.nonce))
        throw new LocalRefusal(
          "LOCAL_CUSTODY_UNCONFIRMED",
          "A physical process witness cannot be replaced or reused.",
        );
      await this.writeOriginal({
        ...entry,
        custody: { securityRequestId, witnesses: [...witnesses, witness] },
      });
    });
  }
  async custody(requestId: string, identity: ControllerIdentity) {
    const entry = await this.records.state.read(
      `controller-operation-${controllerRequestIdSchema.parse(requestId)}.json`,
      operationSchema.parse,
    );
    if (
      !entry ||
      !sameIdentity(entry.identity, identity) ||
      !entry.resourceId ||
      !entry.phase ||
      !entry.custody
    )
      return null;
    return {
      resourceId: entry.resourceId,
      resourceGeneration: entry.phase.resourceGeneration,
      ...entry.custody,
    };
  }
  async settleCustody(requestId: string, identity: ControllerIdentity): Promise<void> {
    await this.serial(async () => {
      const key = `controller-operation-${controllerRequestIdSchema.parse(requestId)}.json`;
      const entry = await this.records.state.read(key, operationSchema.parse);
      if (
        !entry ||
        !sameIdentity(entry.identity, identity) ||
        !entry.custody ||
        this.pending.has(requestId)
      )
        throw new LocalRefusal(
          "LOCAL_CUSTODY_UNCONFIRMED",
          "The original physical operation is not available for closure.",
        );
      const prior = entry.outcome as ControllerOperation["outcome"];
      const diagnostic =
        prior?.ok === false && /^[A-Z][A-Z0-9_]{1,79}$/.test(prior.error.code)
          ? ` Original diagnostic: ${prior.error.code}.`
          : "";
      await this.writeOriginal({
        ...entry,
        state: "completed",
        originalOutcome: entry.originalOutcome ?? entry.outcome,
        outcome: {
          ok: false,
          error: {
            code: "GITHUB_PROVISIONING_INCOMPLETE",
            message:
              "Original host provisioning custody is closed; no GitHub action was repeated. Observe the resource before explicitly preparing it again." +
              diagnostic,
            securityRequestId: entry.custody.securityRequestId,
            ...(prior?.ok === false && prior.error.providerFailure
              ? { providerFailure: providerFailureSchema.parse(prior.error.providerFailure) }
              : {}),
          },
        },
      });
    });
  }
  async pendingResources(
    identity: ControllerIdentity,
    stops?: Map<string, { resourceGeneration: number; target: LocalStop }>,
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    const entries = await this.serial(async () => (await this.activeOriginals()).originals);
    for (const entry of entries) {
      if (!entry || !entry.resourceId || !sameIdentity(entry.identity, identity)) continue;
      if (!this.unresolved(entry)) continue;
      if (entry.phase?.name === "local_stop" && (await this.supersedingBinding(entry, identity)))
        continue;
      const stop = stops && this.localStop(entry, identity);
      if (stop) stops?.set(entry.requestId, stop);
      const requests = result.get(entry.resourceId) ?? [];
      requests.push(entry.requestId);
      result.set(entry.resourceId, requests);
    }
    for (const requests of result.values()) requests.sort();
    return result;
  }
  async run(
    requestId: string,
    identity: ControllerIdentity,
    input: unknown,
    action: () => Promise<unknown>,
    options: ControllerRunOptions = {},
  ): Promise<ControllerOperation> {
    controllerRequestIdSchema.parse(requestId);
    const digest = operationDigest(input);
    const resource = z.object({ resourceId: z.string().uuid() }).passthrough().safeParse(input);
    const projection = resource.success ? { resourceId: resource.data.resourceId } : {};
    const intentAction = z
      .object({
        action: z.enum([
          "create",
          "start",
          "stop",
          "delete",
          "adopt",
          "resume_setup",
          "repository",
          "communication",
        ]),
      })
      .passthrough()
      .safeParse(input);
    let work: Promise<ControllerOperation> | undefined;
    await this.serial(async () => {
      const entry = await this.records.state.read(
        `controller-operation-${requestId}.json`,
        operationSchema.parse,
      );
      if (entry) {
        if (entry.digest !== digest || !sameIdentity(entry.identity, identity))
          throw new LocalRefusal(
            "LOCAL_REPLAY_CONFLICT",
            "Request identity cannot change its operation or authority.",
          );
        work = this.pending.get(requestId) ?? this.inspect(requestId, identity);
        return;
      }
      const intent = z
        .object({
          repositoryId: z.string().optional(),
          repositoryFullName: z
            .string()
            .regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/)
            .optional(),
          repository: z
            .object({
              fullName: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/),
            })
            .passthrough()
            .optional(),
          ref: z
            .string()
            .regex(/^[A-Za-z0-9._/-]{1,255}$/)
            .optional(),
        })
        .passthrough()
        .safeParse(input);
      const label = intent.success
        ? (intent.data.repositoryFullName ??
          intent.data.repository?.fullName ??
          (intent.data.repositoryId
            ? (await this.records.policyOrNull())?.repositories.find(
                (row) => row.id === intent.data.repositoryId,
              )?.fullName
            : undefined))
        : undefined;
      const descriptor = intentAction.success
        ? controllerOperationDescriptorSchema.parse({
            kind:
              intentAction.data.action === "repository"
                ? "repository"
                : intentAction.data.action === "communication"
                  ? "delivery"
                  : "lifecycle",
            description:
              (intentAction.data.action === "repository"
                ? "Admit repository"
                : intentAction.data.action === "communication"
                  ? "Deliver communication"
                  : `Workspace ${intentAction.data.action.replaceAll("_", " ")}`) +
              (label ? ` ${label}` : "") +
              (intent.success && intent.data.ref ? ` at ${intent.data.ref}` : ""),
            createdAt: Date.now(),
          })
        : undefined;
      await this.writeOriginal({
        requestId,
        digest,
        identity,
        ...projection,
        state: "accepted",
        ...(descriptor ? { descriptor } : {}),
      });
      work = Promise.resolve()
        .then(action)
        .then(
          (result) => ({ ok: true as const, result }),
          (error) => ({
            ok: false as const,
            error: {
              code: error instanceof LocalRefusal ? error.code : "LOCAL_CONTROLLER_FAILED",
              message:
                error instanceof LocalRefusal
                  ? error.message
                  : "Controller operation failed; inspect its original identity.",
              ...(error &&
              typeof error === "object" &&
              "providerFailure" in error &&
              providerFailureSchema.safeParse(error.providerFailure).success
                ? { providerFailure: providerFailureSchema.parse(error.providerFailure) }
                : {}),
              ...(error &&
              typeof error === "object" &&
              "securityRequestId" in error &&
              controllerRequestIdSchema.safeParse(error.securityRequestId).success
                ? { securityRequestId: error.securityRequestId }
                : {}),
            },
          }),
        )
        .then(async (outcome) => {
          try {
            await this.serial(async () => {
              const accepted = await this.records.state.read(
                `controller-operation-${requestId}.json`,
                operationSchema.parse,
              );
              await this.writeOriginal({
                requestId,
                digest,
                identity,
                ...projection,
                state: "completed",
                outcome,
                ...(accepted?.phase ? { phase: accepted.phase } : {}),
                ...(accepted?.localStop ? { localStop: accepted.localStop } : {}),
                ...(accepted?.custody ? { custody: accepted.custody } : {}),
                ...(accepted?.descriptor ? { descriptor: accepted.descriptor } : {}),
                ...(accepted?.preparedCreate ? { preparedCreate: accepted.preparedCreate } : {}),
                ...(accepted?.enrollmentProof ? { enrollmentProof: accepted.enrollmentProof } : {}),
                ...(accepted?.originalOutcome ? { originalOutcome: accepted.originalOutcome } : {}),
              });
            });
          } catch {
            // The effect already ran. Publishing/fsync failure cannot become a refusal,
            // and an accepted record must never invoke the effect again.
            return { requestId, state: "unconfirmed" as const };
          }
          return { requestId, state: "completed" as const, outcome };
        })
        .finally(() => this.pending.delete(requestId));
      this.pending.set(requestId, work);
      void work.catch(() => undefined);
    });
    return options.waitForCompletion === false ? this.inspect(requestId, identity) : work!;
  }
  async drain(): Promise<void> {
    await Promise.allSettled([...this.pending.values()]);
  }
  async waitForOperation(
    requestId: string,
    identity: ControllerIdentity,
  ): Promise<ControllerOperation> {
    return this.pending.get(requestId) ?? this.inspect(requestId, identity);
  }
}
