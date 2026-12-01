import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { V1ConfigMap, V1Secret } from "@kubernetes/client-node";
import { CredentialSourceId } from "@openclaw-enterprise/contracts";
import type {
  CredentialDeploymentConfiguration,
  CredentialDeploymentContext,
  CredentialDeploymentReadiness,
  CredentialDeploymentRef,
  CredentialProjection,
  CredentialProxyDriver,
  CredentialSourceReference,
  CredentialUpdateNotification,
  DeploymentCredentialBinding,
  Namespace,
  ResolvedCredential,
  TokenServiceSourceInstance,
} from "@openclaw-enterprise/contracts";
import {
  CredentialWithdrawalRefusedError,
  DependencyUnavailableError,
  ResourceStateConflictError,
} from "@openclaw-enterprise/occ";
import { asRecord, numericErrorStatus } from "@openclaw-enterprise/utils";
import { Check } from "typebox/value";
import { withComputeAbortSignal } from "../compute/operation-context.ts";
import type { StrandsBoxSandboxDriver } from "../sandbox/strands-box.ts";

type Projection = { version: string; credential: string };
type Material = Projection & { proofKey: string };
type ProjectionFailure = { conflict: string } | { unavailable: string };
type ProjectionCheck =
  | { version: "current" | "changed"; checkSelection: () => { unavailable: string } | undefined }
  | ProjectionFailure;
type ProjectionStatus = { current: boolean; requireOwner: () => undefined };
type VerifyProjection = (
  source: TokenServiceSourceInstance,
  projected: Projection,
  signal: AbortSignal,
) => Promise<ProjectionCheck>;
type Target = Awaited<ReturnType<StrandsBoxSandboxDriver["stagedTarget"]>>;

function refuse(): never {
  throw new Error("Strands Box credential delivery does not match the admitted execution.");
}

function requireRetirement(): never {
  throw new CredentialWithdrawalRefusedError(
    "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT",
    "Stop the Strands Box execution before changing its static model credential.",
  );
}

function resource(target: Pick<Target, "name" | "namespace">) {
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: target.name + "-material", namespace: target.namespace },
  };
}

async function readMaterial(target: Pick<Target, "name" | "namespace" | "client">) {
  try {
    const secret = await target.client.read<V1Secret>(resource(target));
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

function parseMaterial(version: unknown, value: unknown, proofKey: unknown): Material | undefined {
  if (
    typeof proofKey !== "string" ||
    !/^[a-f0-9]{64}$/u.test(proofKey) ||
    typeof version !== "string" ||
    !/^[a-zA-Z0-9_.:-]{1,256}$/u.test(version) ||
    typeof value !== "string" ||
    !/^[!-~]{16,4096}$/u.test(value) ||
    value.startsWith("strands_box_")
  ) {
    return undefined;
  }
  return { version, credential: value, proofKey };
}

function material(
  target: Target,
  expected: CredentialDeploymentConfiguration,
  sourceId: string,
  { version, credential: value, proofKey }: Material,
) {
  const payload = {
    sandboxId: expected.targetRef.sandboxId,
    configurationId: expected.configurationId,
    podUid: target.podUid,
    proofKey,
    deliveries: [{ sourceId, version, value }],
  };
  const ref = resource(target);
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
    data: { "material.json": Buffer.from(JSON.stringify(payload)).toString("base64") },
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

// The launcher may have cached a different value before the Secret was restored.
function matchesLauncher(
  status: NonNullable<Target["status"]>,
  sourceId: string,
  projected: Material,
) {
  if (status.versions[sourceId] !== projected.version) {
    return false;
  }
  const proof = createHmac("sha256", Buffer.from(projected.proofKey, "hex"))
    .update(status.challenge)
    .update(projected.credential)
    .digest();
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
  const sourceId = context.revision.credentialDeployment!.bindings[0]!.sourceRef.id;
  let payload: Record<string, unknown> | undefined;
  try {
    payload = asRecord(
      JSON.parse(Buffer.from(secret.data?.["material.json"] ?? "", "base64").toString()),
    );
  } catch {
    // The parser's error can contain secret bytes.
    return undefined;
  }
  const deliveries = payload?.deliveries;
  const delivery = Array.isArray(deliveries) ? asRecord(deliveries[0]) : undefined;
  const projected = parseMaterial(delivery?.version, delivery?.value, payload?.proofKey);
  const uid = secret.metadata?.uid;
  if (!projected || !uid || !matchesPodOwner(secret.metadata, target)) {
    return undefined;
  }
  if (!matchesSecret(secret, material(target, expected, sourceId, projected))) {
    return undefined;
  }
  if (sentData !== undefined && !isDeepStrictEqual(secret.data, sentData)) {
    return undefined;
  }
  if (target.status && !matchesLauncher(target.status, sourceId, projected)) {
    return undefined;
  }
  return { version: projected.version, credential: projected.credential, uid };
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
  // Keep local refusals outside the lost-reply path. Nothing has been sent yet.
  requireOwner();
  context.signal.throwIfAborted();
  try {
    reply = await target.client.create(secret);
  } catch {
    return "lost" as const;
  }
  const acknowledged = reply && inspectMaterial(context, expected, target, reply, secret.data);
  return acknowledged ? { uid: acknowledged.uid } : ("invalid" as const);
}

// Adapt the check to the Sandbox observer and Credential Proxy contracts.
function requireProjectionStatus(check: ProjectionStatus | ProjectionFailure | "binding-changed") {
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

export function stockCredentialProjection(
  binding: DeploymentCredentialBinding,
): CredentialProjection {
  return {
    bindingRef: binding.bindingRef,
    environment: binding.projection.environment,
    placeholder: { kind: "runtime" },
  };
}

/** Delivery only. Stock Box handles authorized provider requests inside the Pod. */
export class StrandsBoxCredentialProxyDriver implements CredentialProxyDriver {
  readonly capability = "credential_proxy_delivery" as const;
  readonly id: string;
  readonly implementation: string;
  private readonly sandbox: StrandsBoxSandboxDriver;
  private readonly isPaired: () => boolean;
  private verifyProjection?: VerifyProjection;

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

  bindProjectionVerifier(verify: VerifyProjection) {
    this.verifyProjection = verify;
  }

  private async checkProjection(
    context: CredentialDeploymentContext,
    projected: Projection,
  ): Promise<ProjectionStatus | ProjectionFailure | "binding-changed"> {
    const verify = this.verifyProjection;
    const auth = context.revision.harnessAuth;
    const source = context.revision.credentialDeployment!.bindings[0]!.sourceRef;
    if (
      !verify ||
      auth.method !== "credential_source" ||
      !auth.tokenServiceInstanceId ||
      auth.sourceId !== source.id ||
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
    const secret = await readMaterial(target);
    context.signal.throwIfAborted();
    if (!secret) {
      return undefined;
    }
    const projected = inspectMaterial(context, expected, target, secret, sentData);
    if (!projected) {
      refuse();
    }
    return {
      uid: projected.uid,
      ...requireProjectionStatus(await this.checkProjection(context, projected)),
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
    const supplied = input.bindings[0];
    if (
      !policy ||
      !supplied ||
      input.bindings.length !== 1 ||
      supplied.sharedProviderRef !== undefined ||
      !isDeepStrictEqual(supplied.binding, policy.bindings[0]) ||
      !isDeepStrictEqual(input.injectionPolicies, policy.injectionPolicies)
    ) {
      refuse();
    }
    const { binding } = supplied;
    const target = await this.sandbox.stagedTarget(context, input);
    const installed = await this.observedMaterial(context, input, target);
    if (installed && !installed.current) {
      refuse();
    }
    if (!installed) {
      if (target.status) {
        refuse();
      }
      const resolved = await supplied.resolveCredential();
      if (resolved.expiresAt !== undefined) {
        refuse();
      }
      const projected = parseMaterial(
        resolved.version,
        resolved.credential,
        randomBytes(32).toString("hex"),
      );
      if (!projected) {
        refuse();
      }
      const secret = material(target, input, binding.sourceRef.id, projected);
      const current = await this.sandbox.stagedTarget(context, input);
      if (current.podUid !== target.podUid || current.status) {
        refuse();
      }
      const check = await this.checkProjection(context, {
        version: projected.version,
        credential: projected.credential,
      });
      const status = requireProjectionStatus(check);
      if (!status.current) {
        refuse();
      }
      const acknowledged = await createMaterial(
        context,
        input,
        target,
        secret,
        status.requireOwner,
      );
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
    }
    return { credentialProjections: [stockCredentialProjection(binding)] };
  }

  async getDeploymentStatus(
    context: CredentialDeploymentContext,
    expected: CredentialDeploymentConfiguration,
  ): Promise<CredentialDeploymentReadiness> {
    const target = await this.sandbox.stagedTarget(context, expected);
    const observed = target.status
      ? await this.observedMaterial(context, expected, target)
      : undefined;
    if (!observed) {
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
      if (
        !isDeepStrictEqual(
          input.bindingRefs,
          context.revision.credentialDeployment!.bindings.map((b) => b.bindingRef),
        )
      ) {
        refuse();
      }
      requireRetirement();
    }
    // Compute stops the Sandbox first. Its teardown fences the Pod and removes
    // the projection. This path cannot delete material belonging to a successor.
    const scope = await this.sandbox.stagedScope(context.namespace.id);
    if (
      ref.namespaceName !== scope.namespace ||
      (await readMaterial({ ...scope, name: ref.resourceName }))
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

  async notifyCredentialUpdated(
    notification: CredentialUpdateNotification,
    _resolve: () => Promise<ResolvedCredential>,
    signal: AbortSignal,
  ) {
    await this.requireSourceUnused(notification.sourceRef, signal);
  }

  async requireSourceUnused(source: CredentialSourceReference, signal: AbortSignal) {
    signal.throwIfAborted();
    if (source.kind !== "credential_source" || !source.id) {
      refuse();
    }
    const scope = await this.sandbox.stagedScope(source.namespaceId);
    // Immutable workload inputs precede resolution and outlive delivery.
    // Refuse updates even while a copy is being staged. No Secret list grant.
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
    for (const copy of copies.items) {
      const name = copy.metadata?.name;
      const base = name?.replace(/-(listener|release)$/u, "");
      if (!base || !names.has(base)) {
        refuse();
      }
      if (name !== base) {
        continue;
      }
      const manifest = copy.data?.["workload.json"];
      if (!manifest) {
        refuse();
      }
      const staged = asRecord(JSON.parse(manifest))?.stockStaged;
      const sourceId = asRecord(staged)?.sourceId;
      if (!Check(CredentialSourceId, sourceId)) {
        refuse();
      }
      if (sourceId === source.id) {
        requireRetirement();
      }
    }
  }
}
