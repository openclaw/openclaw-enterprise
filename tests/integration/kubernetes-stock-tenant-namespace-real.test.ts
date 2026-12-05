import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { KubernetesSecretDriver } from "../../apps/controller/src/drivers/secret/kubernetes/index.ts";
import {
  ConfigurationValidationError,
  type Namespace,
} from "../../packages/contracts/src/index.ts";
import { selection as stockBoxSelection } from "../fixtures/strands-box.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { buildSandboxInstallation } from "./sandbox-driver-installation-fixture.ts";
import {
  assertKubernetesFixtureAvailable,
  createDriver,
  kubeconfigPath,
  kubernetesContext,
  kubectl,
  namespace as createNamespace,
  resource,
  waitFor,
} from "../helpers/kubernetes-compute-real.mjs";

const namespace = createNamespace as (label: string) => Namespace;
const enabled = process.env.OCC_TEST_KUBERNETES_STOCK_TENANT === "1";

test(
  "Kubernetes preserves the operator's policy on exactly the commissioned namespace",
  { skip: enabled ? false : "Select a disposable Kubernetes 1.36 fixture.", timeout: 120_000 },
  async (t) => {
    await assertKubernetesFixtureAvailable();
    assert.ok(kubeconfigPath && kubernetesContext);
    const authentication = {
      mode: "kubeconfig" as const,
      kubeconfigPath,
      context: kubernetesContext,
    };
    const version = JSON.parse(await kubectl("version", "-o", "json")).serverVersion.gitVersion;
    assert.match(version, /^v1\.36\./);

    const tenant = { ...namespace("stock"), id: `ns_${randomUUID()}` };
    const other = namespace("ordinary");
    const gatewayRouting = {
      hostname: "gateway.example.test",
      gatewayName: "fixture-gateway",
      gatewayNamespace: "default",
      envoyNamespace: "default",
    };
    const options = {
      gatewayRouting,
      network: {
        dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
        gatewayPort: 8080,
        gatewayTrustedProxyCidrs: ["127.0.0.1/32"],
      },
    };
    const { driver: ordinary, kubernetesNamespaceName } = await createDriver(options);
    const name = kubernetesNamespaceName(tenant.id);
    const otherName = kubernetesNamespaceName(other.id);
    t.after(async () => {
      await kubectl(
        "delete",
        "namespace",
        name,
        otherName,
        "--ignore-not-found=true",
        "--wait=true",
      );
    });

    // Commission both namespaces through the same ordinary lifecycle. Only the
    // first UID may retain an operator-managed policy across reconciliation.
    for (const owner of [tenant, other]) {
      await waitFor("tenant infrastructure", async () => {
        const result = await ordinary.ensureNamespace(owner);
        assert.notEqual(result.failure, "permanent");
        return result.namespaceReady;
      });
    }
    const initial = await resource("namespace", name);
    const policy = "pod-security.kubernetes.io";
    const modes = ["enforce", "audit", "warn"];
    for (const mode of modes) {
      assert.equal(initial.metadata.labels[`${policy}/${mode}`], "restricted");
    }

    await kubectl(
      "label",
      "namespace",
      name,
      ...modes.map((mode) => `${policy}/${mode}-version=v1.36`),
      `${policy}/enforce=baseline`,
      "--overwrite",
    );
    const commissioned = await resource("namespace", name);
    const binding = {
      ...options,
      stockTenantAdmission: {
        namespaceId: tenant.id,
        namespaceName: name,
        namespaceUid: initial.metadata.uid,
        policyVersion: "v1.36" as const,
      },
    };
    const defaults = buildSandboxInstallation();
    const { gatewayClients: _unused, ...productionNetwork } =
      defaults.drivers.compute.configuration.network;
    const runtime = await loadInstallationFile(t, {
      ...defaults,
      backend: [],
      drivers: {
        ...defaults.drivers,
        compute: {
          ...defaults.drivers.compute,
          configuration: {
            ...defaults.drivers.compute.configuration,
            ...binding,
            authentication,
            network: { ...productionNetwork, providerHarness: { mode: "namespace", port: 18790 } },
          },
        },
        configuration: {
          ...defaults.drivers.configuration,
          configuration: { ...defaults.drivers.configuration.configuration, authentication },
        },
        secret: {
          ...defaults.drivers.secret,
          configuration: { ...defaults.drivers.secret.configuration, authentication },
        },
        sandbox: {
          id: "strands-box-sandbox",
          configuration: stockBoxSelection(name),
        },
      },
    }).catch((error: unknown) => {
      if (error instanceof ConfigurationValidationError) {
        const fields = error.error.details.map(({ path, code }) => `${path} (${code})`);
        throw new Error(`Installation validation failed for ${fields.join(", ")}`, {
          cause: error,
        });
      }
      throw error;
    });
    assert.ok(runtime);
    const { computeDriver: bound, configurationDriver, secretDriver } = runtime;
    assert.ok(bound instanceof KubernetesComputeDriver);
    assert.ok(secretDriver instanceof KubernetesSecretDriver);
    await bound.preflight();

    for (const owner of [tenant, tenant, other]) {
      const result = await bound.ensureNamespace(owner);
      assert.equal(result.namespaceReady, true, JSON.stringify(result));
    }
    const reconciled = await resource("namespace", name);
    assert.equal(reconciled.metadata.uid, commissioned.metadata.uid);
    assert.deepEqual(reconciled.metadata.labels, commissioned.metadata.labels);
    assert.equal(
      (await resource("namespace", otherName)).metadata.labels[`${policy}/enforce`],
      "restricted",
    );
    // Storage uses the same commissioned object as the Sandbox placement.
    assert.equal(
      (await bound.resolveSandboxNamespaceContext(tenant, t.signal)).namespace.name,
      name,
    );
    const configuration = {
      namespaceId: tenant.id,
      id: "cfg_00000000-0000-4000-8000-000000000001",
      kind: "agent" as const,
      generation: 1,
      createdAt: tenant.createdAt,
      values: {},
    };
    const secretIdentity = {
      namespaceId: tenant.id,
      id: "sec_00000000-0000-4000-8000-000000000001",
      name: "fixture-secret",
    };
    await configurationDriver.create(configuration);
    const backendRef = await secretDriver.create(secretIdentity, "fixture-value");
    const secret = {
      ...secretIdentity,
      driverId: secretDriver.id,
      backendRef,
      createdAt: tenant.createdAt,
    };
    assert.deepEqual(await configurationDriver.read(configuration), configuration);
    assert.equal(await secretDriver.withValue(secret, async (value) => value), "fixture-value");
    assert.equal((await bound.checkNamespaceDeletion(tenant, t.signal)).deletionAllowed, false);
    assert.equal((await bound.deleteNamespace(tenant)).namespaceDeleted, false);

    // Changes to the policy version block the regular Sandbox namespace context
    // before the provider can access tenant resources.
    await kubectl("label", "namespace", name, `${policy}/audit-version=latest`, "--overwrite");
    assert.equal((await bound.ensureNamespace(tenant)).namespaceReady, false);
    await assert.rejects(bound.resolveSandboxNamespaceContext(tenant, t.signal), {
      message: /Stock tenant identity/,
    });
    await assert.rejects(configurationDriver.read(configuration), /Stock tenant identity/);
    await assert.rejects(
      secretDriver.withValue(secret, async (value) => value),
      /Secret namespace verification failed/,
    );
    await kubectl("label", "namespace", name, `${policy}/audit-version=v1.36`, "--overwrite");
    await configurationDriver.delete(configuration);
    await secretDriver.delete(secret);

    // An ownership label removed from discovery must not turn the binding into
    // permission to recreate or relabel the backing Namespace.
    await kubectl("label", "namespace", name, "openclaw.dev/namespace-");
    assert.equal((await bound.ensureNamespace(tenant)).namespaceReady, false);
    await assert.rejects(bound.resolveSandboxNamespaceContext(tenant, t.signal), {
      message: /Refusing an unowned Kubernetes namespace/,
    });
    assert.equal((await resource("namespace", name)).metadata.uid, initial.metadata.uid);
    await kubectl("label", "namespace", name, `openclaw.dev/namespace=${tenant.id}`, "--overwrite");
    await kubectl(
      "label",
      "namespace",
      name,
      `${policy}/audit-version=v1.36`,
      `${policy}/enforce=restricted`,
      "--overwrite",
    );
    assert.equal((await ordinary.ensureNamespace(tenant)).namespaceReady, true);
    assert.equal((await ordinary.checkNamespaceDeletion(tenant, t.signal)).deletionAllowed, true);

    // The bound resolver must refuse missing discovery and a replacement object,
    // even after the ordinary driver recreates the canonical name and labels.
    await kubectl("delete", "namespace", name, "--wait=true");
    assert.equal((await bound.ensureNamespace(tenant)).namespaceReady, false);
    await assert.rejects(bound.resolveSandboxNamespaceContext(tenant, t.signal), {
      message: /pinned stock tenant Namespace is missing/,
    });
    await waitFor("replacement tenant infrastructure", async () => {
      const result = await ordinary.ensureNamespace(tenant);
      assert.notEqual(result.failure, "permanent");
      return result.namespaceReady;
    });
    await kubectl(
      "label",
      "namespace",
      name,
      ...modes.map((mode) => `${policy}/${mode}-version=v1.36`),
      `${policy}/enforce=baseline`,
      "--overwrite",
    );
    const replacement = await resource("namespace", name);
    assert.notEqual(replacement.metadata.uid, initial.metadata.uid);
    assert.equal((await bound.ensureNamespace(tenant)).namespaceReady, false);
    await assert.rejects(bound.resolveSandboxNamespaceContext(tenant, t.signal), {
      message: /Stock tenant identity/,
    });
    await assert.rejects(configurationDriver.read(configuration), /Stock tenant identity/);
    await assert.rejects(
      secretDriver.withValue(secret, async (value) => value),
      /Secret namespace verification failed/,
    );
    assert.equal((await bound.deleteNamespace(tenant)).namespaceDeleted, false);
    assert.equal((await resource("namespace", name)).metadata.uid, replacement.metadata.uid);
  },
);
