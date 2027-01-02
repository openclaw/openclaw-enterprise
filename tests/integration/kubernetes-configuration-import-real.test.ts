import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { GatewayConfigurationOperation } from "../../packages/contracts/src/index.ts";
import {
  KubernetesComputeDriver,
  kubernetesNamespaceName,
  resolveKubernetesControlNamespaceIdentity,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import {
  KubernetesConfigurationDriver,
  kubernetesConfigurationName,
} from "../../apps/controller/src/drivers/configuration/kubernetes/index.ts";
import { createKubernetesClientConfiguration } from "../../apps/controller/src/drivers/kubernetes/client.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import { numericErrorStatus } from "../../packages/utils/src/index.ts";
import {
  explicitK3dSelection,
  validateExplicitK3dLoopbackContext,
} from "../helpers/kubernetes-real.ts";
import { waitForResult } from "../helpers/wait-for.ts";

test(
  "real Kubernetes Configuration import recovers only its original write and deletes only its unchanged version",
  {
    skip:
      process.env.OCC_TEST_KUBERNETES_CONFIGURATION === "1"
        ? false
        : "Requires the disposable k3d-fixture-configuration lane.",
    timeout: 120_000,
  },
  async (t) => {
    const selection = explicitK3dSelection();
    await validateExplicitK3dLoopbackContext(selection);
    assert.ok(selection.kubeconfigPath && selection.kubernetesContext);
    const authentication = {
      mode: "kubeconfig" as const,
      kubeconfigPath: selection.kubeconfigPath,
      context: selection.kubernetesContext,
    };
    const { sdk, clientConfiguration } = await createKubernetesClientConfiguration(
      authentication,
      () => new Error("Invalid disposable fixture authentication."),
    );
    const api = new sdk.CoreV1Api(clientConfiguration);
    const namespaceId = "ns_" + randomUUID();
    const namespace = kubernetesNamespaceName(namespaceId);
    const owned = await api.createNamespace({
      body: {
        metadata: {
          name: namespace,
          labels: {
            "openclaw.dev/namespace": namespaceId,
            "openclaw.dev/gateway-namespace": namespaceId,
            "pod-security.kubernetes.io/enforce": "restricted",
            "pod-security.kubernetes.io/audit": "restricted",
            "pod-security.kubernetes.io/warn": "restricted",
            "app.kubernetes.io/managed-by": "openclaw-enterprise",
          },
          annotations: { "openclaw.dev/namespace-id": namespaceId },
        },
      },
    });
    const uid = owned.metadata?.uid;
    assert.ok(uid);
    t.after(async () => {
      await api.deleteNamespace({ name: namespace, body: { preconditions: { uid } } });
      await waitForResult(
        "removal of the owned Configuration fixture namespace",
        async () => {
          try {
            const current = await api.readNamespace({ name: namespace });
            assert.equal(current.metadata?.uid, uid);
            return false;
          } catch (e) {
            if (numericErrorStatus(e) === 404) {
              return true;
            }
            throw e;
          }
        },
        { timeoutMs: 60_000 },
      );
    });
    assert.deepEqual(await resolveKubernetesControlNamespaceIdentity(api, namespaceId), {
      name: namespace,
      uid,
    });
    // The shared CI lane deliberately creates a legacy Namespace in another test.
    // A dedicated fixture cluster can also run the global, read-only startup preflight here.
    if (process.env.OCC_TEST_KUBERNETES_CONFIGURATION_PREFLIGHT === "1") {
      const compute = new KubernetesComputeDriver({
        ...createInstallationDriverConfiguration().drivers.compute.configuration,
        authentication,
      });
      await compute.preflight();
    }
    // Use only the already-authorized fixture identity. No role, token or account
    // is created and neither the Driver nor the SDK is monkey-patched.
    const recovery = new KubernetesConfigurationDriver({ authentication }).gatewayImportRecovery;
    const restart = new KubernetesConfigurationDriver({ authentication }).gatewayImportRecovery;
    const budget = () => ({
      until: performance.now() + 25_000,
      signal: new AbortController().signal,
    });
    const op = (): GatewayConfigurationOperation => ({
      workId: randomUUID(),
      operationId: randomUUID(),
      configuration: {
        id: "cfg_" + randomUUID(),
        namespaceId,
        kind: "agent",
        generation: 1,
        createdAt: new Date().toISOString(),
        values: { agents: { defaults: { sandbox: { mode: "all" } } } },
      },
    });
    const addr = (o: GatewayConfigurationOperation) => ({
      namespace,
      name: kubernetesConfigurationName(o.configuration.id),
    });
    const absent = async (o: GatewayConfigurationOperation) =>
      assert.rejects(api.readNamespacedConfigMap(addr(o)), (e) => numericErrorStatus(e) === 404);
    const unsent = op();
    assert.deepEqual(await recovery.create(unsent, { ...budget(), until: performance.now() - 1 }), {
      outcome: "not-sent",
    });
    await absent(unsent);
    assert.deepEqual(await restart.inspect(unsent), { outcome: "unknown" });

    const lost = op();
    // Intentionally discard the caller's receipt, not the actual ConfigMap. Only
    // readback on the newly constructed Driver supplies a receipt for cleanup.
    assert.equal((await recovery.create(lost, budget())).outcome, "stored");
    const found = await restart.inspect(lost);
    assert.equal(found.outcome, "stored");
    assert.match(found.receipt, /^[!-~]{1,1024}$/u);
    assert.deepEqual(await restart.inspect({ ...lost, operationId: randomUUID() }), {
      outcome: "changed",
    });
    assert.deepEqual(
      await restart.compensate({ ...lost, workId: randomUUID() }, found.receipt, budget().signal),
      { outcome: "changed" },
    );
    const stopped = new AbortController();
    stopped.abort();
    assert.deepEqual(await restart.compensate(lost, found.receipt, stopped.signal), {
      outcome: "unknown",
    });
    assert.deepEqual(await restart.inspect(lost), found);
    assert.deepEqual(await restart.compensate(lost, found.receipt, budget().signal), {
      outcome: "deleted",
    });
    await absent(lost);
    assert.deepEqual(await restart.compensate(lost, found.receipt, budget().signal), {
      outcome: "absent",
    });

    const edited = op();
    const first = await recovery.create(edited, budget());
    assert.equal(first.outcome, "stored");
    const original = await api.readNamespacedConfigMap(addr(edited));
    const changed = await api.replaceNamespacedConfigMap({
      ...addr(edited),
      body: { ...original, data: { "openclaw.json": JSON.stringify({ agents: {} }) } },
    });
    assert.deepEqual(await restart.inspect(edited), { outcome: "changed" });
    assert.deepEqual(await restart.compensate(edited, first.receipt, budget().signal), {
      outcome: "changed",
    });
    // Kubernetes itself must reject the prior version and preserve the edit.
    assert.ok(original.metadata?.uid && original.metadata.resourceVersion);
    await assert.rejects(
      api.deleteNamespacedConfigMap({
        ...addr(edited),
        body: {
          preconditions: {
            uid: original.metadata.uid,
            resourceVersion: original.metadata.resourceVersion,
          },
        },
      }),
      (e) => numericErrorStatus(e) === 409,
    );
    assert.deepEqual((await api.readNamespacedConfigMap(addr(edited))).data, changed.data);
    assert.ok(changed.metadata?.uid && changed.metadata.resourceVersion);
    await api.deleteNamespacedConfigMap({
      ...addr(edited),
      body: {
        preconditions: {
          uid: changed.metadata.uid,
          resourceVersion: changed.metadata.resourceVersion,
        },
      },
    });
    const replacement = await api.createNamespacedConfigMap({
      namespace,
      body: {
        metadata: {
          ...addr(edited),
          annotations: original.metadata.annotations!,
          labels: original.metadata.labels!,
        },
        data: original.data!,
      },
    });
    assert.notEqual(replacement.metadata?.uid, original.metadata.uid);
    assert.deepEqual(await restart.inspect(edited), { outcome: "changed" });
    assert.deepEqual(await restart.compensate(edited, first.receipt, budget().signal), {
      outcome: "changed",
    });
    assert.equal(
      (await api.readNamespacedConfigMap(addr(edited))).metadata?.uid,
      replacement.metadata?.uid,
    );
  },
);
