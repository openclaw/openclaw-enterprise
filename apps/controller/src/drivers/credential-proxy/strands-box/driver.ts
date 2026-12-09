import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  PatchStrategy,
  type V1ConfigMap,
  type V1Pod,
  type V1Secret,
} from "@kubernetes/client-node";
import {
  CredentialSourceId,
  type CredentialDeploymentConfiguration,
  type CredentialDeploymentContext,
  type CredentialDeploymentReadiness,
  type CredentialDeploymentRef,
  type CredentialProjection,
  type CredentialProxyDriver,
  type CredentialSourceReference,
  type CredentialUpdateNotification,
  type DeploymentCredentialBinding,
  type Namespace,
  type ResolvedCredential,
  type SandboxDriver,
  type TokenServiceSourceInstance,
} from "@openclaw-enterprise/contracts";
import {
  ActivationPendingError,
  CredentialDeploymentFailedError,
  CredentialWithdrawalRefusedError,
  DependencyUnavailableError,
  ResourceStateConflictError,
} from "@openclaw-enterprise/occ";
import { asRecord, numericErrorStatus } from "@openclaw-enterprise/utils";
import { Check } from "typebox/value";
import { requireGuardedCreate } from "../../kubernetes/client.ts";
import { withComputeAbortSignal } from "../../compute/operation-context.ts";
import type { StrandsBoxSandboxDriver } from "../../sandbox/strands-box/driver.ts";

type Projection = { version: string; credential: string };
type ProjectionFailure = { conflict: string } | { unavailable: string };
type GitDelivery = { version: string; pending: boolean };
type ProjectionCheck =
  | {
      version: "current" | "changed";
      expiresAt?: string;
      gitDelivery?: GitDelivery;
      checkSelection: () => { unavailable: string } | undefined;
    }
  | ProjectionFailure;
type ProjectionStatus = {
  current: boolean;
  gitDelivery: GitDelivery | undefined;
  expiresAt: string | undefined;
  requireOwner: () => undefined;
};
type ProjectionResult = ProjectionStatus | ProjectionFailure | "binding-changed";
type VerifyProjection = (
  source: TokenServiceSourceInstance,
  projected: Projection,
  signal: AbortSignal,
) => Promise<ProjectionCheck>;
type RenewalAuthorizer = (
  sourceRef: CredentialSourceReference,
  agentId: string,
  revisionId: string,
  signal: AbortSignal,
) => Promise<boolean>;
type Target = Awaited<ReturnType<StrandsBoxSandboxDriver["stagedTarget"]>>;

interface DeliveryEntry {
  readonly sourceId: string;
  readonly version: string;
  readonly value: string;
  readonly expiresAt?: string;
}

interface RefreshTokenRecord {
  readonly version: string;
  readonly value: string;
  readonly expiresAt: string;
}

function refuse(): never {
  throw new Error("Strands Box credential delivery does not match the admitted execution.");
}

function requireRetirement(): never {
  throw new CredentialWithdrawalRefusedError(
    "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT",
    "Stop the Strands Box execution before changing its static credential.",
  );
}

function isValidDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function isValidVersion(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,256}$/u.test(value);
}

function isValidSecretValue(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[!-~]{16,4096}$/u.test(value) &&
    !value.startsWith("strands_box_")
  );
}

function isValidExpiry(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 64 &&
    Number.isFinite(Date.parse(value))
  );
}

function isRotatingSourceType(sourceType: string | undefined): boolean {
  return sourceType === "github-app-installation" || sourceType === "oauth2-refresh-token";
}

function bindingSourceType(
  context: CredentialDeploymentContext,
  sourceId: string,
): string | undefined {
  return context.revision.credentialSources?.find((s) => s.sourceId === sourceId)?.sourceType;
}

function resource(target: Pick<Target, "name" | "namespace">, suffix: "-material" | "-refresh") {
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: target.name + suffix, namespace: target.namespace },
  };
}

async function readSecret(
  target: Pick<Target, "name" | "namespace" | "client">,
  suffix: "-material" | "-refresh",
) {
  try {
    const secret = await target.client.read<V1Secret>(resource(target, suffix));
    if (secret) {
      return secret;
    }
  } catch (error) {
    if (numericErrorStatus(error) === 404) {
      return undefined;
    }
  }
  throw new DependencyUnavailableError("Cannot inspect the Box credential projection.");
}

function readRefreshTokens(secret: V1Secret | undefined): Record<string, RefreshTokenRecord> {
  if (!secret?.data?.["tokens.json"]) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(secret.data["tokens.json"], "base64").toString("utf8"));
  } catch {
    refuse();
  }
  const tokens = asRecord(asRecord(parsed)?.tokens);
  if (!tokens) {
    refuse();
  }
  const out: Record<string, RefreshTokenRecord> = {};
  for (const [sourceId, entry] of Object.entries(tokens)) {
    const record = asRecord(entry);
    if (
      !isValidVersion(sourceId) ||
      !isValidVersion(record?.version) ||
      !isValidSecretValue(record?.value) ||
      !isValidExpiry(record?.expiresAt)
    ) {
      refuse();
    }
    out[sourceId] = {
      version: record.version,
      value: record.value,
      expiresAt: record.expiresAt,
    };
  }
  return out;
}

// stock-stage and stock-credsd limit the mounted JSON bytes, before Kubernetes base64 encoding.
const MAX_PROJECTION_BYTES = 64 * 1024;

function projectionData(file: "material.json" | "tokens.json", payload: object) {
  const bytes = Buffer.from(JSON.stringify(payload));
  if (bytes.length > MAX_PROJECTION_BYTES) {
    throw new ResourceStateConflictError(
      `Strands Box ${file} exceeds ${MAX_PROJECTION_BYTES} bytes.`,
    );
  }
  return { [file]: bytes.toString("base64") };
}

function material(
  target: Target,
  expected: CredentialDeploymentConfiguration,
  proofKey: string,
  deliveries: readonly DeliveryEntry[],
) {
  if (!isValidDigest(proofKey) || deliveries.length === 0) {
    refuse();
  }
  const validated = deliveries.map(({ sourceId, version, value, expiresAt }) => {
    if (
      !isValidVersion(sourceId) ||
      !isValidVersion(version) ||
      !isValidSecretValue(value) ||
      (expiresAt !== undefined && !isValidExpiry(expiresAt))
    ) {
      refuse();
    }
    return {
      sourceId,
      version,
      value,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
  });
  const payload = {
    sandboxId: expected.targetRef.sandboxId,
    configurationId: expected.configurationId,
    podUid: target.podUid,
    proofKey,
    deliveries: validated,
  };
  const ref = resource(target, "-material");
  return {
    ...ref,
    metadata: {
      ...ref.metadata,
      labels: target.labels,
      ownerReferences: [
        { apiVersion: "v1", kind: "Pod", name: target.podName, uid: target.podUid },
      ],
    },
    type: "Opaque",
    immutable: true,
    data: projectionData("material.json", payload),
  };
}

function matchesPodOwner(metadata: V1Secret["metadata"], target: Target) {
  const owner = metadata?.ownerReferences?.[0];
  return (
    metadata?.ownerReferences?.length === 1 &&
    owner?.apiVersion === "v1" &&
    owner.kind === "Pod" &&
    owner.name === target.podName &&
    owner.uid === target.podUid
  );
}

function matchesSecret(secret: V1Secret, desired: ReturnType<typeof material>) {
  const metadata = secret.metadata;
  return (
    metadata?.name === desired.metadata.name &&
    metadata.namespace === desired.metadata.namespace &&
    !metadata.deletionTimestamp &&
    isDeepStrictEqual(metadata.labels, desired.metadata.labels) &&
    secret.immutable === true &&
    secret.type === desired.type &&
    isDeepStrictEqual(secret.data, desired.data)
  );
}

// The immutable Pod-owned Secret records the intended versions and a one-time
// proof key. The launcher's HMAC proves it read this Secret's exact static values
// for the current diagnostic challenge without exposing secret bytes on the wire.
function matchesLauncher(
  status: NonNullable<Target["status"]>,
  versions: Record<string, string>,
  proofKey: string,
  staticDeliveries: readonly Pick<DeliveryEntry, "sourceId" | "value">[],
) {
  if (staticDeliveries.length === 0 || !isDeepStrictEqual(status.versions, versions)) {
    return false;
  }
  const hmac = createHmac("sha256", Buffer.from(proofKey, "hex")).update(status.challenge);
  if (staticDeliveries.length === 1) {
    hmac.update(staticDeliveries[0]!.value);
  } else {
    for (const entry of staticDeliveries) {
      hmac.update("\0").update(entry.sourceId).update("\0").update(entry.value);
    }
  }
  const proof = hmac.digest();
  const reported = Buffer.from(status.materialProof, "hex");
  return proof.length === reported.length && timingSafeEqual(proof, reported);
}

function inspectMaterial(
  context: CredentialDeploymentContext,
  expected: CredentialDeploymentConfiguration,
  target: Target,
  secret: V1Secret,
  sentData?: V1Secret["data"],
) {
  const expectedSourceIds = [
    ...new Set(context.revision.credentialDeployment!.bindings.map((b) => b.sourceRef.id)),
  ];
  let payload: Record<string, unknown> | undefined;
  try {
    payload = asRecord(
      JSON.parse(Buffer.from(secret.data?.["material.json"] ?? "", "base64").toString()),
    );
  } catch {
    // The parser's error can contain secret bytes.
    return undefined;
  }
  const proofKey = payload?.proofKey;
  const rawDeliveries = payload?.deliveries;
  if (
    !isValidDigest(proofKey) ||
    !Array.isArray(rawDeliveries) ||
    rawDeliveries.length !== expectedSourceIds.length
  ) {
    return undefined;
  }
  const deliveries: DeliveryEntry[] = [];
  const versions: Record<string, string> = {};
  for (let i = 0; i < expectedSourceIds.length; i += 1) {
    const expectedSourceId = expectedSourceIds[i]!;
    const entry = asRecord(rawDeliveries[i]);
    if (
      entry?.sourceId !== expectedSourceId ||
      !isValidVersion(entry.version) ||
      !isValidSecretValue(entry.value)
    ) {
      return undefined;
    }
    const rotating = isRotatingSourceType(bindingSourceType(context, expectedSourceId));
    if (rotating ? !isValidExpiry(entry.expiresAt) : entry.expiresAt !== undefined) {
      return undefined;
    }
    deliveries.push({
      sourceId: expectedSourceId,
      version: entry.version,
      value: entry.value,
      ...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt as string } : {}),
    });
    versions[expectedSourceId] = entry.version;
  }
  const uid = secret.metadata?.uid;
  if (!uid || !matchesPodOwner(secret.metadata, target)) {
    return undefined;
  }
  if (!matchesSecret(secret, material(target, expected, proofKey, deliveries))) {
    return undefined;
  }
  if (sentData !== undefined && !isDeepStrictEqual(secret.data, sentData)) {
    return undefined;
  }
  const modelSourceId = context.revision.credentialDeployment!.bindings.find(
    ({ consumer }) => consumer.kind === "model",
  )?.sourceRef.id;
  const modelDelivery = deliveries.find((entry) => entry.sourceId === modelSourceId);
  const staticDeliveries = deliveries.filter(
    (entry) => !isRotatingSourceType(bindingSourceType(context, entry.sourceId)),
  );
  if (!modelDelivery || !staticDeliveries.some((entry) => entry.sourceId === modelSourceId)) {
    return undefined;
  }
  if (target.status && !matchesLauncher(target.status, versions, proofKey, staticDeliveries)) {
    return undefined;
  }
  return { uid, deliveries, versions };
}

// A lost reply can be reconciled by readback. A malformed success cannot.
// Never forward the SDK error, which may contain the Secret.
async function createMaterial(
  context: CredentialDeploymentContext,
  expected: CredentialDeploymentConfiguration,
  target: Target,
  secret: ReturnType<typeof material>,
  requireOwner: () => undefined,
) {
  let reply: V1Secret;
  const dispatch = context.dispatchStagedWrite;
  if (!dispatch) {
    throw new DependencyUnavailableError("The Box material requires current Worker authority.");
  }
  const create = requireGuardedCreate(target.client);
  // Keep Worker failures separate from an SDK rejection, even if the transaction
  // fails after starting the write. The SDK may wrap a refusal at POST dispatch.
  let refused: { error: unknown } | undefined;
  let posted = false;
  try {
    reply = await create(secret, async (send, stage) => {
      const guarded = async () => {
        context.signal.throwIfAborted();
        requireOwner();
        try {
          const pending = send();
          if (stage === "post") {
            posted = true;
          }
          return { ok: true, value: await pending } as const;
        } catch {
          return { ok: false } as const;
        }
      };
      let outcome: Awaited<ReturnType<typeof guarded>>;
      try {
        await target.verifyNamespace();
        outcome = await dispatch(guarded);
      } catch (error) {
        refused = { error };
        throw error;
      }
      if (!outcome.ok) {
        throw new DependencyUnavailableError("Cannot create the Box credential projection.");
      }
      return outcome.value;
    });
  } catch {
    if (refused) {
      throw refused.error;
    }
    if (!posted) {
      throw new DependencyUnavailableError("Cannot create the Box credential projection.");
    }
    return "lost" as const;
  }
  const acknowledged = reply && inspectMaterial(context, expected, target, reply, secret.data);
  return acknowledged ? { uid: acknowledged.uid } : ("invalid" as const);
}

// Adapt the check to the Sandbox observer and Credential Proxy contracts.
function requireProjectionStatus(check: ProjectionResult) {
  if (check === "binding-changed") {
    refuse();
  }
  if ("current" in check) {
    return check;
  }
  if ("conflict" in check) {
    throw new ResourceStateConflictError(check.conflict);
  }
  throw new DependencyUnavailableError(check.unavailable);
}

type Rotation = {
  sourceRef: CredentialSourceReference;
  delivery: DeliveryEntry;
  before: GitDelivery | undefined;
};
type DeliveryState = "current" | "pending" | "changed";

function observedRefreshTokens(target: Target, secret: V1Secret | undefined) {
  if (secret) {
    const { metadata } = secret;
    if (
      secret.type !== "Opaque" ||
      metadata?.deletionTimestamp ||
      !Object.entries(target.labels).every(([key, value]) => metadata?.labels?.[key] === value) ||
      (metadata?.ownerReferences?.length && !matchesPodOwner(metadata, target))
    ) {
      refuse();
    }
  }
  return readRefreshTokens(secret);
}

function rotationState(
  context: CredentialDeploymentContext,
  { sourceRef, delivery, before }: Rotation,
  secret: V1Secret | undefined,
  refreshed: RefreshTokenRecord | undefined,
  status: ProjectionStatus,
): DeliveryState | "expired" {
  if (refreshed && status.current) {
    return status.expiresAt === refreshed.expiresAt ? "current" : "changed";
  }
  if (secret && !secret.data?.["tokens.json"]) {
    return "changed";
  }
  if (bindingSourceType(context, sourceRef.id) === "oauth2-refresh-token") {
    // Custody commits a renewal before its push reaches the Pod, and a refused push
    // stops renewal. The Pod keeps the token it holds until that token expires.
    const expiresAt = (refreshed ?? delivery).expiresAt;
    if (expiresAt === undefined) {
      return "changed";
    }
    if (Date.parse(expiresAt) > Date.now()) {
      return "pending";
    }
    return status.current ? "changed" : "expired";
  }
  const after = status.gitDelivery;
  if (!before || !after || (!before.pending && before.version === after.version)) {
    return "changed";
  }
  const onlyRepositories = context.revision.credentialDeployment!.bindings.every(
    (binding) => binding.sourceRef.id !== sourceRef.id || binding.consumer.kind === "repository",
  );
  return onlyRepositories ? "pending" : "changed";
}

type SeedDeadline = number | "mismatch";

function seedReleaseError(deadline: SeedDeadline) {
  if (deadline === "mismatch") {
    return new ResourceStateConflictError(
      "The projected Box credential expiry differs from its Source.",
    );
  }
  if (deadline <= Date.now()) {
    return new ActivationPendingError(
      "CREDENTIAL_ACTIVATION_PENDING",
      "The held Box credential has expired.",
    );
  }
  return undefined;
}

export function stockCredentialProjection(
  binding: DeploymentCredentialBinding,
): CredentialProjection {
  return {
    bindingRef: binding.bindingRef,
    environment: binding.projection.environment,
    placeholder: { kind: "runtime" },
  };
}

interface ManifestStagedSource {
  readonly sourceId: string;
  readonly rotating: boolean;
}

function stagedSourcesFromManifest(raw: string): readonly ManifestStagedSource[] {
  const staged = asRecord(asRecord(JSON.parse(raw))?.stockStaged);
  if (!staged) {
    refuse();
  }
  if (Array.isArray(staged.sources)) {
    if (staged.sources.length === 0) {
      refuse();
    }
    return staged.sources.flatMap((entry) => {
      const record = asRecord(entry);
      const sourceId = record?.sourceId;
      if (!Check(CredentialSourceId, sourceId)) {
        refuse();
      }
      return [{ sourceId, rotating: record?.rotating === true }];
    });
  }
  const sourceId = staged.sourceId;
  if (!Check(CredentialSourceId, sourceId)) {
    refuse();
  }
  return [{ sourceId, rotating: false }];
}

/** Delivery only. Stock Box handles authorized provider requests inside the Pod. */
export class StrandsBoxCredentialProxyDriver implements CredentialProxyDriver {
  readonly capability = "credential_proxy" as const;
  readonly requiresRuntimeRetirementForWithdrawal = true as const;
  readonly id: string;
  readonly implementation: string;
  private readonly sandbox: StrandsBoxSandboxDriver;
  private readonly isPaired: () => boolean;
  private verifyProjection?: VerifyProjection;
  private renewalAuthorizer?: RenewalAuthorizer;

  constructor(sandbox: StrandsBoxSandboxDriver) {
    if (!sandbox.agentResponsesGrant) {
      refuse();
    }
    this.sandbox = sandbox;
    this.isPaired = sandbox.bindMaterialObserver((context, expected, target) =>
      this.observedMaterial(context, expected, target),
    );
    this.id = sandbox.id;
    this.implementation = sandbox.implementation;
  }

  isPairedWith(sandbox: SandboxDriver): boolean {
    return sandbox === this.sandbox && this.isPaired();
  }

  bindProjectionVerifier(verify: VerifyProjection) {
    this.verifyProjection = verify;
  }

  bindRenewalAuthorizer(authorize: RenewalAuthorizer) {
    this.renewalAuthorizer = authorize;
  }

  private async checkProjection(
    context: CredentialDeploymentContext,
    source: CredentialSourceReference,
    projected: Projection,
  ): Promise<ProjectionResult> {
    const verify = this.verifyProjection;
    const auth = context.revision.harnessAuth;
    const modelSource = context.revision.credentialDeployment!.bindings.find(
      ({ consumer }) => consumer.kind === "model",
    )?.sourceRef;
    const bindingExists = context.revision.credentialDeployment!.bindings.some(({ sourceRef }) =>
      isDeepStrictEqual(sourceRef, source),
    );
    if (
      !verify ||
      auth.method !== "credential_source" ||
      !auth.tokenServiceInstanceId ||
      !modelSource ||
      auth.sourceId !== modelSource.id ||
      !bindingExists ||
      source.namespaceId !== context.namespace.id
    ) {
      return { unavailable: "Strands Box needs the recorded TokenService and Source." };
    }
    const check = await verify(
      { sourceRef: source, tokenServiceInstanceId: auth.tokenServiceInstanceId },
      projected,
      context.signal,
    );
    if (!("version" in check)) {
      return check;
    }
    context.signal.throwIfAborted();
    const bound = () => this.verifyProjection === verify && this.isPaired();
    if (!bound()) {
      return "binding-changed";
    }
    return {
      current: check.version === "current",
      gitDelivery: check.gitDelivery,
      expiresAt: check.expiresAt,
      requireOwner: () => {
        if (!bound()) {
          refuse();
        }
        const changed = check.checkSelection();
        if (changed) {
          throw new DependencyUnavailableError(changed.unavailable);
        }
      },
    };
  }

  private async observedMaterial(
    context: CredentialDeploymentContext,
    expected: CredentialDeploymentConfiguration,
    target: Target,
    sentData?: V1Secret["data"],
  ) {
    const secret = await readSecret(target, "-material");
    context.signal.throwIfAborted();
    if (!secret) {
      return undefined;
    }
    const projected = inspectMaterial(context, expected, target, secret, sentData);
    if (!projected) {
      refuse();
    }
    const sourceById = new Map<string, CredentialSourceReference>();
    for (const binding of context.revision.credentialDeployment!.bindings) {
      if (!sourceById.has(binding.sourceRef.id)) {
        sourceById.set(binding.sourceRef.id, binding.sourceRef);
      }
    }
    const rotations: Rotation[] = [];
    const ownerChecks: (() => undefined)[] = [];
    const states: DeliveryState[] = [];
    let releaseBefore: SeedDeadline = Infinity;
    for (const delivery of projected.deliveries) {
      const sourceRef = sourceById.get(delivery.sourceId);
      if (!sourceRef) {
        refuse();
      }
      const status = requireProjectionStatus(
        await this.checkProjection(context, sourceRef, {
          version: delivery.version,
          credential: delivery.value,
        }),
      );
      ownerChecks.push(status.requireOwner);
      if (status.current) {
        if (status.expiresAt !== delivery.expiresAt) {
          releaseBefore = "mismatch";
        } else if (releaseBefore !== "mismatch" && status.expiresAt !== undefined) {
          releaseBefore = Math.min(releaseBefore, Date.parse(status.expiresAt));
        }
        continue;
      }
      const rotating = isRotatingSourceType(bindingSourceType(context, delivery.sourceId));
      // Custody that still holds this token gives its own deadline, which a shortened
      // or closed token has moved earlier.
      const seedExpiry = Math.min(
        Date.parse(delivery.expiresAt ?? ""),
        status.expiresAt === undefined ? Infinity : Date.parse(status.expiresAt),
      );
      if (rotating && target.status?.released === true) {
        rotations.push({ sourceRef, delivery, before: status.gitDelivery });
      } else if (rotating && seedExpiry > Date.now()) {
        // A renewal of a rotating Source can land while the launcher is held. Custody
        // verified this immutable seed when it was written, and the Source is still
        // ready and in scope. Release before the seed expires; after release the
        // refresh Secret delivers the renewal and custody verifies it.
        if (releaseBefore !== "mismatch") {
          releaseBefore = Math.min(releaseBefore, seedExpiry);
        }
      } else {
        states.push("changed");
      }
    }
    // Sample custody for every Source before reading the shared Secret. A notification
    // writes the Secret before clearing pending, and a new mint always changes version.
    if (rotations.length > 0) {
      const secret = await readSecret(target, "-refresh");
      context.signal.throwIfAborted();
      const tokens = observedRefreshTokens(target, secret);
      for (const rotation of rotations) {
        const { sourceRef, delivery } = rotation;
        // Without an entry, recheck the seed to bracket even an absent first refresh.
        const refreshed = tokens[sourceRef.id];
        const candidate = refreshed ?? delivery;
        const status = requireProjectionStatus(
          await this.checkProjection(context, sourceRef, {
            version: candidate.version,
            credential: candidate.value,
          }),
        );
        ownerChecks.push(status.requireOwner);
        let state = rotationState(context, rotation, secret, refreshed, status);
        if (state === "expired") {
          // The previous token can expire while custody is checked, even though a push
          // replaced it before expiry. Confirm this Source is still stale before failing
          // permanently. A new entry must pass the full checks on the next observation.
          const latest = await readSecret(target, "-refresh");
          context.signal.throwIfAborted();
          const replacement = observedRefreshTokens(target, latest)[sourceRef.id];
          state =
            replacement &&
            !isDeepStrictEqual(replacement, refreshed) &&
            Date.parse(replacement.expiresAt) > Date.now()
              ? "pending"
              : "changed";
        }
        states.push(state);
      }
    }
    const changed = states.includes("changed");
    const pending = !changed && states.includes("pending");
    const requireOwners = () => {
      for (const check of ownerChecks) {
        check();
      }
    };
    requireOwners();
    return {
      uid: projected.uid,
      current: !changed && !pending,
      pending,
      requireOwner: () => {
        requireOwners();
        // Only a new release invokes this callback. Recovery and maintenance
        // can still observe an existing release after the immutable seed expires.
        const error = seedReleaseError(releaseBefore);
        if (error) {
          throw error;
        }
        return undefined;
      },
    };
  }

  private requireDeployment(context: CredentialDeploymentContext, ref: CredentialDeploymentRef) {
    context.signal.throwIfAborted();
    const { namespace, revision } = context;
    if (
      revision.credentialDeployment?.proxyDriverId !== this.id ||
      !isDeepStrictEqual(ref, {
        namespaceId: namespace.id,
        agentId: revision.agentId,
        revisionId: revision.id,
      })
    ) {
      refuse();
    }
    return this.sandbox.harnessResource(context);
  }

  async deployProxy(
    context: CredentialDeploymentContext,
    input: Parameters<CredentialProxyDriver["deployProxy"]>[1],
  ) {
    this.requireDeployment(context, input.deployment);
    this.sandbox.requireStaged(context);
    const policy = context.revision.credentialDeployment!;
    if (
      !isDeepStrictEqual(input.networkAccessPolicy, policy.networkAccessPolicy) ||
      !isDeepStrictEqual(input.injectionPolicies, policy.injectionPolicies)
    ) {
      refuse();
    }
    return {};
  }

  async configureDeployment(
    context: CredentialDeploymentContext,
    input: Parameters<CredentialProxyDriver["configureDeployment"]>[1],
  ) {
    const policy = context.revision.credentialDeployment;
    if (
      !policy ||
      input.bindings.length === 0 ||
      input.bindings.length !== policy.bindings.length ||
      input.bindings.some(
        (supplied, index) =>
          supplied.sharedProviderRef !== undefined ||
          !isDeepStrictEqual(supplied.binding, policy.bindings[index]),
      ) ||
      !isDeepStrictEqual(input.injectionPolicies, policy.injectionPolicies)
    ) {
      refuse();
    }
    const target = await this.sandbox.stagedTarget(context, input);
    const installed = await this.observedMaterial(context, input, target);
    if (installed && !installed.current && !installed.pending) {
      throw new CredentialDeploymentFailedError("CREDENTIAL_SOURCE_VERSION_CHANGED");
    }
    if (!installed) {
      if (target.status) {
        refuse();
      }
      const seenSources = new Set<string>();
      const deliveries: DeliveryEntry[] = [];
      const sourceRefs: CredentialSourceReference[] = [];
      for (const supplied of input.bindings) {
        const sourceId = supplied.binding.sourceRef.id;
        if (seenSources.has(sourceId)) {
          continue;
        }
        seenSources.add(sourceId);
        const resolved = await supplied.resolveCredential();
        const rotating = isRotatingSourceType(bindingSourceType(context, sourceId));
        if (typeof resolved.credential === "string" && !isValidSecretValue(resolved.credential)) {
          throw new Error(
            `Strands Box cannot deliver the value of Source ${sourceId}: it must be 16 to 4096 printable ASCII characters without spaces and must not start with strands_box_.`,
          );
        }
        if (
          !isValidVersion(resolved.version) ||
          !isValidSecretValue(resolved.credential) ||
          (rotating ? !isValidExpiry(resolved.expiresAt) : resolved.expiresAt !== undefined)
        ) {
          refuse();
        }
        deliveries.push({
          sourceId,
          version: resolved.version,
          value: resolved.credential,
          ...(resolved.expiresAt !== undefined ? { expiresAt: resolved.expiresAt } : {}),
        });
        sourceRefs.push(supplied.binding.sourceRef);
      }
      const proofKey = randomBytes(32).toString("hex");
      const secret = material(target, input, proofKey, deliveries);
      const current = await this.sandbox.stagedTarget(context, input);
      if (current.podUid !== target.podUid || current.status) {
        refuse();
      }
      const ownerChecks: (() => undefined)[] = [];
      for (let i = 0; i < deliveries.length; i += 1) {
        const delivery = deliveries[i]!;
        const status = requireProjectionStatus(
          await this.checkProjection(context, sourceRefs[i]!, {
            version: delivery.version,
            credential: delivery.value,
          }),
        );
        if (!status.current) {
          refuse();
        }
        if (status.expiresAt !== delivery.expiresAt) {
          throw seedReleaseError("mismatch");
        }
        ownerChecks.push(status.requireOwner);
      }
      const expiresAt = Math.min(
        ...deliveries.map(({ expiresAt }) =>
          expiresAt === undefined ? Infinity : Date.parse(expiresAt),
        ),
      );
      const acknowledged = await createMaterial(context, input, target, secret, () => {
        for (const check of ownerChecks) {
          check();
        }
        const error = seedReleaseError(expiresAt);
        if (error) {
          throw error;
        }
        return undefined;
      });
      if (acknowledged === "invalid") {
        refuse();
      }
      const retained = await this.sandbox.stagedTarget(context, input);
      if (retained.podUid !== target.podUid) {
        refuse();
      }
      const observed = await this.observedMaterial(context, input, retained, secret.data);
      if (!observed?.current || (acknowledged !== "lost" && observed.uid !== acknowledged.uid)) {
        throw new DependencyUnavailableError("Cannot confirm the Box credential projection.");
      }
      await this.sandbox.nudgeLauncher(retained, "material");
    }
    return {
      credentialProjections: policy.bindings.map((binding) => stockCredentialProjection(binding)),
    };
  }

  async getDeploymentStatus(
    context: CredentialDeploymentContext,
    expected: CredentialDeploymentConfiguration,
  ): Promise<CredentialDeploymentReadiness> {
    const { sandboxId, ...deployment } = expected.targetRef;
    this.requireDeployment(context, deployment);
    if (!sandboxId) {
      refuse();
    }
    const target = await this.sandbox.stagedTarget(context, expected);
    const observed = target.status
      ? await this.observedMaterial(context, expected, target)
      : undefined;
    if (!observed || observed.pending) {
      return { state: "pending" };
    }
    return observed.current
      ? { state: "ready" }
      : { state: "failed", code: "CREDENTIAL_SOURCE_VERSION_CHANGED" };
  }

  async removeDeployment(
    context: CredentialDeploymentContext,
    input: Parameters<CredentialProxyDriver["removeDeployment"]>[1],
  ) {
    if ("unboundDeployment" in input) {
      this.requireDeployment(context, input.unboundDeployment);
      return;
    }
    const { sandboxId, ...deployment } = input.targetRef;
    const ref = this.requireDeployment(context, deployment);
    if (!sandboxId) {
      refuse();
    }
    if (input.bindingRefs !== undefined) {
      const allowed = new Set(
        context.revision.credentialDeployment!.bindings.map((b) => b.bindingRef),
      );
      if (
        input.bindingRefs.length === 0 ||
        input.bindingRefs.some((bindingRef) => !allowed.has(bindingRef))
      ) {
        refuse();
      }
      requireRetirement();
    }
    // Compute stops the Sandbox first. Its teardown fences the Pod and removes
    // the projection. This path cannot delete material belonging to a successor.
    const scope = await this.sandbox.stagedScope(context.namespace.id, context.signal);
    if (
      ref.namespaceName !== scope.namespace ||
      (await readSecret({ ...scope, name: ref.resourceName }, "-material")) ||
      (await readSecret({ ...scope, name: ref.resourceName }, "-refresh"))
    ) {
      refuse();
    }
  }

  async retireSource(
    namespace: Readonly<Namespace>,
    source: CredentialSourceReference,
    signal: AbortSignal,
  ) {
    if (namespace.id !== source.namespaceId) {
      refuse();
    }
    await this.requireSourceUnused(source, signal);
  }

  private async listScopedCopies(source: CredentialSourceReference, signal: AbortSignal) {
    signal.throwIfAborted();
    if (source.kind !== "credential_source" || !source.id) {
      refuse();
    }
    const scope = await this.sandbox.stagedScope(source.namespaceId, signal);
    const selector = Object.entries(scope.labels)
      .map(([k, v]) => k + "=" + v)
      .join(",");
    const copies = await withComputeAbortSignal(signal, () =>
      scope.client.list<V1ConfigMap>(
        "v1",
        "ConfigMap",
        scope.namespace,
        undefined,
        undefined,
        undefined,
        undefined,
        selector,
      ),
    );
    signal.throwIfAborted();
    if (asRecord(copies.metadata)?.continue || copies.metadata?._continue) {
      refuse();
    }
    const names = new Set(copies.items.map((item) => item.metadata?.name));
    const bases: V1ConfigMap[] = [];
    for (const copy of copies.items) {
      const name = copy.metadata?.name;
      const base = name?.replace(/-(listener|release)$/u, "");
      if (!base || !names.has(base)) {
        refuse();
      }
      if (name !== base) {
        continue;
      }
      if (!copy.data?.["workload.json"]) {
        refuse();
      }
      bases.push(copy);
    }
    return { scope, bases };
  }

  private async assertRenewalAuthorized(
    source: CredentialSourceReference,
    targets: readonly V1ConfigMap[],
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.isPaired()) {
      refuse();
    }
    if (!this.renewalAuthorizer) {
      throw new DependencyUnavailableError("Strands Box needs a renewal authorizer.");
    }
    for (const copy of targets) {
      const agentId = copy.metadata?.labels?.["openclaw.dev/agent"];
      const revisionId = copy.metadata?.labels?.["openclaw.dev/revision"];
      if (
        !agentId ||
        !revisionId ||
        !(await this.renewalAuthorizer(source, agentId, revisionId, signal))
      ) {
        requireRetirement();
      }
    }
  }

  async notifyCredentialUpdated(
    notification: CredentialUpdateNotification,
    resolve: () => Promise<ResolvedCredential>,
    signal: AbortSignal,
  ) {
    const source = notification.sourceRef;
    const { scope, bases } = await this.listScopedCopies(source, signal);
    const rotatingTargets: V1ConfigMap[] = [];
    for (const copy of bases) {
      const sources = stagedSourcesFromManifest(copy.data!["workload.json"]!);
      for (const entry of sources) {
        if (entry.sourceId !== source.id) {
          continue;
        }
        if (this.sandbox.guardedModelOnly || !entry.rotating) {
          requireRetirement();
        }
        rotatingTargets.push(copy);
        break;
      }
    }
    if (rotatingTargets.length === 0) {
      return;
    }
    const maxRefreshWriteAttempts = 8;
    for (const copy of rotatingTargets) {
      const base = copy.metadata!.name!;
      const labels = copy.metadata?.labels ?? scope.labels;
      let written = false;
      for (let attempt = 0; attempt < maxRefreshWriteAttempts; attempt += 1) {
        await this.assertRenewalAuthorized(source, rotatingTargets, signal);
        const existing = await readSecret({ ...scope, name: base }, "-refresh");
        signal.throwIfAborted();
        // Read the Secret before resolving. A competing delivery then conflicts on create
        // or resourceVersion, and the retry resolves current material instead of replaying it.
        await this.assertRenewalAuthorized(source, rotatingTargets, signal);
        const resolved = await resolve();
        signal.throwIfAborted();
        if (
          !isValidVersion(resolved.version) ||
          !isValidSecretValue(resolved.credential) ||
          !isValidExpiry(resolved.expiresAt)
        ) {
          refuse();
        }
        const tokens = {
          ...readRefreshTokens(existing),
          [source.id]: {
            version: resolved.version,
            value: resolved.credential,
            expiresAt: resolved.expiresAt,
          },
        };
        const data = projectionData("tokens.json", { tokens });
        if (existing) {
          if (existing.metadata?.deletionTimestamp) {
            throw new DependencyUnavailableError("The Box refresh Secret is terminating.");
          }
          const resourceVersion = existing.metadata?.resourceVersion;
          if (!resourceVersion) {
            throw new DependencyUnavailableError(
              "The Box refresh Secret is missing its resourceVersion.",
            );
          }
          await this.assertRenewalAuthorized(source, [copy], signal);
          try {
            await scope.client.patch(
              {
                apiVersion: "v1",
                kind: "Secret",
                metadata: {
                  name: `${base}-refresh`,
                  namespace: scope.namespace,
                  ...(existing.metadata?.uid ? { uid: existing.metadata.uid } : {}),
                  resourceVersion,
                },
                data,
              },
              undefined,
              undefined,
              undefined,
              undefined,
              PatchStrategy.MergePatch,
            );
            written = true;
            break;
          } catch (error) {
            const status = numericErrorStatus(error);
            if ((status === 409 || status === 404) && attempt + 1 < maxRefreshWriteAttempts) {
              continue;
            }
            throw new DependencyUnavailableError(
              "Cannot update the Box credential refresh Secret.",
            );
          }
        } else {
          let ownerReferences:
            { apiVersion: string; kind: string; name: string; uid: string }[] | undefined;
          try {
            const listener = await scope.client.read<V1ConfigMap>({
              apiVersion: "v1",
              kind: "ConfigMap",
              metadata: { name: `${base}-listener`, namespace: scope.namespace },
            });
            const podUid = listener.data?.podUid;
            if (podUid) {
              const podList = await scope.client.list<V1Pod>(
                "v1",
                "Pod",
                scope.namespace,
                undefined,
                undefined,
                undefined,
                undefined,
                Object.entries(labels)
                  .map(([k, v]) => `${k}=${v}`)
                  .join(","),
              );
              const pod = podList.items.find((p) => p.metadata?.uid === podUid);
              if (pod?.metadata?.name && pod.metadata.uid) {
                ownerReferences = [
                  { apiVersion: "v1", kind: "Pod", name: pod.metadata.name, uid: pod.metadata.uid },
                ];
              }
            }
          } catch {
            // A target that has not pinned a Pod yet can still accept the revision-labeled refresh Secret.
          }
          signal.throwIfAborted();
          await this.assertRenewalAuthorized(source, [copy], signal);
          try {
            await scope.client.create({
              apiVersion: "v1",
              kind: "Secret",
              metadata: {
                name: `${base}-refresh`,
                namespace: scope.namespace,
                labels,
                ...(ownerReferences ? { ownerReferences } : {}),
              },
              type: "Opaque",
              data,
            });
            written = true;
            break;
          } catch (error) {
            if (numericErrorStatus(error) === 409 && attempt + 1 < maxRefreshWriteAttempts) {
              // Another concurrent renewal created the refresh Secret first; re-read it,
              // merge only this Source's entry, and patch with its current resourceVersion.
              continue;
            }
            throw new DependencyUnavailableError("Cannot write the Box credential refresh Secret.");
          }
        }
      }
      if (!written) {
        throw new DependencyUnavailableError("Cannot update the Box credential refresh Secret.");
      }
    }
  }

  async requireSourceUnused(source: CredentialSourceReference, signal: AbortSignal) {
    const { bases } = await this.listScopedCopies(source, signal);
    for (const copy of bases) {
      const sources = stagedSourcesFromManifest(copy.data!["workload.json"]!);
      if (sources.some((entry) => entry.sourceId === source.id)) {
        requireRetirement();
      }
    }
  }
}
