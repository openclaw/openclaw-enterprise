import { slackChannelDrivers } from "../helpers/channel-egress.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertReadyGateway,
  assertHarnessWorkspaceClaim,
  assertHarnessWorkspaceMounts,
  assertRetainedHarnessWorkspaceClaim,
} from "../helpers/kubernetes-compute-observations.ts";
import { createGatewayNodeEnrollment } from "../../apps/controller/src/gateway/node-enrollment-client.ts";
import {
  requiresKubernetes,
  requiresKubernetesAndPostgres,
  hash,
  kubectl,
  resource,
  resources,
  missing,
  waitFor,
  assertKubernetesFixtureAvailable,
  namespace,
  provisionFixtureAuth,
  revisionContext,
  revision,
  gatewayName,
  harnessWorkspaceClaimName,
  revisionName,
  createDriver,
  createScopedController,
  deleteNamespaces,
} from "../helpers/kubernetes-compute-real.mjs";
import { createProvisioningContext } from "../helpers/kubernetes-provisioning-api.ts";
import { runProvisioningApiCase } from "./kubernetes-compute-provisioning-api-case.ts";

test(
  "real Kubernetes Drivers safely use and preserve an externally managed tenant namespace",
  { ...requiresKubernetes, timeout: 300_000 },
  async (context) => {
    await assertKubernetesFixtureAvailable();
    const installationId = `ins_${randomUUID()}`;
    const platformNamespace = `oce-platform-${hash(installationId)}`;
    const directory = await mkdtemp(join(tmpdir(), "openclaw-existing-namespace-"));
    const existingName = `oce-existing-${hash(randomUUID())}`;
    const cleanupName = `oce-existing-${hash(randomUUID())}`;
    const duplicateName = `oce-duplicate-${hash(randomUUID())}`;
    const unclaimedName = `oce-unclaimed-${hash(randomUUID())}`;
    const owner = {
      ...namespace("existing"),
      id: `ns_${randomUUID()}`,
      status: "provisioning",
      existingNamespace: existingName,
    };
    const cleanupOwner = {
      ...namespace("empty-existing"),
      id: `ns_${randomUUID()}`,
      status: "provisioning",
      existingNamespace: cleanupName,
    };

    await kubectl("create", "namespace", platformNamespace);
    context.after(async () => {
      await deleteNamespaces(
        platformNamespace,
        existingName,
        cleanupName,
        duplicateName,
        unclaimedName,
      );
      await rm(directory, { force: true, recursive: true });
    });
    const controller = await createScopedController(context, installationId, platformNamespace);
    const { driver, kubernetesNamespaceName } = await createDriver({
      authentication: controller.authentication,
    });
    const { KubernetesConfigurationDriver, kubernetesConfigurationName } =
      await import("../../apps/controller/src/drivers/configuration/kubernetes/index.ts");
    const configurationDriver = new KubernetesConfigurationDriver({
      authentication: controller.authentication,
    });

    // Operators prepare arbitrary names before the API generates a platform Namespace identity.
    async function createExistingNamespace(name) {
      await kubectl("create", "namespace", name);
      await kubectl(
        "label",
        "namespace",
        name,
        "app.kubernetes.io/managed-by=Helm",
        "pod-security.kubernetes.io/enforce=restricted",
        "pod-security.kubernetes.io/audit=restricted",
        "pod-security.kubernetes.io/warn=restricted",
      );
      await kubectl("annotate", "namespace", name, "openclaw.dev/namespace-lifecycle=external");
    }

    async function grantTenantAccess(name) {
      await kubectl(
        "create",
        "rolebinding",
        "openclaw-controller",
        "--namespace",
        name,
        `--clusterrole=${controller.tenantRole}`,
        `--serviceaccount=${platformNamespace}:${controller.account}`,
      );
    }

    // The reason is what the worker logs for the refusal (D521).
    async function assertPermanentlyRejected(reason, tenant = owner) {
      assert.deepEqual(await driver.ensureNamespace(tenant), {
        namespaceId: tenant.id,
        namespaceReady: false,
        failure: "permanent",
        reason,
      });
    }

    // Explicit selection never creates the requested namespace or silently falls back to a new one.
    const missingOwner = {
      ...namespace("missing-existing"),
      id: `ns_${randomUUID()}`,
      status: "provisioning",
      existingNamespace: `oce-missing-${hash(randomUUID())}`,
    };
    await assertPermanentlyRejected(
      `Existing Kubernetes namespace ${missingOwner.existingNamespace} does not exist.`,
      missingOwner,
    );
    assert.equal(await missing("namespace", missingOwner.existingNamespace), true);
    assert.equal(await missing("namespace", kubernetesNamespaceName(missingOwner.id)), true);

    // Failed provisioning may be deleted without adopting or mutating an unclaimed operator namespace.
    await createExistingNamespace(unclaimedName);
    const unclaimedOwner = {
      ...namespace("failed-existing"),
      id: `ns_${randomUUID()}`,
      status: "deleting",
      existingNamespace: unclaimedName,
    };
    const untouchedNamespace = await resource("namespace", unclaimedName);
    assert.deepEqual(await driver.deleteNamespace(unclaimedOwner), {
      namespaceId: unclaimedOwner.id,
      namespaceDeleted: true,
    });
    assert.deepEqual(await resource("namespace", unclaimedName), untouchedNamespace);

    await createExistingNamespace(existingName);
    assert.notEqual(existingName, kubernetesNamespaceName(owner.id));
    const originalNamespace = await resource("namespace", existingName);
    assert.equal(Object.hasOwn(originalNamespace.metadata.labels, "openclaw.dev/namespace"), false);
    assert.equal(
      Object.hasOwn(originalNamespace.metadata.annotations, "openclaw.dev/namespace-id"),
      false,
    );

    // Existing foreign identity, missing external consent, and unsafe Pod Security fail closed.
    // A foreign marker is named by its key only, never by its value (another tenant's ID).
    const foreignMarker = (key, kind) =>
      `Existing Kubernetes namespace ${existingName} belongs to another tenant: its ${key} ${kind} names a different Namespace.`;
    for (const [operation, key, rejectedValue, restoredValue, reason] of [
      [
        "label",
        "openclaw.dev/namespace",
        randomUUID(),
        undefined,
        foreignMarker("openclaw.dev/namespace", "label"),
      ],
      [
        "label",
        "openclaw.dev/gateway-namespace",
        randomUUID(),
        undefined,
        foreignMarker("openclaw.dev/gateway-namespace", "label"),
      ],
      [
        "annotate",
        "openclaw.dev/namespace-id",
        `ns_${randomUUID()}`,
        undefined,
        foreignMarker("openclaw.dev/namespace-id", "annotation"),
      ],
      [
        "annotate",
        "openclaw.dev/namespace-lifecycle",
        undefined,
        "external",
        `Existing Kubernetes namespace ${existingName} requires external ownership.`,
      ],
      [
        "label",
        "pod-security.kubernetes.io/enforce",
        "baseline",
        "restricted",
        `Existing Kubernetes namespace ${existingName} requires restricted Pod Security.`,
      ],
    ]) {
      await kubectl(
        operation,
        "namespace",
        existingName,
        rejectedValue === undefined ? `${key}-` : `${key}=${rejectedValue}`,
        "--overwrite",
      );
      const rejectedNamespace = await resource("namespace", existingName);
      await assertPermanentlyRejected(reason);
      assert.deepEqual(await resource("namespace", existingName), rejectedNamespace);
      await kubectl(
        operation,
        "namespace",
        existingName,
        restoredValue === undefined ? `${key}-` : `${key}=${restoredValue}`,
        "--overwrite",
      );
    }

    // Listing tenant NetworkPolicies is scoped RBAC: absent permission remains retryable and inert.
    const namespaceBeforeAuthorization = await resource("namespace", existingName);
    assert.deepEqual(await driver.ensureNamespace(owner), {
      namespaceId: owner.id,
      namespaceReady: false,
    });
    assert.deepEqual(await resource("namespace", existingName), namespaceBeforeAuthorization);
    assert.equal(await missing("resourcequota", "openclaw-quota", existingName), true);
    await grantTenantAccess(existingName);

    // An already-bound tenant cannot claim a second physical namespace through explicit selection.
    await createExistingNamespace(duplicateName);
    await kubectl("label", "namespace", duplicateName, `openclaw.dev/namespace=${owner.id}`);
    await kubectl("annotate", "namespace", duplicateName, `openclaw.dev/namespace-id=${owner.id}`);
    const namespaceBeforeDuplicateRejection = await resource("namespace", existingName);
    await assertPermanentlyRejected(
      `Another Kubernetes namespace already claims tenant ${owner.id}.`,
    );
    assert.deepEqual(await resource("namespace", existingName), namespaceBeforeDuplicateRejection);
    assert.equal(await missing("resourcequota", "openclaw-quota", existingName), true);
    await kubectl("delete", "namespace", duplicateName, "--wait=true");

    // Additive foreign allow-all policy would defeat default-deny, so reject before any OCC mutation.
    const foreignPolicyPath = join(directory, "foreign-allow-all.json");
    await writeFile(
      foreignPolicyPath,
      JSON.stringify({
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: { name: "operator-allow-all", namespace: existingName },
        spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"], ingress: [{}], egress: [{}] },
      }),
    );
    await kubectl("create", "-f", foreignPolicyPath);
    const originalForeignPolicy = await resource(
      "networkpolicy",
      "operator-allow-all",
      existingName,
    );
    const namespaceBeforePolicyRejection = await resource("namespace", existingName);
    await assertPermanentlyRejected(
      `The existing Kubernetes namespace ${existingName} has a NetworkPolicy that this Namespace does not own.`,
    );
    assert.deepEqual(
      await resource("namespace", existingName),
      namespaceBeforePolicyRejection,
      "foreign NetworkPolicies must be rejected before binding tenant ownership metadata",
    );
    assert.deepEqual(
      await resource("networkpolicy", "operator-allow-all", existingName),
      originalForeignPolicy,
      "a foreign allow-all policy must remain entirely unchanged after rejection",
    );
    assert.equal(await missing("resourcequota", "openclaw-quota", existingName), true);
    await kubectl(
      "delete",
      "networkpolicy",
      "operator-allow-all",
      "--namespace",
      existingName,
      "--wait=true",
    );

    await driver.ensureNamespace(owner);
    await waitFor("explicitly selected existing tenant namespace to become ready", async () => {
      const observation = await driver.ensureNamespace(owner);
      assert.notEqual(observation.failure, "permanent");
      return observation.namespaceReady ? observation : undefined;
    });
    const preparedNamespace = await resource("namespace", existingName);
    assert.equal(preparedNamespace.metadata.uid, originalNamespace.metadata.uid);
    assert.deepEqual(preparedNamespace.metadata.labels, {
      ...originalNamespace.metadata.labels,
      "openclaw.dev/namespace": owner.id,
      "openclaw.dev/gateway-namespace": owner.id,
    });
    assert.deepEqual(preparedNamespace.metadata.annotations, {
      ...originalNamespace.metadata.annotations,
      "openclaw.dev/namespace-id": owner.id,
    });
    assert.equal(preparedNamespace.metadata.labels["app.kubernetes.io/managed-by"], "Helm");
    assert.equal(
      preparedNamespace.metadata.annotations["openclaw.dev/namespace-lifecycle"],
      "external",
    );
    assert.equal(await missing("namespace", kubernetesNamespaceName(owner.id)), true);
    assert.deepEqual(
      (await resources("networkpolicies", existingName))
        .map(({ metadata }) => metadata.name)
        .sort(),
      ["allow-dns", "allow-gateway-ingress", "default-deny"],
    );
    await resource("resourcequota", "openclaw-quota", existingName);
    await resource("limitrange", "openclaw-limits", existingName);
    const readyOwner = { ...owner, status: "ready" };
    await provisionFixtureAuth(readyOwner);

    // Canonical Configuration uses the exact adopted namespace alongside runtime resources.
    const configuration = {
      id: `cfg_${randomUUID()}`,
      namespaceId: owner.id,
      kind: "agent",
      generation: 1,
      values: { gateway: { controlUi: { enabled: false } }, logging: { level: "info" } },
      createdAt: new Date().toISOString(),
    };
    const reference = { id: configuration.id, namespaceId: owner.id };
    const configurationName = kubernetesConfigurationName(configuration.id);
    assert.deepEqual(await configurationDriver.create(configuration), configuration);
    assert.equal(
      (await resource("configmap", configurationName, existingName)).metadata.namespace,
      existingName,
    );
    assert.deepEqual(await configurationDriver.read(reference), configuration);
    const updatedConfiguration = {
      ...configuration,
      generation: 2,
      values: { ...configuration.values, logging: { level: "debug" } },
    };
    assert.deepEqual(await configurationDriver.update(updatedConfiguration), updatedConfiguration);
    assert.deepEqual(await configurationDriver.read(reference), updatedConfiguration);
    await configurationDriver.delete(reference);
    assert.equal(await missing("configmap", configurationName, existingName), true);

    // Dedicated workloads and the Harness workspace must remain inside the exact tenant.
    const agentId = `agt_${randomUUID()}`;
    const candidate = revision(driver, readyOwner, agentId, 1);
    // Human ingress is external; this real Compute lifecycle proves the Gateway
    // receives distinct identity grants, not just that OCC stores their input.
    const gatewayAuth = {
      mode: "trusted-proxy",
      trustedProxy: {
        userHeader: "x-occ-identity",
        allowUsers: ["occ-workspace-files", "oidc:member-01"],
      },
      identityScopes: {
        "occ-workspace-files": ["operator.admin"],
        "oidc:member-01": ["operator.read", "operator.write"],
      },
    };
    candidate.configuration.gateway.auth = gatewayAuth;
    await waitFor("discovered Agent gateway and immutable revision to become ready", async () => {
      const observation = await driver.prepareRevision(candidate, revisionContext(candidate));
      assert.equal(observation.namespaceId, owner.id);
      return observation.ready ? observation : undefined;
    });
    const gateway = await assertReadyGateway(existingName, agentId, owner.id, candidate);
    const gatewayConfiguration = await resource(
      "configmap",
      `gateway-${hash(agentId)}-rev-${hash(candidate.id)}`,
      existingName,
    );
    // Admitting a human makes the Gateway require the proxy's scope header (finding 2183).
    assert.deepEqual(JSON.parse(gatewayConfiguration.data["openclaw.json"]).gateway.auth, {
      ...gatewayAuth,
      trustedProxy: { ...gatewayAuth.trustedProxy, requiredHeaders: ["x-openclaw-scopes"] },
    });
    const workloadName = revisionName(candidate);
    const workload = await resource("deployment", workloadName, existingName);
    const harnessClaim = await assertHarnessWorkspaceClaim(existingName, owner.id, agentId);
    const expectedClaimName = harnessWorkspaceClaimName(agentId);
    assertHarnessWorkspaceMounts(gateway, workload, workloadName, expectedClaimName);
    await driver.stopRevision(candidate);
    assert.equal(await missing("deployment", revisionName(candidate), existingName), true);
    assert.equal(await missing("deployment", gatewayName(agentId), existingName), true);
    assert.deepEqual(
      (await resources("pods", existingName)).filter(
        ({ metadata }) =>
          metadata.labels?.["openclaw.dev/agent"] === agentId &&
          metadata.labels?.["openclaw.dev/revision"] === candidate.id,
      ),
      [],
      "stop must not return while an exact revision Pod can still execute",
    );
    await assertRetainedHarnessWorkspaceClaim(
      existingName,
      expectedClaimName,
      harnessClaim.metadata.uid,
      "stop must preserve the Agent-owned Harness workspace claim",
    );

    // Namespace deletion is legal only for an owner with no Agents or Configurations.
    await createExistingNamespace(cleanupName);
    await grantTenantAccess(cleanupName);
    await driver.ensureNamespace(cleanupOwner);
    await waitFor("empty external tenant namespace to become ready", async () => {
      const observation = await driver.ensureNamespace(cleanupOwner);
      assert.notEqual(observation.failure, "permanent");
      return observation.namespaceReady ? observation : undefined;
    });
    const originalCleanupNamespace = await resource("namespace", cleanupName);
    const originalRoleBinding = await resource("rolebinding", "openclaw-controller", cleanupName);
    for (const kind of ["configmap", "secret"]) {
      await kubectl(
        "create",
        kind,
        ...(kind === "secret" ? ["generic"] : []),
        "operator-sentinel",
        "--namespace",
        cleanupName,
        "--from-literal=owner=operator",
      );
    }
    const originalOperatorConfigMap = await resource("configmap", "operator-sentinel", cleanupName);
    const originalOperatorSecret = await resource("secret", "operator-sentinel", cleanupName);
    // A Configuration whose OCC transaction failed after its ConfigMap create applied (finding
    // 1400): the Driver's own ownership metadata, no record, and teardown removes it.
    const orphanedConfiguration = {
      ...configuration,
      id: `cfg_${randomUUID()}`,
      namespaceId: cleanupOwner.id,
    };
    await configurationDriver.create(orphanedConfiguration);
    const orphanedConfigMap = kubernetesConfigurationName(orphanedConfiguration.id);
    await resource("configmap", orphanedConfigMap, cleanupName);

    // Valid deletion removes fixed OCC infrastructure without touching the operator's namespace.
    const deletingOwner = { ...cleanupOwner, status: "deleting" };
    await waitFor(
      "empty tenant infrastructure to be deleted without deleting its namespace",
      async () => {
        const observation = await driver.deleteNamespace(deletingOwner);
        assert.notEqual(observation.failure, "permanent");
        return observation.namespaceDeleted ? observation : undefined;
      },
    );
    for (const kind of ["networkpolicies", "resourcequotas", "limitranges"]) {
      assert.deepEqual(await resources(kind, cleanupName), []);
    }
    assert.equal(await missing("configmap", orphanedConfigMap, cleanupName), true);
    const preservedNamespace = await resource("namespace", cleanupName);
    assert.equal(preservedNamespace.metadata.uid, originalCleanupNamespace.metadata.uid);
    assert.deepEqual(preservedNamespace.metadata.labels, originalCleanupNamespace.metadata.labels);
    assert.deepEqual(
      preservedNamespace.metadata.annotations,
      originalCleanupNamespace.metadata.annotations,
    );
    assert.equal(
      (await resource("rolebinding", "openclaw-controller", cleanupName)).metadata.uid,
      originalRoleBinding.metadata.uid,
    );
    assert.equal(
      (await resource("configmap", "operator-sentinel", cleanupName)).metadata.uid,
      originalOperatorConfigMap.metadata.uid,
    );
    assert.equal(
      (await resource("secret", "operator-sentinel", cleanupName)).metadata.uid,
      originalOperatorSecret.metadata.uid,
    );
    assert.deepEqual(await driver.deleteNamespace(deletingOwner), {
      namespaceId: cleanupOwner.id,
      namespaceDeleted: true,
    });
  },
);

test(
  "provisioning API retains the first deployment outcome with real Kubernetes fixture storage",
  { ...requiresKubernetesAndPostgres, timeout: 360_000 },
  async (t) => {
    const context = createProvisioningContext(t);
    await assertKubernetesFixtureAvailable();
    const installationId = `ins_${randomUUID()}`;
    const platformNamespace = `oce-provisioning-${hash(installationId)}`;
    await kubectl("create", "namespace", platformNamespace);
    context.after(() => deleteNamespaces(platformNamespace));
    const controller = await createScopedController(
      context,
      installationId,
      platformNamespace,
      "openclaw-enterprise-worker",
    );
    await kubectl(
      "patch",
      "clusterrole",
      controller.tenantRole,
      "--type=json",
      "--patch",
      JSON.stringify([
        {
          op: "add",
          path: "/rules/-",
          value: {
            apiGroups: [""],
            resources: ["secrets"],
            verbs: ["get", "list", "create", "patch", "update", "delete"],
          },
        },
        // Final deletion checks routes even when deployment failed before creating them.
        ...[
          ["gateway.networking.k8s.io", "httproutes"],
          ["gateway.envoyproxy.io", "securitypolicies"],
        ].map(([group, resource]) => ({
          op: "add",
          path: "/rules/-",
          value: { apiGroups: [group], resources: [resource], verbs: ["get", "delete"] },
        })),
      ]),
    );
    const gatewayRouting = {
      gatewayName: `oce-agent-gateways-${hash(installationId, 8)}`,
      gatewayNamespace: platformNamespace,
      envoyNamespace: platformNamespace,
    };
    const nodeEnrollment = createGatewayNodeEnrollment(
      async () => "fixture-node-enrollment-api-key",
    );
    const { driver, kubernetesNamespaceName } = await createDriver(
      {
        authentication: controller.authentication,
        gatewayRouting,
        network: {
          dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
          gatewayPort: 8080,
          gatewayTrustedProxyCidrs: ["127.0.0.1/32"],
        },
        runtime: {
          transportSecretPrefix: "transport",
          gatewayStorageClassName: "local-path",
          gatewayStorageSizeGiB: 1024,
          gatewayNodeSelector: {
            "kubernetes.io/hostname": JSON.parse(await kubectl("get", "nodes", "-o", "json"))
              .items[0].metadata.name,
          },
        },
      },
      { nodeEnrollment, channelDrivers: slackChannelDrivers },
    );
    await runProvisioningApiCase(context, {
      driver,
      kubernetesNamespaceName,
      controller,
      platformNamespace,
      gatewayName: gatewayRouting.gatewayName,
    });
  },
);

function isGatewayVersionConflict(error, name) {
  if (error?.code !== 409) {
    return false;
  }
  let status = error.body;
  if (typeof status === "string") {
    try {
      status = JSON.parse(status);
    } catch {
      return false;
    }
  }
  return (
    status?.reason === "Conflict" &&
    status.details?.kind === "deployments" &&
    status.details.name === name &&
    typeof status.message === "string" &&
    status.message.includes(": the object has been modified")
  );
}

test(
  "real Kubernetes Compute suppresses unchanged writes, repairs drift and deletion, and rejects delayed Gateway writes and foreign ownership",
  { ...requiresKubernetes, timeout: 360_000 },
  async (context) => {
    await assertKubernetesFixtureAvailable();
    const installationId = `ins_${randomUUID()}`;
    const platformNamespace = `oce-ssa-receipts-${hash(installationId)}`;
    const owner = {
      ...namespace("ssa-receipts"),
      id: `ns_${randomUUID()}`,
      status: "provisioning",
    };

    await kubectl("create", "namespace", platformNamespace);
    const controller = await createScopedController(context, installationId, platformNamespace);
    const { driver, kubernetesNamespaceName } = await createDriver({
      authentication: controller.authentication,
    });
    const tenantNamespace = kubernetesNamespaceName(owner.id);
    context.after(() => deleteNamespaces(platformNamespace, tenantNamespace));

    // Save the real Gateway requests to deliver a second copy after replacement.
    const clients = await Reflect.get(driver, "clients").call(driver, "control");
    const delayed = new Map();
    /** @type {Array<{ method: string; name: string }>} */
    const ssaPatches = [];
    const instrument = (target) => {
      for (const key of Object.getOwnPropertyNames(Object.getPrototypeOf(target))) {
        const create = key === "createNamespacedDeployment" || key === "createNamespacedService";
        if ((!key.startsWith("patch") && !create) || typeof target[key] !== "function") {
          continue;
        }
        const original = target[key].bind(target);
        target[key] = async (request, ...rest) => {
          const name =
            request?.name ?? request?.metadata?.name ?? request?.body?.metadata?.name ?? "unknown";
          if (
            name.startsWith("gateway-") &&
            (create ||
              (request.force === false &&
                (key === "patchNamespacedDeployment" || key === "patchNamespacedService")))
          ) {
            delayed.set(key, () => original(request, ...rest));
          }
          if (!create) {
            ssaPatches.push({ method: key, name });
          }
          return original(request, ...rest);
        };
      }
    };
    instrument(clients.core);
    instrument(clients.apps);
    instrument(clients.networking);
    instrument(clients.objects);

    // 1) Initial ensureNamespace creates the tenant Namespace, then after tenant RBAC is bound,
    // applies Quota, LimitRange, and NetworkPolicies.
    const pendingNamespace = await driver.ensureNamespace(owner);
    assert.equal(pendingNamespace.namespaceReady, false);
    assert.equal(Object.hasOwn(pendingNamespace, "failure"), false);
    await kubectl(
      "create",
      "rolebinding",
      "openclaw-controller",
      "--namespace",
      tenantNamespace,
      `--clusterrole=${controller.tenantRole}`,
      `--serviceaccount=${platformNamespace}:${controller.account}`,
    );
    await waitFor("managed tenant namespace to become ready", async () => {
      const observation = await driver.ensureNamespace(owner);
      assert.notEqual(observation.failure, "permanent");
      return observation.namespaceReady ? observation : undefined;
    });
    assert.ok(ssaPatches.length >= 5, "initial ensureNamespace must issue real SSA PATCHes");
    // Wait for kube-controller-manager to populate ResourceQuota.status.hard (which bumps
    // ResourceQuota.metadata.resourceVersion once because ResourceQuota has no metadata.generation),
    // then refresh the cache once before verifying steady-state suppression.
    await waitFor("ResourceQuota status to be populated by kube-controller-manager", async () => {
      const quota = await resource("resourcequota", "openclaw-quota", tenantNamespace);
      return quota.status?.hard ? quota : undefined;
    });
    assert.deepEqual(await driver.ensureNamespace(owner), {
      namespaceId: owner.id,
      namespaceReady: true,
    });

    // 2) Repeat ensureNamespace on unchanged resources sends zero SSA PATCHes.
    const beforeRepeatEnsure = ssaPatches.length;
    assert.deepEqual(await driver.ensureNamespace(owner), {
      namespaceId: owner.id,
      namespaceReady: true,
    });
    assert.deepEqual(
      ssaPatches.slice(beforeRepeatEnsure),
      [],
      "unchanged ensureNamespace must suppress all SSA PATCHes",
    );

    const readyOwner = { ...owner, status: "ready" };
    await provisionFixtureAuth(readyOwner);
    const agentId = `agt_${randomUUID()}`;
    const candidate = revision(driver, readyOwner, agentId, 1);
    const ctx = revisionContext(candidate);
    const gatewayDeploymentName = gatewayName(agentId);

    // A Deployment status update can advance resourceVersion between the Driver's
    // read and write. Run a fresh preparation pass so it checks ownership again.
    const waitForReady = (description, target, auth = revisionContext(target)) =>
      waitFor(description, async () => {
        try {
          return (await driver.prepareRevision(target, auth)).ready;
        } catch (error) {
          if (!isGatewayVersionConflict(error, gatewayName(target.agentId))) {
            throw error;
          }
          return undefined;
        }
      });

    // 3) The first pass creates the Gateway. Its fields must belong to Compute on later applies.
    await driver.prepareRevision(candidate, ctx);
    const readDeploymentWithManagedFields = async (name) =>
      JSON.parse(
        await kubectl(
          "get",
          "deployment",
          name,
          "--namespace",
          tenantNamespace,
          "--show-managed-fields",
          "-o",
          "json",
        ),
      );
    const initialGateway = await readDeploymentWithManagedFields(gatewayDeploymentName);
    const initialGeneration = initialGateway.metadata.generation;

    // 4) Wait for real readiness, then verify steady-state prepareRevision sends zero SSA PATCHes.
    await waitForReady("real Kubernetes Agent workloads to become ready", candidate, ctx);
    const beforeReadyRecheck = ssaPatches.length;
    assert.equal((await driver.prepareRevision(candidate, ctx)).ready, true);
    assert.deepEqual(
      ssaPatches.slice(beforeReadyRecheck),
      [],
      "ready prepareRevision recheck must send zero SSA PATCHes",
    );

    // 5) Deterministically trigger a status-only Deployment resourceVersion bump by deleting the
    // Gateway Pod (kube-controller-manager updates Deployment.status without changing generation
    // or annotations), then verify prepareRevision still suppresses all SSA PATCHes.
    const steadyGateway = await readDeploymentWithManagedFields(gatewayDeploymentName);
    assert.ok(
      (steadyGateway.metadata.managedFields ?? []).some(
        (entry) =>
          entry.manager === "openclaw-enterprise-compute" &&
          entry.operation === "Apply" &&
          !entry.subresource,
      ),
      "real Kubernetes API server must record openclaw-enterprise-compute Apply managedFields",
    );
    const steadyRv = steadyGateway.metadata.resourceVersion;
    const selector = Object.entries(steadyGateway.spec.selector.matchLabels)
      .map(([key, value]) => `${key}=${value}`)
      .join(",");
    await kubectl(
      "delete",
      "pod",
      "--namespace",
      tenantNamespace,
      "--selector",
      selector,
      "--wait=false",
    );
    const statusUpdatedGateway = await waitFor(
      "real Kubernetes Deployment status update advancing resourceVersion with unchanged annotations",
      async () => {
        const current = await readDeploymentWithManagedFields(gatewayDeploymentName);
        return current.metadata.resourceVersion !== steadyRv &&
          current.metadata.generation === initialGeneration
          ? current
          : undefined;
      },
    );
    assert.equal(statusUpdatedGateway.metadata.generation, initialGeneration);
    assert.deepEqual(statusUpdatedGateway.metadata.annotations, steadyGateway.metadata.annotations);
    const beforeStatusRecheck = ssaPatches.length;
    await driver.prepareRevision(candidate, ctx);
    assert.deepEqual(
      ssaPatches.slice(beforeStatusRecheck),
      [],
      "repeat prepareRevision after status-only Deployment resourceVersion bump must send zero SSA PATCHes",
    );
    await waitForReady("replacement Gateway Pod to become ready", candidate, ctx);
    await driver.activateRevision(candidate, ctx);
    const beforeRepeatActivate = ssaPatches.length;
    await driver.activateRevision(candidate, ctx);
    assert.deepEqual(
      ssaPatches.slice(beforeRepeatActivate),
      [],
      "repeat activateRevision must send zero SSA PATCHes",
    );

    // 6) Real owned-resource drift on the Gateway Service triggers targeted re-apply only.
    await kubectl(
      "label",
      "service",
      gatewayDeploymentName,
      "drift-probe=mutated",
      "--namespace",
      tenantNamespace,
      "--overwrite",
    );
    const beforeServiceDrift = ssaPatches.length;
    assert.equal((await driver.prepareRevision(candidate, ctx)).ready, true);
    assert.deepEqual(
      ssaPatches.slice(beforeServiceDrift),
      [{ method: "patchNamespacedService", name: gatewayDeploymentName }],
      "Service label drift must re-apply only the drifted Service",
    );

    // 7) Clearing managedFields on the real Deployment invalidates the generation shortcut and reasserts ownership.
    await kubectl(
      "patch",
      "deployment",
      gatewayDeploymentName,
      "--namespace",
      tenantNamespace,
      "--type=merge",
      "--patch",
      JSON.stringify({ metadata: { managedFields: [{}] } }),
    );
    const clearedGateway = await readDeploymentWithManagedFields(gatewayDeploymentName);
    assert.equal(clearedGateway.metadata.generation, initialGeneration);
    assert.equal(
      (clearedGateway.metadata.managedFields ?? []).some(
        (entry) =>
          entry.manager === "openclaw-enterprise-compute" &&
          entry.operation === "Apply" &&
          !entry.subresource,
      ),
      false,
      "kubectl managedFields clear must remove controller Apply ownership before recheck",
    );
    const beforeManagedFieldsRepair = ssaPatches.length;
    assert.equal((await driver.prepareRevision(candidate, ctx)).ready, true);
    assert.deepEqual(
      ssaPatches.slice(beforeManagedFieldsRepair),
      [{ method: "patchNamespacedDeployment", name: gatewayDeploymentName }],
      "clearing Deployment managedFields must re-apply only the Deployment",
    );
    const repairedGateway = await readDeploymentWithManagedFields(gatewayDeploymentName);
    assert.ok(
      (repairedGateway.metadata.managedFields ?? []).some(
        (entry) =>
          entry.manager === "openclaw-enterprise-compute" &&
          entry.operation === "Apply" &&
          !entry.subresource,
      ),
      "re-applying after managedFields clear must restore controller Apply ownership",
    );

    // 8) Deleting an owned Service recreates it on the next reconciliation pass.
    await kubectl(
      "delete",
      "service",
      gatewayDeploymentName,
      "--namespace",
      tenantNamespace,
      "--wait=true",
    );
    assert.equal(await missing("service", gatewayDeploymentName, tenantNamespace), true);
    await waitForReady("deleted Gateway Service to be recreated and ready", candidate, ctx);
    assert.equal(await missing("service", gatewayDeploymentName, tenantNamespace), false);

    // 9) Foreign ownership on an existing Service is rejected with zero mutating SSA writes.
    await kubectl(
      "label",
      "service",
      gatewayDeploymentName,
      "openclaw.dev/agent=foreign-agent",
      "--namespace",
      tenantNamespace,
      "--overwrite",
    );
    const beforeForeign = ssaPatches.length;
    await assert.rejects(
      driver.prepareRevision(candidate, ctx),
      /Refusing unowned Kubernetes Service/,
    );
    assert.deepEqual(
      ssaPatches.slice(beforeForeign),
      [],
      "foreign ownership rejection must issue zero SSA PATCHes",
    );
    await kubectl(
      "label",
      "service",
      gatewayDeploymentName,
      `openclaw.dev/agent=${agentId}`,
      "--namespace",
      tenantNamespace,
      "--overwrite",
    );
    await driver.stopRevision(candidate);

    // 10) Use a fresh Agent so the managedFields reset above cannot affect replacement.
    // Both revisions write the same objects with the same field manager.
    delayed.clear();
    const replacingAgent = `agt_${randomUUID()}`;
    const first = revision(driver, readyOwner, replacingAgent, 1);
    await driver.prepareRevision(first, revisionContext(first));
    // An older Worker can Apply before the new Worker has transferred POST
    // ownership. Its omitted annotation must disappear, unlike a third party's.
    const name = gatewayName(replacingAgent);
    for (const [kind, apiVersion, client] of [
      ["Deployment", "apps/v1", clients.apps],
      ["Service", "v1", clients.core],
    ]) {
      for (const [fieldManager, annotation] of [
        ["openclaw-enterprise-compute", "old-worker-only"],
        ["fixture-operator", "operator-only"],
      ]) {
        const metadata = {
          name,
          namespace: tenantNamespace,
          annotations: { [annotation]: "true" },
        };
        await client[`patchNamespaced${kind}`](
          { name, namespace: tenantNamespace, fieldManager, body: { apiVersion, kind, metadata } },
          Reflect.get(driver, "patchOptions"),
        );
      }
    }
    await waitForReady("first Gateway to become ready for replacement", first);
    const stale = new Map(delayed);
    const successor = revision(driver, readyOwner, replacingAgent, 2);
    await waitForReady("successor Gateway to become ready", successor);
    for (const kind of ["Deployment", "Service"]) {
      for (const verb of ["create", "patch"]) {
        const resend = stale.get(`${verb}Namespaced${kind}`);
        assert.ok(resend, `the Driver issued a ${verb} for the Gateway ${kind}`);
        await assert.rejects(resend(), { code: 409 });
      }
      const active = await resource(kind.toLowerCase(), name, tenantNamespace);
      assert.equal(active.metadata.annotations["openclaw.dev/agent-revision-id"], successor.id);
      assert.equal(active.metadata.annotations["old-worker-only"], undefined);
      assert.equal(active.metadata.annotations["operator-only"], "true");
    }
    await driver.stopRevision(successor);
    await driver.stopRevision(first);
    await driver.deleteNamespace({ ...readyOwner, status: "deleting" });
  },
);
