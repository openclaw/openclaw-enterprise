import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { PatchStrategy, type V1ConfigMap, type V1Secret } from "@kubernetes/client-node";
import { revisionCredentialSourceSnapshot } from "@openclaw-enterprise/contracts";
import type {
  CredentialDeploymentConfiguration,
  CredentialDeploymentContext,
  CredentialDeploymentReadiness,
  CredentialDeploymentRef,
  CredentialProxyDriver,
  CredentialSourceReference,
  CredentialUpdateNotification,
  Namespace,
  ResolvedCredential,
  SandboxDriver,
} from "@openclaw-enterprise/contracts";
import {
  CredentialDeploymentFailedError,
  DependencyUnavailableError,
} from "@openclaw-enterprise/occ";
import { asRecord, isNonEmptyString, numericErrorStatus } from "@openclaw-enterprise/utils";
import { withComputeAbortSignal } from "../../compute/operation-context.ts";
import type { StrandsBoxSandboxDriver } from "../../sandbox/strands-box/driver.ts";
import {
  assertDeliveryActive,
  bindingSourceType,
  createMaterial,
  effectiveExpiryMs,
  inspectMaterial,
  isRotatingSourceType,
  isValidExpiry,
  isValidSecretValue,
  isValidVersion,
  matchesPodOwner,
  material,
  observedRefreshTokens,
  projectionData,
  raceAbortSignal,
  readRefreshTokens,
  readSecret,
  refuse,
  requireProjectionStatus,
  requireRetirement,
  rotationState,
  seedReleaseError,
  stagedSourcesFromManifest,
  stockCredentialProjection,
  type DeliveryEntry,
  type DeliveryState,
  type Projection,
  type ProjectionResult,
  type RenewalAuthorizer,
  type Rotation,
  type SeedDeadline,
  type Target,
  type VerifyProjection,
} from "./projections.ts";

export { stockCredentialProjection };

/** Delivery only. Stock Box handles authorized provider requests inside the Pod. */
export class StrandsBoxCredentialProxyDriver implements CredentialProxyDriver {
  readonly capability = "credential_proxy" as const;
  readonly requiresRuntimeRetirementForWithdrawal = true as const;
  readonly requiresRuntimeRetirementForStaticUpdate = true as const;
  readonly id: string;
  readonly implementation: string;
  private readonly sandbox: StrandsBoxSandboxDriver;
  private readonly isPaired: () => boolean;
  private verifyProjection?: VerifyProjection;
  private renewalAuthorizer?: RenewalAuthorizer;

  constructor(sandbox: StrandsBoxSandboxDriver) {
    if (!sandbox.managedNamespace) {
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
    const snapshot = revisionCredentialSourceSnapshot(context.revision, source.id);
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
      !snapshot?.tokenServiceInstanceId ||
      !modelSource ||
      auth.sourceId !== modelSource.id ||
      !bindingExists ||
      source.namespaceId !== context.namespace.id
    ) {
      return { unavailable: "Strands Box needs the recorded TokenService and Source." };
    }
    const check = await verify(
      { sourceRef: source, tokenServiceInstanceId: snapshot.tokenServiceInstanceId },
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
      const seedExpiry = effectiveExpiryMs(delivery.expiresAt, status.expiresAt);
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

  async deployProxy(context: CredentialDeploymentContext) {
    context.signal.throwIfAborted();
    this.sandbox.requireStaged(context);
    return {};
  }

  async configureDeployment(
    context: CredentialDeploymentContext,
    input: Parameters<CredentialProxyDriver["configureDeployment"]>[1],
  ) {
    const policy = context.revision.credentialDeployment;
    if (!policy || !policy.bindings.length || input.bindings.length !== policy.bindings.length) {
      refuse();
    }
    // A Box seed is immutable and represents the entire revision. Verify the set
    // before resolving even one credential, including when adopting an existing seed.
    const resolvers = new Map(
      input.bindings.map(({ bindingRef, resolveCredential }) => [bindingRef, resolveCredential]),
    );
    if (
      resolvers.size !== policy.bindings.length ||
      policy.bindings.some(({ bindingRef }) => typeof resolvers.get(bindingRef) !== "function")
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
      for (const { bindingRef, sourceRef } of policy.bindings) {
        const sourceId = sourceRef.id;
        if (seenSources.has(sourceId)) {
          continue;
        }
        seenSources.add(sourceId);
        const resolved = await resolvers.get(bindingRef)!();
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
        sourceRefs.push(sourceRef);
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
      await this.sandbox.nudgeLauncher(retained, "material", context.signal);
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
    signal.throwIfAborted();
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
    return {
      scope,
      copies: copies.items,
      names: new Set(copies.items.map((copy) => copy.metadata?.name)),
    };
  }

  private sourcesInCopy(copy: V1ConfigMap, names: ReadonlySet<string | undefined>) {
    const name = copy.metadata?.name;
    const base = name?.replace(/-(listener|release)$/u, "");
    if (!base) {
      refuse();
    }
    if (base !== name) {
      if (!names.has(base)) {
        refuse();
      }
      return [];
    }
    const raw = copy.data?.["workload.json"];
    if (!raw) {
      refuse();
    }
    return stagedSourcesFromManifest(raw);
  }

  private async assertRenewalAuthorized(
    source: CredentialSourceReference,
    copy: V1ConfigMap,
    signal: AbortSignal,
    isSettled: () => boolean,
  ): Promise<void> {
    assertDeliveryActive(signal, isSettled);
    if (!this.isPaired()) {
      refuse();
    }
    if (!this.renewalAuthorizer) {
      throw new DependencyUnavailableError("Strands Box needs a renewal authorizer.");
    }
    const agentId = copy.metadata?.labels?.["openclaw.dev/agent"];
    const revisionId = copy.metadata?.labels?.["openclaw.dev/revision"];
    if (!agentId || !revisionId) {
      requireRetirement();
    }
    const authorized = await this.renewalAuthorizer(source, agentId, revisionId, signal);
    assertDeliveryActive(signal, isSettled);
    if (!authorized) {
      requireRetirement();
    }
  }

  async notifyCredentialUpdated(
    notification: CredentialUpdateNotification,
    resolve: () => Promise<ResolvedCredential>,
    signal: AbortSignal,
  ) {
    const recipient = notification.recipient;
    if (
      recipient !== undefined &&
      (!isNonEmptyString(recipient.agentId) || !isNonEmptyString(recipient.revisionId))
    ) {
      refuse();
    }
    const source = notification.sourceRef;
    const { scope, copies, names } = await raceAbortSignal(signal, () =>
      this.listScopedCopies(source, signal),
    );
    // Each Box has a separate refresh Secret. Finish every delivery before reporting
    // an error so TokenService retains its pending version for recovery.
    const results = await Promise.allSettled(
      copies.map(async (copy) => {
        const sources = this.sourcesInCopy(copy, names);
        if (
          recipient !== undefined &&
          (copy.metadata?.labels?.["openclaw.dev/agent"] !== recipient.agentId ||
            copy.metadata?.labels?.["openclaw.dev/revision"] !== recipient.revisionId)
        ) {
          return;
        }
        const entry = sources.find((candidate) => candidate.sourceId === source.id);
        if (!entry) {
          return;
        }
        if (!entry.rotating) {
          requireRetirement();
        }
        // Bound non-cooperative authorization or K8s calls at the delivery deadline
        // and fence any late resolution from writing Secret material after abort.
        let settled = false;
        try {
          await raceAbortSignal(signal, () =>
            withComputeAbortSignal(signal, () =>
              this.refreshCopy(scope, copy, source, resolve, signal, () => settled),
            ),
          );
        } finally {
          settled = true;
        }
      }),
    );
    for (const result of results) {
      if (result.status === "rejected") {
        throw result.reason;
      }
    }
  }

  private async refreshCopy(
    scope: Awaited<ReturnType<StrandsBoxSandboxDriver["stagedScope"]>>,
    copy: V1ConfigMap,
    source: CredentialSourceReference,
    resolve: () => Promise<ResolvedCredential>,
    signal: AbortSignal,
    isSettled: () => boolean,
  ) {
    const maxRefreshWriteAttempts = 8;
    const base = copy.metadata!.name!;
    const labels = copy.metadata?.labels ?? scope.labels;
    for (let attempt = 0; attempt < maxRefreshWriteAttempts; attempt += 1) {
      assertDeliveryActive(signal, isSettled);
      await this.assertRenewalAuthorized(source, copy, signal, isSettled);
      const existing = await readSecret({ ...scope, name: base }, "-refresh");
      assertDeliveryActive(signal, isSettled);
      const target = await this.sandbox.renewalPod(source.namespaceId, copy, signal);
      assertDeliveryActive(signal, isSettled);
      if (existing && !matchesPodOwner(existing.metadata, target)) {
        refuse();
      }
      if (existing?.metadata?.deletionTimestamp) {
        throw new DependencyUnavailableError("The Box refresh Secret is terminating.");
      }
      // Read the Secret and verify the pinned Pod before resolving. A competing delivery then
      // conflicts on create or resourceVersion, and a missing, terminating, replaced, or unowned
      // Pod or terminating Secret never mints or decrypts credential material.
      await scope.verifyNamespace(signal);
      assertDeliveryActive(signal, isSettled);
      const resolved = await resolve();
      assertDeliveryActive(signal, isSettled);
      if (
        !isValidVersion(resolved.version) ||
        !isValidSecretValue(resolved.credential) ||
        !isValidExpiry(resolved.expiresAt)
      ) {
        refuse();
      }
      const tokens = readRefreshTokens(existing);
      const next = {
        version: resolved.version,
        value: resolved.credential,
        expiresAt: resolved.expiresAt,
      };
      const unchanged = isDeepStrictEqual(tokens[source.id], next);
      if (!unchanged) {
        // Resolving a rotating credential can outlive the Pod. Check the listener
        // and Pod again before committing material to the guarded Namespace.
        if (scope.isStockNamespace) {
          const current = await this.sandbox.renewalPod(source.namespaceId, copy, signal);
          assertDeliveryActive(signal, isSettled);
          if (current.podUid !== target.podUid || current.podName !== target.podName) {
            throw new DependencyUnavailableError(
              "The original Box Pod cannot receive this renewal.",
            );
          }
        }
        await scope.verifyNamespace(signal);
      }
      // These reads can outlive Stop, withdrawal or IAM revocation. Reauthorize
      // before dispatch; this cannot recall a Kubernetes request already sent.
      await this.assertRenewalAuthorized(source, copy, signal, isSettled);
      if (unchanged) {
        return;
      }
      const data = projectionData("tokens.json", { tokens: { ...tokens, [source.id]: next } });
      if (existing) {
        const resourceVersion = existing.metadata?.resourceVersion;
        if (!resourceVersion) {
          throw new DependencyUnavailableError(
            "The Box refresh Secret is missing its resourceVersion.",
          );
        }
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
          return;
        } catch (error) {
          const status = numericErrorStatus(error);
          if ((status === 409 || status === 404) && attempt + 1 < maxRefreshWriteAttempts) {
            continue;
          }
          throw new DependencyUnavailableError("Cannot update the Box credential refresh Secret.");
        }
      } else {
        try {
          await scope.client.create({
            apiVersion: "v1",
            kind: "Secret",
            metadata: {
              name: `${base}-refresh`,
              namespace: scope.namespace,
              labels,
              ownerReferences: [
                { apiVersion: "v1", kind: "Pod", name: target.podName, uid: target.podUid },
              ],
            },
            type: "Opaque",
            data,
          });
          return;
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
    throw new DependencyUnavailableError("Cannot update the Box credential refresh Secret.");
  }

  async requireSourceUnused(source: CredentialSourceReference, signal: AbortSignal) {
    const { copies, names } = await raceAbortSignal(signal, () =>
      this.listScopedCopies(source, signal),
    );
    for (const copy of copies) {
      const sources = this.sourcesInCopy(copy, names);
      if (sources.some((entry) => entry.sourceId === source.id)) {
        requireRetirement();
      }
    }
  }
}
