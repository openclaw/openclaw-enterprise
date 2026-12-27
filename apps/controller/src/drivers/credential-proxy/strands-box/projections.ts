import { createHmac, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { V1Secret } from "@kubernetes/client-node";
import {
  CredentialSourceId,
  usesSharedTokenLifecycle,
  type CredentialDeploymentConfiguration,
  type CredentialDeploymentContext,
  type CredentialProjection,
  type CredentialSourceReference,
  type DeploymentCredentialBinding,
  type TokenServiceSourceInstance,
} from "@openclaw-enterprise/contracts";
import {
  ActivationPendingError,
  CredentialWithdrawalRefusedError,
  DependencyUnavailableError,
  ResourceStateConflictError,
} from "@openclaw-enterprise/occ";
import { asRecord, numericErrorStatus, raceAbortSignal } from "@openclaw-enterprise/utils";
import { Check } from "typebox/value";
import { requireGuardedCreate } from "../../kubernetes/client.ts";
import type { StrandsBoxSandboxDriver } from "../../sandbox/strands-box/driver.ts";

export { raceAbortSignal };

export type Projection = { version: string; credential: string };
export type ProjectionFailure = { conflict: string } | { unavailable: string };
export type GitDelivery = { version: string; pending: boolean };
export type ProjectionCheck =
  | {
      version: "current" | "changed";
      expiresAt?: string;
      gitDelivery?: GitDelivery;
      checkSelection: () => { unavailable: string } | undefined;
    }
  | ProjectionFailure;
export type ProjectionStatus = {
  current: boolean;
  gitDelivery: GitDelivery | undefined;
  expiresAt: string | undefined;
  requireOwner: () => undefined;
};
export type ProjectionResult = ProjectionStatus | ProjectionFailure | "binding-changed";
export type VerifyProjection = (
  source: TokenServiceSourceInstance,
  projected: Projection,
  signal: AbortSignal,
) => Promise<ProjectionCheck>;
export type RenewalAuthorizer = (
  sourceRef: CredentialSourceReference,
  agentId: string,
  revisionId: string,
  signal: AbortSignal,
) => Promise<boolean>;
export type Target = Awaited<ReturnType<StrandsBoxSandboxDriver["stagedTarget"]>>;

export interface DeliveryEntry {
  readonly sourceId: string;
  readonly version: string;
  readonly value: string;
  readonly expiresAt?: string;
}

export interface RefreshTokenRecord {
  readonly version: string;
  readonly value: string;
  readonly expiresAt: string;
}

export type Rotation = {
  sourceRef: CredentialSourceReference;
  delivery: DeliveryEntry;
  before: GitDelivery | undefined;
};
export type DeliveryState = "current" | "pending" | "changed";
export type SeedDeadline = number | "mismatch";

export interface ManifestStagedSource {
  readonly sourceId: string;
  readonly rotating: boolean;
}

export function refuse(): never {
  throw new Error("Strands Box credential delivery does not match the admitted execution.");
}

export function requireRetirement(): never {
  throw new CredentialWithdrawalRefusedError(
    "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT",
    "Stop the Strands Box execution before changing its static credential.",
  );
}

export function assertDeliveryActive(signal: AbortSignal, isSettled: () => boolean): void {
  signal.throwIfAborted();
  if (isSettled()) {
    throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }
}

export function isValidDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

export function isValidVersion(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,256}$/u.test(value);
}

export function isValidSecretValue(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[!-~]{16,4096}$/u.test(value) &&
    !value.startsWith("strands_box_")
  );
}

export function isValidExpiry(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 64 &&
    Number.isFinite(Date.parse(value))
  );
}

export function isRotatingSourceType(sourceType: string | undefined): boolean {
  return sourceType === "github-app-installation" || usesSharedTokenLifecycle(sourceType);
}

export function bindingSourceType(
  context: CredentialDeploymentContext,
  sourceId: string,
): string | undefined {
  return context.revision.credentialSources?.find((s) => s.sourceId === sourceId)?.sourceType;
}

export function resource(
  target: Pick<Target, "name" | "namespace">,
  suffix: "-material" | "-refresh",
) {
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: target.name + suffix, namespace: target.namespace },
  };
}

export async function readSecret(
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

export function readRefreshTokens(
  secret: V1Secret | undefined,
): Record<string, RefreshTokenRecord> {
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

export function projectionData(file: "material.json" | "tokens.json", payload: object) {
  const bytes = Buffer.from(JSON.stringify(payload));
  if (bytes.length > MAX_PROJECTION_BYTES) {
    throw new ResourceStateConflictError(
      `Strands Box ${file} exceeds ${MAX_PROJECTION_BYTES} bytes.`,
    );
  }
  return { [file]: bytes.toString("base64") };
}

export function material(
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

export function matchesPodOwner(
  metadata: V1Secret["metadata"],
  target: Pick<Target, "podName" | "podUid">,
) {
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

export function inspectMaterial(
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
  const staticDeliveries = deliveries.filter(
    (entry) => !isRotatingSourceType(bindingSourceType(context, entry.sourceId)),
  );
  if (!staticDeliveries.some((entry) => entry.sourceId === modelSourceId)) {
    return undefined;
  }
  if (target.status && !matchesLauncher(target.status, versions, proofKey, staticDeliveries)) {
    return undefined;
  }
  return { uid, deliveries, versions };
}

// A lost reply can be reconciled by readback. A malformed success cannot.
// Never forward the SDK error, which may contain the Secret.
export async function createMaterial(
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
        await target.verifyTarget();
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
export function requireProjectionStatus(check: ProjectionResult) {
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

export function observedRefreshTokens(target: Target, secret: V1Secret | undefined) {
  if (secret) {
    const { metadata } = secret;
    if (
      secret.type !== "Opaque" ||
      metadata?.deletionTimestamp ||
      !Object.entries(target.labels).every(([key, value]) => metadata?.labels?.[key] === value) ||
      !matchesPodOwner(metadata, target)
    ) {
      refuse();
    }
  }
  return readRefreshTokens(secret);
}

export function effectiveExpiryMs(
  deliveredExpiresAt: string | undefined,
  statusExpiresAt: string | undefined,
): number {
  return Math.min(
    Date.parse(deliveredExpiresAt ?? ""),
    statusExpiresAt === undefined ? Infinity : Date.parse(statusExpiresAt),
  );
}

export function rotationState(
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
  if (!usesSharedTokenLifecycle(bindingSourceType(context, sourceRef.id))) {
    const after = status.gitDelivery;
    if (!before || !after || (!before.pending && before.version === after.version)) {
      return "changed";
    }
    const onlyRepositories = context.revision.credentialDeployment!.bindings.every(
      (binding) => binding.sourceRef.id !== sourceRef.id || binding.consumer.kind === "repository",
    );
    if (!onlyRepositories) {
      return "changed";
    }
  }
  // A missed delivery leaves this Pod on its previous token until retry or expiry.
  // Honor any earlier custody deadline (e.g. a shortened or closed GitHub App token).
  const expiresAt = (refreshed ?? delivery).expiresAt;
  if (expiresAt === undefined) {
    return "changed";
  }
  if (effectiveExpiryMs(expiresAt, status.expiresAt) > Date.now()) {
    return "pending";
  }
  return status.current ? "changed" : "expired";
}

export function seedReleaseError(deadline: SeedDeadline) {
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

export function stagedSourcesFromManifest(raw: string): readonly ManifestStagedSource[] {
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
