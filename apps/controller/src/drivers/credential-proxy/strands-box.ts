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
} from "@openclaw-enterprise/contracts";
import {
  CredentialWithdrawalRefusedError,
  DependencyUnavailableError,
} from "@openclaw-enterprise/occ";
import { asRecord, numericErrorStatus } from "@openclaw-enterprise/utils";
import { Check } from "typebox/value";
import { withComputeAbortSignal } from "../compute/operation-context.ts";
import type { StrandsBoxSandboxDriver } from "../sandbox/strands-box.ts";

type CurrentVersion = (source: CredentialSourceReference, signal: AbortSignal) => Promise<string>;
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
    return await target.client.read<V1Secret>(resource(target, suffix));
  } catch (error) {
    if (numericErrorStatus(error) === 404) {
      return undefined;
    }
    throw new DependencyUnavailableError("Cannot inspect the Box credential projection.");
  }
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

function material(
  target: Target,
  expected: CredentialDeploymentConfiguration,
  deliveries: readonly DeliveryEntry[],
) {
  if (deliveries.length === 0) {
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
    data: { "material.json": Buffer.from(JSON.stringify(payload)).toString("base64") },
  };
}

// The immutable Pod-owned Secret records the intended versions. Only a matching
// report from the pinned launcher confirms it received those versions.
async function projectedVersions(
  context: CredentialDeploymentContext,
  expected: CredentialDeploymentConfiguration,
  target: Target,
): Promise<Record<string, string> | undefined> {
  const secret = await readSecret(target, "-material");
  context.signal.throwIfAborted();
  if (!secret) {
    return undefined;
  }
  const expectedSourceIds = [
    ...new Set(context.revision.credentialDeployment!.bindings.map((b) => b.sourceRef.id)),
  ];
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(secret.data?.["material.json"] ?? "", "base64").toString());
  } catch {
    // The parser's error can contain secret bytes.
    refuse();
  }
  const rawDeliveries = asRecord(payload)?.deliveries;
  if (!Array.isArray(rawDeliveries) || rawDeliveries.length !== expectedSourceIds.length) {
    refuse();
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
      refuse();
    }
    const rotating = isRotatingSourceType(bindingSourceType(context, expectedSourceId));
    if (rotating ? !isValidExpiry(entry.expiresAt) : entry.expiresAt !== undefined) {
      refuse();
    }
    deliveries.push({
      sourceId: expectedSourceId,
      version: entry.version,
      value: entry.value,
      ...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt as string } : {}),
    });
    versions[expectedSourceId] = entry.version;
  }
  const desired = material(target, expected, deliveries);
  const owner = secret.metadata?.ownerReferences?.[0];
  if (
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
    (target.status && !isDeepStrictEqual(target.status.versions, versions))
  ) {
    refuse();
  }
  return versions;
}

export async function observedMaterialVersions(
  context: CredentialDeploymentContext,
  expected: CredentialDeploymentConfiguration,
  target: Target,
): Promise<Record<string, string> | undefined> {
  return target.status ? projectedVersions(context, expected, target) : undefined;
}

export async function observedMaterialVersion(
  context: CredentialDeploymentContext,
  expected: CredentialDeploymentConfiguration,
  target: Target,
): Promise<string | undefined> {
  const versions = await observedMaterialVersions(context, expected, target);
  const modelSourceId = context.revision.credentialDeployment?.bindings[0]?.sourceRef.id;
  return versions && modelSourceId ? versions[modelSourceId] : undefined;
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

type RenewalAuthorizer = (
  sourceRef: CredentialSourceReference,
  agentId: string,
  revisionId: string,
  signal: AbortSignal,
) => Promise<boolean>;

/** Delivery only. Stock Box handles authorized provider requests inside the Pod. */
export class StrandsBoxCredentialProxyDriver implements CredentialProxyDriver {
  readonly capability = "credential_proxy_delivery" as const;
  readonly id: string;
  readonly implementation: string;
  private readonly sandbox: StrandsBoxSandboxDriver;
  private currentVersion?: CurrentVersion;
  private renewalAuthorizer?: RenewalAuthorizer;

  constructor(sandbox: StrandsBoxSandboxDriver) {
    if (!sandbox.agentResponsesGrant) {
      refuse();
    }
    this.sandbox = sandbox;
    this.id = sandbox.id;
    this.implementation = sandbox.implementation;
  }

  bindCurrentVersion(resolve: CurrentVersion) {
    this.currentVersion = resolve;
  }

  bindRenewalAuthorizer(authorize: RenewalAuthorizer) {
    this.renewalAuthorizer = authorize;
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
    if (!(await projectedVersions(context, input, target))) {
      if (target.status) {
        refuse();
      }
      const seenSources = new Set<string>();
      const deliveries: DeliveryEntry[] = [];
      const expectedVersions: Record<string, string> = {};
      for (const supplied of input.bindings) {
        const sourceId = supplied.binding.sourceRef.id;
        if (seenSources.has(sourceId)) {
          continue;
        }
        seenSources.add(sourceId);
        const resolved = await supplied.resolveCredential();
        const rotating = isRotatingSourceType(bindingSourceType(context, sourceId));
        if (
          typeof resolved.version !== "string" ||
          !resolved.version ||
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
        expectedVersions[sourceId] = resolved.version;
      }
      const secret = material(target, input, deliveries);
      const current = await this.sandbox.stagedTarget(context, input);
      if (current.podUid !== target.podUid || current.status) {
        refuse();
      }
      context.signal.throwIfAborted();
      try {
        await target.client.create(secret);
      } catch {
        // Never forward a Secret-bearing SDK error or overwrite a concurrent
        // delivery. Reconcile a lost acknowledgement against immutable state.
        if (!isDeepStrictEqual(await projectedVersions(context, input, target), expectedVersions)) {
          throw new DependencyUnavailableError("Cannot confirm the Box credential projection.");
        }
      }
    }
    return {
      credentialProjections: policy.bindings.map((binding) => stockCredentialProjection(binding)),
    };
  }

  async getDeploymentStatus(
    context: CredentialDeploymentContext,
    expected: CredentialDeploymentConfiguration,
  ): Promise<CredentialDeploymentReadiness> {
    const target = await this.sandbox.stagedTarget(context, expected);
    const observed = await observedMaterialVersions(context, expected, target);
    if (!observed) {
      return { state: "pending" };
    }
    if (!this.currentVersion) {
      throw new DependencyUnavailableError("Strands Box needs the selected TokenService.");
    }
    let refreshTokens: Record<string, RefreshTokenRecord> | undefined;
    const checked = new Set<string>();
    for (const binding of context.revision.credentialDeployment!.bindings) {
      const sourceId = binding.sourceRef.id;
      if (checked.has(sourceId)) {
        continue;
      }
      checked.add(sourceId);
      const current = await this.currentVersion(binding.sourceRef, context.signal);
      context.signal.throwIfAborted();
      if (observed[sourceId] === current) {
        continue;
      }
      // Pre-release held-launcher readiness (`target.status?.released !== true`) must ONLY be
      // satisfied by the pinned launcher receipt confirming the exact immutable `-material`
      // version, so Compute can never release a held launcher on a stale v1 receipt while v2
      // exists only in `-refresh`. Post-release, stock-credsd hot-reloads `/run/strands-refresh/tokens.json`
      // for rotating Sources without restarting the Pod.
      if (
        target.status?.released === true &&
        isRotatingSourceType(bindingSourceType(context, sourceId))
      ) {
        if (refreshTokens === undefined) {
          const refreshSecret = await readSecret(target, "-refresh");
          context.signal.throwIfAborted();
          if (refreshSecret) {
            const owner = refreshSecret.metadata?.ownerReferences?.[0];
            const validOwner =
              !refreshSecret.metadata?.ownerReferences?.length ||
              (refreshSecret.metadata.ownerReferences.length === 1 &&
                owner?.apiVersion === "v1" &&
                owner.kind === "Pod" &&
                owner.name === target.podName &&
                owner.uid === target.podUid);
            const labelsMatch = Object.entries(target.labels).every(
              ([k, v]) => refreshSecret.metadata?.labels?.[k] === v,
            );
            if (
              refreshSecret.type !== "Opaque" ||
              refreshSecret.metadata?.deletionTimestamp ||
              !labelsMatch ||
              !validOwner
            ) {
              refuse();
            }
          }
          refreshTokens = readRefreshTokens(refreshSecret);
        }
        if (refreshTokens[sourceId]?.version === current) {
          continue;
        }
      }
      return { state: "failed", code: "CREDENTIAL_SOURCE_VERSION_CHANGED" };
    }
    return { state: "ready" };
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
    const scope = await this.sandbox.stagedScope(context.namespace.id);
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
    const scope = await this.sandbox.stagedScope(source.namespaceId);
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
        if (!entry.rotating) {
          requireRetirement();
        }
        rotatingTargets.push(copy);
        break;
      }
    }
    if (rotatingTargets.length === 0) {
      return;
    }
    // Fail closed if any attached rotating target has pending withdrawal, Stop intent,
    // or revoked IAM/grant access (including while the Worker is offline), before resolving
    // or projecting fresh tokens.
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
    for (const copy of rotatingTargets) {
      // Re-authorize right before writing the refresh Secret so late completions cannot
      // deliver fresh tokens after a Stop, withdrawal, or IAM revocation persisted in-flight.
      await this.assertRenewalAuthorized(source, [copy], signal);
      const base = copy.metadata!.name!;
      const labels = copy.metadata?.labels ?? scope.labels;
      const existing = await readSecret({ ...scope, name: base }, "-refresh");
      signal.throwIfAborted();
      const tokens = {
        ...readRefreshTokens(existing),
        [source.id]: {
          version: resolved.version,
          value: resolved.credential,
          expiresAt: resolved.expiresAt,
        },
      };
      const encoded = Buffer.from(JSON.stringify({ tokens })).toString("base64");
      if (existing) {
        if (existing.metadata?.deletionTimestamp) {
          throw new DependencyUnavailableError("The Box refresh Secret is terminating.");
        }
        await this.assertRenewalAuthorized(source, [copy], signal);
        try {
          await scope.client.patch(
            {
              apiVersion: "v1",
              kind: "Secret",
              metadata: { name: `${base}-refresh`, namespace: scope.namespace },
              data: { "tokens.json": encoded },
            },
            undefined,
            undefined,
            undefined,
            undefined,
            PatchStrategy.MergePatch,
          );
        } catch {
          throw new DependencyUnavailableError("Cannot update the Box credential refresh Secret.");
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
            data: { "tokens.json": encoded },
          });
        } catch {
          // Concurrent renewal may have created it; re-authorize before fallback patch.
          await this.assertRenewalAuthorized(source, [copy], signal);
          try {
            await scope.client.patch(
              {
                apiVersion: "v1",
                kind: "Secret",
                metadata: { name: `${base}-refresh`, namespace: scope.namespace },
                data: { "tokens.json": encoded },
              },
              undefined,
              undefined,
              undefined,
              undefined,
              PatchStrategy.MergePatch,
            );
          } catch {
            throw new DependencyUnavailableError("Cannot write the Box credential refresh Secret.");
          }
        }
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
