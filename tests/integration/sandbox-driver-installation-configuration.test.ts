import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createOpenShellBackend } from "../../apps/controller/src/backends/openshell/backend.ts";
import { kubernetesNamespaceName } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import type { OpenShellSandboxDriverOptions } from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import type {
  ConfigurationValidationError,
  OpenShellBackendConfiguration,
} from "../../packages/contracts/src/index.ts";
import { createStrandsCredentialProxyInstallationConfiguration } from "../helpers/installation-driver-configuration.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { makeStructuralRefusal as structuralRefusal } from "./sandbox-driver-installation-fixture.ts";
import {
  buildSandboxInstallation as sandboxInstallation,
  rejectsAtStartup,
} from "./sandbox-driver-startup-installation-fixture.ts";

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };
type SandboxInput = Mutable<OpenShellSandboxDriverOptions>;
type SandboxInstallation = { drivers: { sandbox: { configuration: SandboxInput } } };
type NetworkPolicyInput = SandboxInput["policy"]["networkPolicies"][number];
type EndpointInput = NetworkPolicyInput["endpoints"][number];
type RefusalDetail = ConfigurationValidationError["error"]["details"][number];
// Each test changes settings of a valid Installation, and startup refuses each change.
const TLS_MODE = structuralRefusal("/policy/networkPolicies/0/endpoints/0/tls", "enum");
const LANDLOCK = structuralRefusal("/policy/landlockCompatibility", "const");
const sandboxOf = (configuration: SandboxInstallation): SandboxInput =>
  configuration.drivers.sandbox.configuration;
const policiesOf = (configuration: SandboxInstallation): NetworkPolicyInput[] =>
  sandboxOf(configuration).policy.networkPolicies;
const firstPolicyOf = (configuration: SandboxInstallation): NetworkPolicyInput => {
  const policy = policiesOf(configuration)[0];
  assert.ok(policy);
  return policy;
};
const endpointOf = (configuration: SandboxInstallation): EndpointInput => {
  const endpoint = firstPolicyOf(configuration).endpoints[0];
  assert.ok(endpoint);
  return endpoint;
};

// The gateway refuses these in CreateSandbox, which runs only after a dedicated deploy has
// stopped its predecessors, so startup applies the same rules (findings 2331-2333).
const invalidValue = (path: string, message: string): RefusalDetail[] => [
  { path, code: "INVALID_VALUE", message },
];
const IDENTITY =
  "Use sandbox or a numeric ID from 1 to 4294967294; OpenShell refuses other identities.";
const FILESYSTEM_PATH =
  "Use an absolute path that is not the filesystem root and has no .. segment.";

test("guarded stock tenant admission requires independent approval of the exact model-only installation", async (t) => {
  const installation = createStrandsCredentialProxyInstallationConfiguration();
  const namespaceId = "ns_11111111-1111-4111-8111-111111111111";
  const namespaceName = kubernetesNamespaceName(namespaceId);
  installation.drivers.sandbox.configuration.kubernetes.stockLauncher.namespace = namespaceName;

  // An old allowlist must never be silently discarded.
  const old = structuredClone(installation);
  Object.assign(old.drivers.sandbox.configuration.kubernetes.stockLauncher, {
    agentGrants: [
      { profile: "openai-responses", agentId: "previous-agent", sourceId: "previous-source" },
    ],
  });
  await assert.rejects(loadInstallationFile(t, old), /Review Agent and Source permissions/);

  // The same managed Source installation remains valid outside the dedicated-key pilot.
  await loadInstallationFile(t, installation);
  Object.assign(installation.drivers.compute.configuration, {
    stockTenantAdmission: {
      namespaceId,
      namespaceName,
      namespaceUid: "22222222-2222-4222-8222-222222222222",
      policyVersion: "v1.36",
    },
  });
  await assert.rejects(
    loadInstallationFile(t, installation),
    /dedicated key without Credential Proxy/,
  );

  const approve = (config: unknown) => ({
    environment: {
      OCC_STOCK_MODEL_CONFIG_SHA256: createHash("sha256")
        .update(JSON.stringify(config))
        .digest("hex"),
    },
  });
  const approved = approve(installation);
  const digest = approved.environment.OCC_STOCK_MODEL_CONFIG_SHA256;
  for (const invalid of [
    "",
    digest.toUpperCase(),
    `${digest}\n`,
    ` ${digest}`,
    `${digest} `,
    digest.slice(1),
    "not-a-digest",
  ]) {
    await assert.rejects(
      loadInstallationFile(t, installation, {
        environment: { OCC_STOCK_MODEL_CONFIG_SHA256: invalid },
      }),
      /OCC_STOCK_MODEL_CONFIG_SHA256 must be a lowercase 64-character SHA-256 digest\./,
      `invalid digest ${JSON.stringify(invalid)}`,
    );
  }
  const withoutDrivers = { occ: { cluster: "kind-local" } };
  await assert.rejects(
    loadInstallationFile(t, withoutDrivers, approve(withoutDrivers)),
    /OCC_STOCK_MODEL_CONFIG_SHA256 requires a startup YAML with drivers\./,
  );
  await assert.rejects(
    loadInstallationFile(t, installation, {
      environment: {
        ...approved.environment,
        OCC_PREPROVISIONED_NAMESPACE: `${namespaceId}:22222222-2222-4222-8222-222222222222`,
      },
    }),
    /matching stock Box launcher namespace/,
  );
  const drivers = await loadInstallationFile(t, installation, approved);
  assert.ok(drivers?.sandboxDriver);
  assert.equal(drivers.sandboxDriver.networkPolicy?.wildcards, false);
  assert.throws(
    () =>
      drivers.sandboxDriver!.admitNetworkPolicy!(
        [],
        1,
        {},
        {
          deploymentGrants: [
            {
              id: "actions-downloads",
              binary: "/**",
              bindingRef: "repository",
              subject: "agent",
              host: "*.blob.core.windows.net",
              ports: [{ from: 443, to: 443 }],
              requestPolicy: { type: "http", method: "GET", path: "/**" },
            },
          ],
        },
      ),
    /only managed OpenAI inference/,
  );

  // A stale mount must not select the pilot or move approval to another Namespace.
  const otherNamespaceId = "ns_33333333-3333-4333-8333-333333333333";
  const otherNamespaceName = kubernetesNamespaceName(otherNamespaceId);
  const changed = structuredClone(installation);
  changed.drivers.sandbox.configuration.kubernetes.stockLauncher.namespace = otherNamespaceName;
  Object.assign(changed.drivers.compute.configuration, {
    stockTenantAdmission: {
      namespaceId: otherNamespaceId,
      namespaceName: otherNamespaceName,
      namespaceUid: "44444444-4444-4444-8444-444444444444",
      policyVersion: "v1.36",
    },
  });
  await assert.rejects(
    loadInstallationFile(t, changed, approved),
    /Startup YAML does not match OCC_STOCK_MODEL_CONFIG_SHA256; recompute sha256sum on the approved startup file and update controlPlane\.stockModelConfigSHA256\./,
  );
  const pilot = structuredClone(installation);
  Reflect.deleteProperty(pilot.drivers, "credential_proxy");
  await assert.rejects(
    loadInstallationFile(t, pilot, approved),
    /Startup YAML does not match OCC_STOCK_MODEL_CONFIG_SHA256; recompute sha256sum on the approved startup file and update controlPlane\.stockModelConfigSHA256\./,
  );
  await assert.rejects(
    loadInstallationFile(t, pilot, approve(pilot)),
    /requires stockTenantAdmission with the Strands Box Credential Proxy/,
  );

  // Even an independently approved file cannot widen this profile.
  const git = {
    ...structuredClone(installation),
    repository: {
      id: "github-repo",
      configuration: { sessionDurationSeconds: 600 },
      policyMode: "built-in",
    },
    backend: [
      {
        id: "github-backend",
        type: "github",
        drivers: { repo: "github-repo" },
        configuration: {},
      },
    ],
  };
  await assert.rejects(loadInstallationFile(t, git, approve(git)), /only managed OpenAI inference/);
  const extra = structuredClone(installation);
  const network = extra.drivers.sandbox.configuration.policy.network;
  Object.assign(network, {
    endpoints: [...network.endpoints, { host: "github.com", ports: [443] }],
  });
  await assert.rejects(
    loadInstallationFile(t, extra, approve(extra)),
    /only managed OpenAI inference/,
  );
  const withPublicGithubRead = structuredClone(installation);
  Object.assign(withPublicGithubRead.drivers.compute.configuration.network, {
    publicGithubRead: {
      namespace: "openclaw-system",
      podLabels: { "app.kubernetes.io/component": "public-github-read" },
      address: "10.96.0.55",
    },
  });
  await assert.rejects(
    loadInstallationFile(t, withPublicGithubRead, approve(withPublicGithubRead)),
    /only managed OpenAI inference/,
  );
  const withRepoCeiling = {
    ...structuredClone(installation),
    repositoryNetworkPolicyCeiling: [{ repository: "octocat/demo", accessLevel: "read" }],
  };
  await assert.rejects(
    loadInstallationFile(t, withRepoCeiling, approve(withRepoCeiling)),
    /only managed OpenAI inference/,
  );
  const withChannelEgress = structuredClone(installation);
  Object.assign(withChannelEgress.drivers.compute.configuration.runtime, {
    channelEgress: {
      envoyNamespace: "envoy-gateway-system",
      serviceName: "openclaw-channel-egress",
      occListenerPort: 18080,
      gatewayListenerPort: 18081,
    },
  });
  await assert.rejects(
    loadInstallationFile(t, withChannelEgress, approve(withChannelEgress)),
    /only managed OpenAI inference/,
  );
  const withLegacyGrants = structuredClone(installation);
  Object.assign(withLegacyGrants.drivers.sandbox.configuration.kubernetes.stockLauncher, {
    agentGrants: [],
  });
  await assert.rejects(
    loadInstallationFile(t, withLegacyGrants, approve(withLegacyGrants)),
    /stockLauncher\.agentGrants is no longer supported/,
  );
  Reflect.deleteProperty(installation.drivers.compute.configuration, "stockTenantAdmission");
  await assert.rejects(
    loadInstallationFile(t, installation, approve(installation)),
    /requires stockTenantAdmission with the Strands Box Credential Proxy/,
  );
});

test("startup rejects OpenShell network values outside the v0.1 protocol enums", (t) =>
  rejectsAtStartup(t, (c) => Reflect.set(endpointOf(c), "tls", "inspect"), TLS_MODE));

test("startup refuses OpenShell filesystem modes that can weaken containment", async (t) => {
  for (const mode of ["best_effort", "hard-requirement"]) {
    await rejectsAtStartup(
      t,
      (c) => Reflect.set(sandboxOf(c).policy, "landlockCompatibility", mode),
      LANDLOCK,
    );
  }
});
test("startup refuses OpenShell process identities the gateway refuses", async (t) => {
  for (const [field, value] of [
    ["runAsUser", "root"],
    ["runAsUser", "0"],
    ["runAsGroup", "users"],
    ["runAsGroup", "4294967295"],
    ["runAsUser", "-1"],
  ] as const) {
    await rejectsAtStartup(
      t,
      (c) => (sandboxOf(c).policy.process[field] = value),
      invalidValue(`/policy/process/${field}`, IDENTITY),
    );
  }
  const required = (path: string): RefusalDetail[] => [
    { path, code: "REQUIRED", message: "This configuration field is required." },
  ];
  await rejectsAtStartup(
    t,
    (c) => Reflect.deleteProperty(sandboxOf(c).policy.process, "runAsGroup"),
    required("/policy/process/runAsGroup"),
  );
  await rejectsAtStartup(
    t,
    (c) => Reflect.deleteProperty(sandboxOf(c).policy, "process"),
    required("/policy/process"),
  );
  // Control: the gateway's own name, the top of its numeric range, and the spellings its
  // u32 parser also accepts load.
  for (const value of ["sandbox", "4294967294", "+5", "007"]) {
    const configuration = sandboxInstallation();
    sandboxOf(configuration).policy.process = { runAsUser: value, runAsGroup: value };
    await loadInstallationFile(t, configuration);
  }
});

test("startup refuses OpenShell filesystem paths before any Sandbox is created", async (t) => {
  for (const [filesystem, field] of [
    [{ readOnly: ["usr"] }, "readOnly/0"],
    [{ readWrite: ["/tmp", "/"] }, "readWrite/1"],
    [{ readWrite: ["//"] }, "readWrite/0"],
    [{ readOnly: ["/usr/../etc"] }, "readOnly/0"],
    [{ readOnly: ["/usr/.."] }, "readOnly/0"],
    [{ readOnly: ["/usr\0/etc"] }, "readOnly/0"],
  ] satisfies [NonNullable<SandboxInput["policy"]["filesystem"]>, string][]) {
    await rejectsAtStartup(
      t,
      (c) => (sandboxOf(c).policy.filesystem = filesystem),
      invalidValue(`/policy/filesystem/${field}`, FILESYSTEM_PATH),
    );
  }
  // Every refused setting is named at once, not only the first.
  await rejectsAtStartup(
    t,
    (c) => {
      sandboxOf(c).policy.process.runAsUser = "root";
      sandboxOf(c).policy.filesystem = { readOnly: ["usr"] };
    },
    [
      ...invalidValue("/policy/process/runAsUser", IDENTITY),
      ...invalidValue("/policy/filesystem/readOnly/0", FILESYSTEM_PATH),
    ],
  );
  // Control: a writable data mount may be listed in readWrite.
  const writable = sandboxInstallation();
  sandboxOf(writable).policy.filesystem = { readWrite: ["/sandbox/oce/workspace"] };
  await loadInstallationFile(t, writable);
  await rejectsAtStartup(
    t,
    (c) => Reflect.set(sandboxOf(c).policy, "filesystem", { includeWorkdir: "no" }),
    structuralRefusal("/policy/filesystem/includeWorkdir", "type", "INVALID_TYPE"),
  );
  await rejectsAtStartup(
    t,
    (c) => Reflect.set(sandboxOf(c).policy, "filesystem", { readwrite: ["/data"] }),
    structuralRefusal("/policy/filesystem", "additionalProperties", "UNKNOWN_FIELD"),
  );
});

// A quoted "false" reached the Gateway as user_namespaces=true, and an endpoint without ports
// started and failed every CreateSandbox (findings 2355, 2354).
test("startup refuses a non-boolean userNamespaces and an endpoint without ports", async (t) => {
  for (const userNamespaces of ["false", 0, null]) {
    await rejectsAtStartup(
      t,
      (c) => Reflect.set(sandboxOf(c).kubernetes, "userNamespaces", userNamespaces),
      structuralRefusal("/kubernetes/userNamespaces", "type", "INVALID_TYPE"),
    );
  }
  await rejectsAtStartup(
    t,
    (c) => (endpointOf(c).ports = []),
    structuralRefusal("/policy/networkPolicies/0/endpoints/0/ports", "minItems"),
  );
});
test("startup refuses OpenShell Agent resources that are not objects", async (t) => {
  for (const [field, value] of [
    ["requests", "1"],
    ["limits", ["x"]],
  ] as const) {
    await rejectsAtStartup(
      t,
      (c) => (sandboxOf(c).kubernetes.agentResources = { [field]: value }),
      structuralRefusal(`/kubernetes/agentResources/${field}`, "type", "INVALID_TYPE"),
    );
  }
});

test("startup rejects OpenShell network policies without binary identities", (t) =>
  rejectsAtStartup(
    t,
    (c) => (firstPolicyOf(c).binaries = []),
    structuralRefusal("/policy/networkPolicies/0/binaries", "minItems"),
  ));

test("startup rejects duplicate OpenShell network policy names", async (t) => {
  for (const [name, expected] of [
    [
      "model-egress",
      [
        {
          path: "/policy/networkPolicies/1/name",
          code: "INVALID_VALUE",
          message: "Network policy names must be unique.",
        },
      ],
    ],
    [
      "workspace-node-enrollment",
      [
        {
          path: "/policy/networkPolicies/1/name",
          code: "INVALID_VALUE",
          message: "This policy name is reserved for platform networking.",
        },
      ],
    ],
  ] as const) {
    await rejectsAtStartup(t, (c) => policiesOf(c).push({ ...firstPolicyOf(c), name }), expected);
  }
});

test("startup rejects inherited OpenShell network enum property names", async (t) => {
  for (const [field, value] of [
    ["tls", "toString"],
    ["enforcement", "constructor"],
    ["access", "__proto__"],
  ] as const) {
    await rejectsAtStartup(
      t,
      (c) => Reflect.set(endpointOf(c), field, value),
      structuralRefusal(`/policy/networkPolicies/0/endpoints/0/${field}`, "enum"),
    );
  }
});

test("startup rejects the deprecated OpenShell passthrough spelling", (t) =>
  rejectsAtStartup(t, (c) => Reflect.set(endpointOf(c), "tls", "passthrough"), TLS_MODE));

test("startup rejects the removed per-Sandbox OpenShell ServiceAccount mode", (t) =>
  rejectsAtStartup(
    t,
    (c) => Reflect.set(sandboxOf(c).kubernetes.serviceAccount, "mode", "driverConfig"),
    structuralRefusal("/kubernetes/serviceAccount/mode", "const"),
  ));

test("shipped startup names a rejected OpenShell policy without logging its name", async (t) => {
  const directory = await temporaryDirectory(t, "occ-policy-name-");
  const template = firstPolicyOf(sandboxInstallation());
  const planted = "planted-policy-token";

  function start(policies: NetworkPolicyInput[]) {
    const configuration = sandboxInstallation();
    configuration.drivers.sandbox.configuration.policy.networkPolicies = policies;
    const path = join(directory, "installation.yaml");
    return writeFile(path, JSON.stringify(configuration), "utf8").then(() =>
      spawnSync(process.execPath, ["apps/controller/src/server.mjs"], {
        cwd: process.cwd(),
        env: {
          PATH: process.env.PATH,
          NODE_ENV: "development",
          OCC_HOST: "127.0.0.1",
          OCC_PORT: "18081",
          OCC_AUTH_BASE_URL: "https://console.oce.localhost",
          OCC_AGENT_NATIVE_ADMIN_DOMAIN: "agents.oce.localhost",
          OCC_CONFIG_PATH: path,
        },
        encoding: "utf8",
        timeout: 20_000,
      }),
    );
  }

  function diagnostic(server: SpawnSyncReturns<string>) {
    assert.equal(server.status, 1, server.stderr);
    const event = server.stderr
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line): unknown => JSON.parse(line))
      .find(
        (line): line is Record<string, unknown> =>
          typeof line === "object" &&
          line !== null &&
          "event" in line &&
          line.event === "startup-error",
      );
    assert.ok(event, server.stderr);
    return event;
  }

  const duplicate = await start([
    { ...template, name: planted },
    { ...template, name: planted },
  ]);
  const duplicateEvent = diagnostic(duplicate);
  assert.equal(duplicateEvent.code, "DRIVER_CONFIGURATION_INVALID");
  assert.deepEqual(duplicateEvent.details, [
    {
      path: "/policy/networkPolicies/1/name",
      code: "INVALID_VALUE",
      message: "Network policy names must be unique.",
    },
  ]);
  assert.equal(duplicateEvent.reason, undefined);
  assert.equal(`${duplicate.stdout}${duplicate.stderr}`.includes(planted), false);

  const reserved = await start([
    { ...template, name: "model-egress" },
    { ...template, name: "workspace-node-enrollment" },
  ]);
  const reservedEvent = diagnostic(reserved);
  assert.equal(reservedEvent.code, "DRIVER_CONFIGURATION_INVALID");
  assert.deepEqual(reservedEvent.details, [
    {
      path: "/policy/networkPolicies/1/name",
      code: "INVALID_VALUE",
      message: "This policy name is reserved for platform networking.",
    },
  ]);
  assert.equal(reservedEvent.reason, undefined);
  assert.equal(`${reserved.stdout}${reserved.stderr}`.includes("workspace-node-enrollment"), false);
});

test("the OpenShell Backend names its gateway's namespace only from Service-shaped hosts", () => {
  const placement = (configuration: OpenShellBackendConfiguration, namespace?: string) =>
    createOpenShellBackend({
      id: "openshell",
      type: "openshell",
      configuration,
      drivers: { sandbox: "s" },
    }).client.placement(namespace);
  const named = { service: "openshell-gateway", namespace: "openshell-system" };
  for (const configuration of [
    { endpoint: "https://openshell-gateway.openshell-system.svc:8080" },
    { endpoint: "http://openshell-gateway.openshell-system.svc.cluster.local:8080" },
    { endpoint: "openshell-gateway.openshell-system.svc.example.internal:8080" },
    { endpoint: "https://openshell-gateway-0.openshell-gateway-peer.openshell-system.svc:8080" },
    // CoreDNS answers a port and protocol before the Service name like the Service (finding 1369).
    { endpoint: "https://grpc.tcp.openshell-gateway.openshell-system.svc:8080" },
    { endpoint: "http://_grpc._tcp.openshell-gateway.openshell-system.svc.cluster.local:8080" },
    { serviceName: "openshell-gateway.openshell-system" },
    { serviceName: "openshell-gateway.openshell-system.svc.cluster.local" },
    { serviceName: "openshell-gateway-0.openshell-gateway-peer.openshell-system.svc" },
    // DNS names are case-insensitive, and token_url hosts are compared after URL parsing.
    { serviceName: "OpenShell-Gateway.OpenShell-System" },
    { serviceName: "OpenShell-Gateway.OpenShell-System.SVC.Cluster.Local" },
    { serviceName: "GRPC.TCP.OpenShell-Gateway.OpenShell-System.SVC" },
  ]) {
    assert.deepEqual(
      placement(configuration, "oce-0123456789abcde"),
      named,
      JSON.stringify(configuration),
    );
  }
  // A Service name, with or without a port and protocol, is kept as written.
  for (const endpoint of [
    "https://openshell-gateway-peer.openshell-system.svc:8080",
    "https://_grpc._tcp.openshell-gateway-peer.openshell-system.svc:8080",
  ]) {
    assert.deepEqual(
      placement({ endpoint }),
      { service: "openshell-gateway-peer", namespace: "openshell-system" },
      endpoint,
    );
  }
  // Only a trailing `-peer` names the peer Service of the gateway Service.
  assert.deepEqual(
    placement({ endpoint: "https://gateway-0.gateway-peering.openshell-system.svc:8080" }),
    { service: "gateway-peering", namespace: "openshell-system" },
  );
  // A bare Service name resolves in each tenant namespace, so only a tenant names it.
  assert.equal(placement({ serviceName: "openshell-gateway" }), undefined);
  assert.deepEqual(placement({ serviceName: "openshell-gateway" }, "oce-0123456789abcde"), {
    service: "openshell-gateway",
    namespace: "oce-0123456789abcde",
  });
  for (const endpoint of [
    "http://127.0.0.1:1",
    "http://[::1]:8080",
    "http://k3d-occ-dev-server-0:30080",
    "https://openshell.example.com",
    "openshell-gateway.openshell-system:8080",
    // CoreDNS answers at most two labels before the Service name.
    "https://a.grpc.tcp.openshell-gateway.openshell-system.svc:8080",
  ]) {
    assert.equal(placement({ endpoint }, "oce-0123456789abcde"), undefined, endpoint);
  }
});
