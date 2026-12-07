import assert from "node:assert/strict";
import test from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { startKubernetesSdkApi } from "../helpers/kubernetes-sdk-api.ts";
import { join } from "node:path";
import { verifyAgentSandboxCluster } from "../../apps/controller/src/composition/agent-sandbox-cluster.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { sha256Hex } from "../../packages/utils/src/index.ts";
import { revision as makeRevision } from "../conformance/plugin-compute-fixtures.ts";
import type { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { ConfigurationValidationError } from "../../packages/contracts/src/index.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";

test("Agent Sandbox is development-only and requires explicit disposable topology", async (t) => {
  const base = createInstallationDriverConfiguration();
  Object.assign(base.drivers.compute.configuration.runtime, {
    modelProvider: {
      protocol: "openai-responses",
      baseUrl: "https://model.as03.test:8123/v1",
      supportsStandaloneWebSearch: false,
    },
  });
  Reflect.deleteProperty(base.drivers.compute.configuration.network, "gatewayClients");
  Object.assign(base.drivers.compute.configuration, {
    gatewayRouting: {
      gatewayName: "local-gateway",
      gatewayNamespace: "local-control",
      envoyNamespace: "envoy-system",
      hostname: `occ-gateway-${sha256Hex("local-control/local-gateway", 12)}.envoy-system.svc.cluster.local`,
    },
  });
  Object.assign(base.drivers.compute.configuration.network, {
    providerHarness: { mode: "namespace", port: 18790 },
  });
  base.drivers.compute.configuration.servicePrincipalCredentials.mode = "disabled";
  const installation = (runtimeClassName: string) => ({
    ...base,
    drivers: {
      ...base.drivers,
      sandbox: {
        id: "agent-sandbox",
        configuration: {
          runtimeClassName,
          fixture: {
            namespace: "fixture",
            podLabels: { app: "model" },
            port: 8123,
            hostname: "model.as03.test",
            secretKey: "OPENAI_API_KEY",
            credentialSha256: sha256Hex(
              "SYNTHETIC-OCE-EGRESS-00000000-0000-4000-8000-000000000001-v1",
            ),
          },
        },
      },
    },
  });
  await assert.rejects(
    loadInstallationFile(t, installation("BAD runtime"), {
      mode: "development",
      environment: { OCC_HOST: "127.0.0.1", OCC_AGENT_SANDBOX_DISPOSABLE: "1" },
    }),
    ConfigurationValidationError,
  );
  const wrongDigest = installation("qualified-runtime");
  wrongDigest.drivers.sandbox.configuration.fixture.credentialSha256 = "not-a-sha256";
  await assert.rejects(
    loadInstallationFile(t, wrongDigest, {
      mode: "development",
      environment: { OCC_HOST: "127.0.0.1", OCC_AGENT_SANDBOX_DISPOSABLE: "1" },
    }),
    ConfigurationValidationError,
  );
  await assert.rejects(
    loadInstallationFile(t, installation("qualified-runtime")),
    /cannot be selected in production/,
  );
  await assert.rejects(
    loadInstallationFile(t, installation("qualified-runtime"), {
      mode: "development",
      environment: { OCC_HOST: "0.0.0.0", OCC_AGENT_SANDBOX_DISPOSABLE: "1" },
    }),
    /loopback OCC_HOST/,
  );
  await assert.rejects(
    loadInstallationFile(t, installation("qualified-runtime"), {
      mode: "development",
      environment: { OCC_HOST: "127.0.0.1" },
    }),
    /disposable development opt-in/,
  );
  const wrongPort = structuredClone(installation("qualified-runtime"));
  Object.assign(wrongPort.drivers.compute.configuration.network, {
    providerHarness: { mode: "namespace", port: 18791 },
  });
  await assert.rejects(
    loadInstallationFile(t, wrongPort, {
      mode: "development",
      environment: { OCC_HOST: "127.0.0.1", OCC_AGENT_SANDBOX_DISPOSABLE: "1" },
    }),
    /namespace provider port 18790/,
  );
  await assert.rejects(
    loadInstallationFile(t, installation("qualified-runtime"), {
      mode: "development",
      environment: {
        OCC_HOST: "127.0.0.1",
        OCC_AGENT_SANDBOX_DISPOSABLE: "1",
        OCC_TEST_AGENT_SANDBOX_API_NAMESPACE: "oce-as-test-tenant",
        OCC_TEST_AGENT_SANDBOX_API_NAMESPACE_UID: "tenant-uid",
        OCC_TEST_AGENT_SANDBOX_API_NAMESPACE_OWNER: "a".repeat(32),
      },
    }),
    /one explicit k3d kubeconfig/,
  );
});

test("Agent Sandbox rejects unbound Kubernetes targets before network access", async (t) => {
  const directory = await temporaryDirectory(t, "agent-sandbox-kubeconfig-");
  const path = join(directory, "config");
  const auth = { mode: "kubeconfig" as const, kubeconfigPath: path, context: "k3d-fixture" };
  const uid = "fixture-uid";
  const owner = "a".repeat(32);
  const check = (auths = [auth, auth, auth], marker: string | undefined = owner) =>
    verifyAgentSandboxCluster(auths, "fixture", uid, marker);
  await assert.rejects(check([auth, { ...auth, context: "k3d-other" }, auth]), /one explicit k3d/);
  await assert.rejects(
    check([auth, auth, { ...auth, kubeconfigPath: "/other" }]),
    /one explicit k3d/,
  );
  await assert.rejects(check([auth, auth, auth], ""), /UID and owner marker/);
  for (const server of ["https://example.com:6443", "https://127.0.0.1", "http://127.0.0.1:6443"]) {
    await writeFile(
      path,
      JSON.stringify({
        apiVersion: "v1",
        kind: "Config",
        "current-context": "other",
        clusters: [{ name: "test", cluster: { server, "certificate-authority-data": "Y2E=" } }],
        users: [{ name: "test", user: { token: "synthetic" } }],
        contexts: [{ name: auth.context, context: { cluster: "test", user: "test" } }],
      }),
    );
    await assert.rejects(check(), /loopback Kubernetes server|verified HTTPS/);
  }
  await writeFile(
    path,
    JSON.stringify({
      apiVersion: "v1",
      kind: "Config",
      "current-context": "other",
      clusters: [
        {
          name: "test",
          cluster: {
            server: "https://127.0.0.1:6443",
            "certificate-authority-data": "Y2E=",
            "proxy-url": "http://example.com:8080",
          },
        },
      ],
      users: [{ name: "test", user: { token: "synthetic" } }],
      contexts: [{ name: auth.context, context: { cluster: "test", user: "test" } }],
    }),
  );
  await assert.rejects(check(), /without a proxy/);
});

test("Agent Sandbox keeps all Drivers on the verified client after kubeconfig replacement", async (t) => {
  const owner = "a".repeat(32);
  let tenantUid = "tenant-uid";
  const tenant = { claim: undefined as string | undefined };
  let splitOwnership = false;
  const fixture = await startKubernetesSdkApi(t, {
    name: "k3d-fixture",
    respond(request) {
      if (request.method === "GET" && request.pathname === "/version") {
        return { body: { major: "1", minor: "32", gitVersion: "v1.32.0" } };
      }
      if (
        request.method === "GET" &&
        request.pathname === "/api/v1/namespaces/oce-as-test-tenant"
      ) {
        return {
          body: {
            apiVersion: "v1",
            kind: "Namespace",
            metadata: {
              name: "oce-as-test-tenant",
              uid: tenantUid,
              labels: {
                "testing.openclaw.dev/disposable-owner": owner,
                "pod-security.kubernetes.io/enforce": "restricted",
                "pod-security.kubernetes.io/audit": "restricted",
                "pod-security.kubernetes.io/warn": "restricted",
                ...(tenant.claim
                  ? {
                      "openclaw.dev/namespace": tenant.claim,
                      "openclaw.dev/gateway-namespace": tenant.claim,
                    }
                  : splitOwnership
                    ? { "openclaw.dev/gateway-namespace": "foreign" }
                    : {}),
              },
              annotations: {
                "openclaw.dev/namespace-lifecycle": "external",
                ...(tenant.claim ? { "openclaw.dev/namespace-id": tenant.claim } : {}),
              },
            },
            status: { phase: "Active" },
          },
        };
      }
      if (request.method === "GET" && request.pathname === "/api/v1/namespaces/fixture") {
        return {
          body: {
            apiVersion: "v1",
            kind: "Namespace",
            metadata: {
              name: "fixture",
              uid: "fixture-uid",
              labels: { "testing.openclaw.dev/disposable-owner": owner },
            },
          },
        };
      }
      return undefined;
    },
  });
  const config = JSON.parse(await readFile(fixture.authentication.kubeconfigPath, "utf8"));
  const cluster = config.clusters[0].cluster;
  cluster["certificate-authority-data"] = (
    await readFile(cluster["certificate-authority"])
  ).toString("base64");
  delete cluster["certificate-authority"];
  config["current-context"] = "unrelated";
  await writeFile(fixture.authentication.kubeconfigPath, JSON.stringify(config));
  const base = createInstallationDriverConfiguration();
  Object.assign(base.drivers.compute.configuration.runtime, {
    modelProvider: {
      protocol: "openai-responses",
      baseUrl: "https://model.as03.test:8123/v1",
      supportsStandaloneWebSearch: false,
    },
  });
  Reflect.deleteProperty(base.drivers.compute.configuration.network, "gatewayClients");
  Object.assign(base.drivers.compute.configuration, {
    gatewayRouting: {
      gatewayName: "local-gateway",
      gatewayNamespace: "local-control",
      envoyNamespace: "envoy-system",
      hostname: `occ-gateway-${sha256Hex("local-control/local-gateway", 12)}.envoy-system.svc.cluster.local`,
    },
  });
  Object.assign(base.drivers.compute.configuration.network, {
    providerHarness: { mode: "namespace", port: 18790 },
  });
  base.drivers.compute.configuration.servicePrincipalCredentials.mode = "disabled";
  for (const driver of [base.drivers.compute, base.drivers.configuration, base.drivers.secret]) {
    driver.configuration.authentication = fixture.authentication;
  }
  const installation = {
    ...base,
    drivers: {
      ...base.drivers,
      sandbox: {
        id: "agent-sandbox",
        configuration: {
          runtimeClassName: "qualified-runtime",
          fixture: {
            namespace: "fixture",
            podLabels: { app: "model" },
            port: 8123,
            hostname: "model.as03.test",
            secretKey: "OPENAI_API_KEY",
            credentialSha256: sha256Hex(
              "SYNTHETIC-OCE-EGRESS-00000000-0000-4000-8000-000000000001-v1",
            ),
          },
        },
      },
    },
  };
  const environment = {
    OCC_HOST: "127.0.0.1",
    OCC_AGENT_SANDBOX_DISPOSABLE: "1",
    OCC_AGENT_SANDBOX_FIXTURE_NAMESPACE_UID: "fixture-uid",
    OCC_AGENT_SANDBOX_FIXTURE_OWNER: owner,
    OCC_TEST_AGENT_SANDBOX_API_NAMESPACE: "oce-as-test-tenant",
    OCC_TEST_AGENT_SANDBOX_API_NAMESPACE_UID: "tenant-uid",
    OCC_TEST_AGENT_SANDBOX_API_NAMESPACE_OWNER: owner,
  };
  tenantUid = "replacement-uid";
  await assert.rejects(
    loadInstallationFile(t, installation, { mode: "development", environment }),
    /identity or restricted policy/,
  );
  tenantUid = "tenant-uid";
  const loaded = await loadInstallationFile(t, installation, { mode: "development", environment });
  assert.ok(loaded?.sandboxDriver);
  await (loaded.computeDriver as KubernetesComputeDriver).preflight();
  splitOwnership = true;
  await assert.rejects(
    (loaded.computeDriver as KubernetesComputeDriver).preflight(),
    /conflicting or split-layout ownership/,
  );
  splitOwnership = false;
  const bound = loaded.computeDriver as unknown as {
    resolveNamespace(namespaceId: string, selection?: string): Promise<unknown>;
  };
  await assert.rejects(
    bound.resolveNamespace("ns-one", "unrelated"),
    /only its bound external Namespace/,
  );
  tenant.claim = "ns-one";
  await bound.resolveNamespace("ns-one");
  await assert.rejects(bound.resolveNamespace("ns-other"), /conflicting or split-layout ownership/);
  tenantUid = "replacement-uid";
  await assert.rejects(bound.resolveNamespace("ns-one"), /identity or restricted policy/);
  tenantUid = "tenant-uid";
  const revision = makeRevision();
  assert.deepEqual(
    (loaded.computeDriver as KubernetesComputeDriver).resolveHarnessConfiguration(
      revision.harness,
      revision.harnessAuth,
      revision.configuration,
    ),
    {
      modelProvider: {
        protocol: "openai-responses",
        baseUrl: "https://model.as03.test:8123/v1",
        supportsStandaloneWebSearch: false,
      },
    },
  );
  assert.doesNotThrow(() =>
    (loaded.computeDriver as KubernetesComputeDriver).validateHarnessAuth(
      revision.harness,
      revision.harnessAuth,
      revision.configuration,
      null,
    ),
  );
  await assert.rejects(
    verifyAgentSandboxCluster(
      [fixture.authentication, fixture.authentication, fixture.authentication],
      "fixture",
      "wrong-uid",
      owner,
    ),
    /UID or disposable owner marker does not match/,
  );
  await writeFile(fixture.authentication.kubeconfigPath, "invalid replacement");
  type Core = { readNamespace(input: { name: string }): Promise<unknown> };
  const configuration = loaded.configurationDriver as unknown as { core(): Promise<Core> };
  const secret = loaded.secretDriver as unknown as { core(): Promise<Core> };
  const compute = loaded.computeDriver as unknown as {
    clients(plane: "control"): Promise<{ core: Core }>;
  };
  const configurationScope = loaded.configurationDriver as unknown as {
    controlNamespace(client: Core, namespaceId: string): Promise<string>;
  };
  const secretScope = loaded.secretDriver as unknown as {
    readyNamespace(client: Core, namespaceId: string): Promise<string>;
  };
  assert.equal(
    await configurationScope.controlNamespace(await configuration.core(), "ns-one"),
    "oce-as-test-tenant",
  );
  assert.equal(
    await secretScope.readyNamespace(await secret.core(), "ns-one"),
    "oce-as-test-tenant",
  );
  await assert.rejects(
    configurationScope.controlNamespace(await configuration.core(), "ns-other"),
    /conflicting or split-layout ownership/,
  );
  await assert.rejects(
    secretScope.readyNamespace(await secret.core(), "ns-other"),
    /namespace verification failed/,
  );
  for (const client of [
    await configuration.core(),
    await secret.core(),
    (await compute.clients("control")).core,
  ]) {
    await client.readNamespace({ name: "fixture" });
  }
  assert.equal(
    fixture.requests.filter((request) => request.pathname === "/api/v1/namespaces").length,
    0,
  );
});
