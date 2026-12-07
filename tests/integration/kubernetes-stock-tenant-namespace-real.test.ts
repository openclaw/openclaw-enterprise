import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { KubernetesSecretDriver } from "../../apps/controller/src/drivers/secret/kubernetes/index.ts";
import type { Namespace } from "../../packages/contracts/src/index.ts";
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
    const options = {
      gatewayRouting: {
        hostname: "gateway.example.test",
        gatewayName: "fixture-gateway",
        gatewayNamespace: "default",
        envoyNamespace: "default",
      },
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

    const ensureReady = async (driver: KubernetesComputeDriver, target: Namespace) => {
      await waitFor("tenant infrastructure", async () => {
        const result = await driver.ensureNamespace(target);
        assert.notEqual(result.failure, "permanent");
        return result.namespaceReady;
      });
    };
    const policy = "pod-security.kubernetes.io";
    const modes = ["enforce", "audit", "warn"];
    const applyBaseline = async () => {
      await kubectl(
        "label",
        "namespace",
        name,
        ...modes.map((mode) => `${policy}/${mode}-version=v1.36`),
        `${policy}/enforce=baseline`,
        "--overwrite",
      );
    };

    for (const owner of [tenant, other]) {
      await ensureReady(ordinary, owner);
    }
    const initial = await resource("namespace", name);
    for (const mode of modes) {
      assert.equal(initial.metadata.labels[`${policy}/${mode}`], "restricted");
    }

    await applyBaseline();
    const commissioned = await resource("namespace", name);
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
            ...options,
            stockTenantAdmission: {
              namespaceId: tenant.id,
              namespaceName: name,
              namespaceUid: initial.metadata.uid,
              policyVersion: "v1.36" as const,
            },
            authentication,
            network: {
              ...productionNetwork,
              providerHarness: { mode: "namespace", port: 18790 },
            },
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
    });
    assert.ok(runtime);
    const { computeDriver: bound, configurationDriver, secretDriver } = runtime;
    assert.ok(bound instanceof KubernetesComputeDriver);
    assert.ok(secretDriver instanceof KubernetesSecretDriver);
    await bound.preflight();

    // Repeat reconciliation preserves operator-owned PSA labels on the pinned UID
    // while keeping ordinary namespaces on Restricted.
    for (const pass of [1, 2]) {
      assert.partialDeepStrictEqual(
        await bound.ensureNamespace(tenant),
        { namespaceId: tenant.id, namespaceReady: true },
        `pass ${pass}`,
      );
    }
    assert.equal((await bound.ensureNamespace(other)).namespaceReady, true);
    const reconciled = await resource("namespace", name);
    assert.equal(reconciled.metadata.uid, commissioned.metadata.uid);
    assert.deepEqual(reconciled.metadata.labels, commissioned.metadata.labels);
    assert.equal(
      (await resource("namespace", otherName)).metadata.labels[`${policy}/enforce`],
      "restricted",
    );

    // Storage and Sandbox placement share the pinned Namespace; deletion stays blocked.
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
    assert.deepEqual(await secretDriver.resolve(secret), backendRef);
    assert.equal((await bound.checkNamespaceDeletion(tenant, t.signal)).deletionAllowed, false);
    assert.equal((await bound.deleteNamespace(tenant)).namespaceDeleted, false);

    // Policy drift stops Compute, Sandbox context, and storage before any access.
    await kubectl("label", "namespace", name, `${policy}/audit-version=latest`, "--overwrite");
    assert.partialDeepStrictEqual(await bound.ensureNamespace(tenant), {
      namespaceId: tenant.id,
      namespaceReady: false,
      failure: "permanent",
    });
    await assert.rejects(
      bound.resolveSandboxNamespaceContext(tenant, t.signal),
      /Stock tenant identity/,
    );
    await assert.rejects(configurationDriver.read(configuration), /Stock tenant identity/);
    await assert.rejects(secretDriver.resolve(secret), /Secret namespace verification failed/);
    await kubectl("label", "namespace", name, `${policy}/audit-version=v1.36`, "--overwrite");
    await configurationDriver.delete(configuration);
    await secretDriver.delete(secret);

    // Removing the ownership label refuses access without recreating or relabelling.
    await kubectl("label", "namespace", name, "openclaw.dev/namespace-");
    assert.equal((await bound.ensureNamespace(tenant)).namespaceReady, false);
    await assert.rejects(
      bound.resolveSandboxNamespaceContext(tenant, t.signal),
      /Refusing an unowned Kubernetes namespace/,
    );
    assert.equal((await resource("namespace", name)).metadata.uid, initial.metadata.uid);

    // Restoring ownership and Restricted lets ordinary reconciliation and deletion resume.
    await kubectl(
      "label",
      "namespace",
      name,
      `openclaw.dev/namespace=${tenant.id}`,
      `${policy}/enforce=restricted`,
      "--overwrite",
    );
    assert.equal((await ordinary.ensureNamespace(tenant)).namespaceReady, true);
    assert.equal((await ordinary.checkNamespaceDeletion(tenant, t.signal)).deletionAllowed, true);

    // Deleting and recreating the same name yields a new UID that stays refused.
    await kubectl("delete", "namespace", name, "--wait=true");
    assert.equal((await bound.ensureNamespace(tenant)).namespaceReady, false);
    await assert.rejects(
      bound.resolveSandboxNamespaceContext(tenant, t.signal),
      /pinned stock tenant Namespace is missing/,
    );
    await ensureReady(ordinary, tenant);
    await applyBaseline();
    const replacement = await resource("namespace", name);
    assert.notEqual(replacement.metadata.uid, initial.metadata.uid);
    assert.equal((await bound.ensureNamespace(tenant)).namespaceReady, false);
    await assert.rejects(
      bound.resolveSandboxNamespaceContext(tenant, t.signal),
      /Stock tenant identity/,
    );
    await assert.rejects(configurationDriver.read(configuration), /Stock tenant identity/);
    await assert.rejects(secretDriver.resolve(secret), /Secret namespace verification failed/);
    assert.equal((await bound.deleteNamespace(tenant)).namespaceDeleted, false);
    assert.equal((await resource("namespace", name)).metadata.uid, replacement.metadata.uid);
  },
);
