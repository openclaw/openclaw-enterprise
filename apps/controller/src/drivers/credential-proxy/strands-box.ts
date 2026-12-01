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
} from "@openclaw-enterprise/occ";
import { asRecord, numericErrorStatus } from "@openclaw-enterprise/utils";
import { Check } from "typebox/value";
import { withComputeAbortSignal } from "../compute/operation-context.ts";
import type { StrandsBoxSandboxDriver } from "../sandbox/strands-box.ts";

type Projection = { version: string; credential: string };
type VerifyProjection = (
  source: TokenServiceSourceInstance,
  projected: Projection,
  signal: AbortSignal,
) => Promise<boolean>;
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
    if (!secret) {
      refuse();
    }
    return secret;
  } catch (error) {
    if (numericErrorStatus(error) === 404) {
      return undefined;
    }
    throw new DependencyUnavailableError("Cannot inspect the Box credential projection.");
  }
}

function material(
  target: Target,
  expected: CredentialDeploymentConfiguration,
  sourceId: string,
  version: unknown,
  value: unknown,
  proofKey: unknown,
) {
  if (
    typeof proofKey !== "string" ||
    !/^[a-f0-9]{64}$/u.test(proofKey) ||
    typeof version !== "string" ||
    !/^[a-zA-Z0-9_.:-]{1,256}$/u.test(version) ||
    typeof value !== "string" ||
    !/^[!-~]{16,4096}$/u.test(value) ||
    value.startsWith("strands_box_")
  ) {
    refuse();
  }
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

// The immutable Pod-owned Secret records the intended version. Only a matching
// report from the pinned launcher confirms it received that version.
function inspectMaterial(
  context: CredentialDeploymentContext,
  expected: CredentialDeploymentConfiguration,
  target: Target,
  secret: V1Secret,
  sentData?: V1Secret["data"],
) {
  const sourceId = context.revision.credentialDeployment!.bindings[0]!.sourceRef.id;
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(secret.data?.["material.json"] ?? "", "base64").toString());
  } catch {
    // The parser's error can contain secret bytes.
    refuse();
  }
  const deliveries = asRecord(payload)?.deliveries;
  const delivery = Array.isArray(deliveries) ? asRecord(deliveries[0]) : undefined;
  const version = delivery?.version;
  const proofKey = asRecord(payload)?.proofKey;
  const desired = material(target, expected, sourceId, version, delivery?.value, proofKey);
  const owner = secret.metadata?.ownerReferences?.[0];
  if (
    typeof version !== "string" ||
    typeof delivery?.value !== "string" ||
    typeof proofKey !== "string" ||
    secret.metadata?.name !== desired.metadata.name ||
    secret.metadata.namespace !== desired.metadata.namespace ||
    secret.immutable !== true ||
    secret.type !== desired.type ||
    !secret.metadata?.uid ||
    secret.metadata.deletionTimestamp ||
    !isDeepStrictEqual(secret.metadata.labels, desired.metadata.labels) ||
    secret.metadata.ownerReferences?.length !== 1 ||
    owner?.apiVersion !== "v1" ||
    owner.kind !== "Pod" ||
    owner.name !== target.podName ||
    owner.uid !== target.podUid ||
    !isDeepStrictEqual(secret.data, desired.data) ||
    (sentData !== undefined && !isDeepStrictEqual(secret.data, sentData)) ||
    (target.status && target.status.versions[sourceId] !== version)
  ) {
    refuse();
  }
  // Verify the value read once by the held launcher, including when the
  // Secret now contains the right bytes but the launcher cached different ones.
  if (target.status) {
    const proof = createHmac("sha256", Buffer.from(proofKey, "hex"))
      .update(target.status.challenge)
      .update(delivery.value)
      .digest();
    if (!timingSafeEqual(proof, Buffer.from(target.status.materialProof, "hex"))) {
      refuse();
    }
  }
  return { version, credential: delivery.value, uid: secret.metadata.uid };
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
  private verifyProjection?: VerifyProjection;

  constructor(sandbox: StrandsBoxSandboxDriver) {
    if (!sandbox.agentResponsesGrant) {
      refuse();
    }
    this.sandbox = sandbox;
    sandbox.bindMaterialObserver((context, expected, target) =>
      this.observedMaterial(context, expected, target),
    );
    this.id = sandbox.id;
    this.implementation = sandbox.implementation;
  }

  bindProjectionVerifier(verify: VerifyProjection) {
    this.verifyProjection = verify;
  }

  private async isCurrent(context: CredentialDeploymentContext, projected: Projection) {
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
      throw new DependencyUnavailableError(
        "Strands Box needs the recorded TokenService and Source.",
      );
    }
    const current = await verify(
      { sourceRef: source, tokenServiceInstanceId: auth.tokenServiceInstanceId },
      projected,
      context.signal,
    );
    context.signal.throwIfAborted();
    if (this.verifyProjection !== verify) {
      refuse();
    }
    return current;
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
    return { uid: projected.uid, current: await this.isCurrent(context, projected) };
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
      const secret = material(
        target,
        input,
        binding.sourceRef.id,
        resolved.version,
        resolved.credential,
        randomBytes(32).toString("hex"),
      );
      const current = await this.sandbox.stagedTarget(context, input);
      if (current.podUid !== target.podUid || current.status) {
        refuse();
      }
      if (
        !resolved.version ||
        !(await this.isCurrent(context, {
          version: resolved.version,
          credential: resolved.credential,
        }))
      ) {
        refuse();
      }
      context.signal.throwIfAborted();
      // Never forward a Secret-bearing SDK error. A failed CREATE can have
      // committed, but a malformed success must not be mistaken for a lost reply.
      const lostReply = Symbol("lost reply");
      let reply: V1Secret | typeof lostReply;
      try {
        reply = await target.client.create(secret);
      } catch {
        reply = lostReply;
      }
      if (!reply) {
        refuse();
      }
      const acknowledgedUid =
        reply !== lostReply
          ? inspectMaterial(context, input, target, reply, secret.data).uid
          : undefined;
      const retained = await this.sandbox.stagedTarget(context, input);
      if (retained.podUid !== target.podUid) {
        refuse();
      }
      const observed = await this.observedMaterial(context, input, retained, secret.data);
      if (
        !observed?.current ||
        (acknowledgedUid !== undefined && observed.uid !== acknowledgedUid)
      ) {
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
