import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OpenShellSandboxDriver } from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import { StrandsBoxSandboxDriver } from "../../apps/controller/src/drivers/sandbox/strands-box/driver.ts";
import { ConfigurationValidationError } from "../../packages/contracts/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import {
  createInstallationDriverConfiguration,
  createStrandsCredentialProxyInstallationConfiguration,
} from "../helpers/installation-driver-configuration.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import {
  assertStartupRefusal,
  makeStructuralRefusal as structuralRefusal,
} from "./sandbox-driver-installation-fixture.ts";
import {
  buildSandboxInstallation as sandboxInstallation,
  rejectsAtStartup,
} from "./sandbox-driver-startup-installation-fixture.ts";

type SandboxInstallation = ReturnType<typeof sandboxInstallation>;
type ConfigurationMutation = (configuration: SandboxInstallation) => void;
type RefusalDetail = ConfigurationValidationError["error"]["details"][number];

test("startup rejects invalid bundled OpenShell configuration before invoking an injected factory", async (t) => {
  const configuration = sandboxInstallation();
  Reflect.set(configuration.drivers.sandbox.configuration, "unsupported", true);
  const factoryError = new Error(
    "An injected factory must not bypass provider configuration validation.",
  );
  let invokedFactory = false;
  const options = {
    createSandboxDriver() {
      invokedFactory = true;
      throw factoryError;
    },
  } satisfies NonNullable<Parameters<typeof loadInstallationFile>[2]>;

  await assert.rejects(loadInstallationFile(t, configuration, options), (error: unknown) => {
    assert.ok(error instanceof ConfigurationValidationError);
    assert.deepEqual(
      error.error.details,
      structuralRefusal("", "additionalProperties", "UNKNOWN_FIELD"),
    );
    return true;
  });
  assert.equal(invokedFactory, false);
  // The valid configuration composes the bundled managed collaborator, not the injected factory.
  await assert.rejects(
    loadInstallationFile(t, sandboxInstallation(), options),
    /requires its bundled Sandbox collaborator/,
  );
  assert.equal(invokedFactory, false);
});

// Each test below changes settings of a valid installation, and startup refuses each change.
const sandboxOf = (configuration: SandboxInstallation) =>
  configuration.drivers.sandbox.configuration;
const policiesOf = (configuration: SandboxInstallation) =>
  sandboxOf(configuration).policy.networkPolicies;
const endpointOf = (configuration: SandboxInstallation) => {
  const endpoint = policiesOf(configuration)[0]?.endpoints[0];
  assert.ok(endpoint);
  return endpoint;
};
const readinessWait = {
  serviceName: "openshell-gateway",
  podSelector: { "app.kubernetes.io/name": "openshell" },
};

// The gateway refuses these in CreateSandbox, which runs only after a dedicated deploy has
// stopped its predecessors, so startup applies the same rules (findings 2331-2333).
const invalidValue = (path: string, message: string): RefusalDetail[] => [
  { path, code: "INVALID_VALUE", message },
];

// Typos in these objects were ignored, and the Gateway refused Agent resources it cannot
// decode, or the API server their quantities, after a deploy stopped its predecessors
// (findings 2353, 2356).
test("startup refuses unknown OpenShell settings and invalid Agent resource quantities", async (t) => {
  for (const [change, path] of [
    // OCE's selector is independent of the remote gateway's workspace mode.
    [(c) => Object.assign(sandboxOf(c).gateway, { workspaceMode: "managed" }), "/gateway"],
    [(c) => Object.assign(sandboxOf(c).gateway, { integrationMode: "service" }), "/gateway"],
    [
      (c) => Object.assign(sandboxOf(c).gateway, { managedPluginMiddleware: "https://guard.test" }),
      "/gateway",
    ],
    [(c) => Object.assign(sandboxOf(c).kubernetes, { userNamespace: false }), "/kubernetes"],
    // Runtime placement belongs to Kubernetes/provider configuration, not OCE.
    [(c) => Object.assign(sandboxOf(c).kubernetes, { runtimeClassName: "runc" }), "/kubernetes"],
    [
      (c) => Object.assign(sandboxOf(c).kubernetes.serviceAccount, { name: "sandbox" }),
      "/kubernetes/serviceAccount",
    ],
    [
      (c) => Object.assign(sandboxOf(c).kubernetes.sandboxDataMount, { readonly: true }),
      "/kubernetes/sandboxDataMount",
    ],
    [
      (c) => Object.assign(sandboxOf(c).kubernetes, { agentResources: { request: {} } }),
      "/kubernetes/agentResources",
    ],
    [(c) => Object.assign(sandboxOf(c).policy, { filesytem: { readWrite: ["/data"] } }), "/policy"],
    [
      (c) => Object.assign(sandboxOf(c).policy.process, { runAsUserName: "sandbox" }),
      "/policy/process",
    ],
    [
      (c) =>
        Object.assign(sandboxOf(c).gateway, {
          readiness: { ...readinessWait, timeoutMs: 1, pollInterval: 5 },
        }),
      "/gateway",
    ],
  ] satisfies [ConfigurationMutation, string][]) {
    await rejectsAtStartup(
      t,
      change,
      structuralRefusal(path, "additionalProperties", "UNKNOWN_FIELD"),
    );
  }
  for (const integrationMode of ["legacy", "service"]) {
    await rejectsAtStartup(
      t,
      (c) => Object.assign(sandboxOf(c), { integrationMode }),
      structuralRefusal("", "additionalProperties", "UNKNOWN_FIELD"),
    );
  }
  // Even the managed runtime's fixed prefix is no longer a configurable value.
  await rejectsAtStartup(
    t,
    (c) => Object.assign(sandboxOf(c), { sandboxNamePrefix: "oc" }),
    structuralRefusal("", "additionalProperties", "UNKNOWN_FIELD"),
  );
  const quantity =
    "Each value must be a quoted, non-negative Kubernetes quantity, such as 500m or 1Gi.";
  for (const agentResources of [
    { requests: { cpu: "one" } },
    { limits: { memory: 5 } },
    // Quantities are strings: without the type check 512 would parse as a quantity (5 does not).
    { requests: { memory: 512 } },
    { limits: { cpu: "1", "example.com/gpu": "1 Gi" } },
    // A negative sub-Nano request rounds to a negative quantity.
    { requests: { cpu: "-0.00000000001" } },
  ]) {
    const [section] = Object.keys(agentResources);
    await rejectsAtStartup(
      t,
      (c) => Object.assign(sandboxOf(c).kubernetes, { agentResources }),
      invalidValue(`/kubernetes/agentResources/${section}`, quantity),
    );
  }
  await rejectsAtStartup(
    t,
    (c) =>
      Object.assign(sandboxOf(c).kubernetes, {
        agentResources: {
          requests: { cpu: "1500m", memory: "1Gi" },
          limits: { cpu: "1", memory: "2Gi" },
        },
      }),
    [
      {
        path: "/kubernetes/agentResources/requests",
        code: "INVALID_RANGE",
        message: "The cpu request (1500m) cannot exceed its limit (1).",
      },
    ],
  );
  // Every resource is compared, not only the first.
  await rejectsAtStartup(
    t,
    (c) =>
      Object.assign(sandboxOf(c).kubernetes, {
        agentResources: {
          requests: { cpu: "1", memory: "3Gi" },
          limits: { cpu: "1", memory: "2Gi" },
        },
      }),
    [
      {
        path: "/kubernetes/agentResources/requests",
        code: "INVALID_RANGE",
        message: "The memory request (3Gi) cannot exceed its limit (2Gi).",
      },
    ],
  );
  // An invalid limit is reported once, without also comparing the request against it.
  await rejectsAtStartup(
    t,
    (c) =>
      Object.assign(sandboxOf(c).kubernetes, {
        agentResources: {
          requests: { cpu: "1" },
          limits: { cpu: "-1" },
        },
      }),
    invalidValue("/kubernetes/agentResources/limits", quantity),
  );
  // Control: every known key, and quantities in each spelling the API server accepts, load.
  const accepted = sandboxInstallation();
  Object.assign(sandboxOf(accepted).kubernetes, {
    // Signed zero is a valid quantity, and a request needs no limit.
    agentResources: {
      requests: {
        cpu: "500m",
        memory: "1Gi",
        "example.com/gpu": "1",
        "ephemeral-storage": "-0",
      },
      limits: { cpu: "0.5", memory: "4e9", "example.com/gpu": "1" },
    },
  });
  await loadInstallationFile(t, accepted);
});

test("startup rejects removed OpenShell gateway and storage options", async (t) => {
  for (const key of [
    "operatorNamespaceLabels",
    "operatorWorkspaceResources",
    "networkPolicyResources",
    "namespaceGatewayResources",
  ]) {
    await rejectsAtStartup(
      t,
      (c) => Reflect.set(sandboxOf(c).gateway, key, {}),
      structuralRefusal("/gateway", "additionalProperties", "UNKNOWN_FIELD"),
    );
  }
  await rejectsAtStartup(
    t,
    (c) => Reflect.set(sandboxOf(c).kubernetes, "agentResourceOverrides", []),
    structuralRefusal("/kubernetes", "additionalProperties", "UNKNOWN_FIELD"),
  );
  await rejectsAtStartup(
    t,
    (c) => Reflect.set(sandboxOf(c).kubernetes.sandboxDataMount, "claimName", "old-claim"),
    structuralRefusal("/kubernetes/sandboxDataMount", "additionalProperties", "UNKNOWN_FIELD"),
  );
});

test("startup refuses OpenShell endpoint protocols the gateway refuses", async (t) => {
  const unknown =
    "Use tcp, rest, websocket, graphql or sql, or omit protocol; OpenShell needs rules for json-rpc and mcp, which this setting cannot express.";
  const tcpExtras =
    "Protocol tcp takes neither an access preset nor enforcement; remove them, or use an L7 protocol.";
  for (const [endpoint, message] of [
    [{ protocol: "http" }, unknown],
    [{ protocol: "json-rpc" }, unknown],
    [{ protocol: "mcp", access: "full" }, unknown],
    [{ protocol: "rest" }, "Protocol rest needs an access preset (read_only, read_write or full)."],
    [
      { protocol: "WebSocket" },
      "Protocol websocket needs an access preset (read_only, read_write or full).",
    ],
    [{ protocol: "tcp", access: "full" }, tcpExtras],
    [{ protocol: "TCP", enforcement: "audit" }, tcpExtras],
    [
      { protocol: "sql", access: "read_only", enforcement: "enforce" },
      "Protocol sql supports enforcement audit only, since OpenShell cannot fully parse SQL.",
    ],
  ] as const) {
    await rejectsAtStartup(
      t,
      (c) => Object.assign(endpointOf(c), endpoint),
      invalidValue("/policy/networkPolicies/0/endpoints/0/protocol", message),
    );
  }
  // Every policy and endpoint is checked, and each detail names its own indexes.
  await rejectsAtStartup(
    t,
    (c) => {
      const firstPolicy = policiesOf(c)[0];
      assert.ok(firstPolicy);
      firstPolicy.endpoints.push(
        Object.assign({ host: "tools.example.test", ports: [443] }, { protocol: "http" }),
      );
      policiesOf(c).push({
        name: "database",
        endpoints: [
          Object.assign({ host: "db.example.test", ports: [5432] }, { protocol: "rest" }),
        ],
        binaries: [{ path: "/app/bin/model-client" }],
      });
    },
    [
      ...invalidValue("/policy/networkPolicies/0/endpoints/1/protocol", unknown),
      ...invalidValue(
        "/policy/networkPolicies/1/endpoints/0/protocol",
        "Protocol rest needs an access preset (read_only, read_write or full).",
      ),
    ],
  );
  // Control: the protocols the Gateway accepts without rules.
  for (const endpoint of [
    { protocol: "tcp" },
    { protocol: "TCP" },
    { protocol: "" },
    { protocol: "rest", access: "read_only" },
    { protocol: "sql", access: "full" },
    { protocol: "SQL", access: "full", enforcement: "audit" },
    { protocol: "graphql", access: "read_write", enforcement: "enforce" },
  ]) {
    const configuration = sandboxInstallation();
    Object.assign(endpointOf(configuration), endpoint);
    const loaded = await loadInstallationFile(t, configuration);
    // Some Gateway checks compare lowercase names, so the policy carries the protocol lowercase.
    const driver = loaded?.sandboxDriver;
    assert.ok(driver instanceof OpenShellSandboxDriver);
    const policy = asRecord(driver.admitNetworkPolicy([], 1).defaults["model-egress"]);
    assert.ok(policy);
    const endpoints = policy.endpoints;
    assert.ok(Array.isArray(endpoints));
    const sent = asRecord(endpoints[0]);
    assert.equal(sent?.protocol, endpoint.protocol.toLowerCase());
  }
});

test("OpenShell freezes default public Git reads and respects explicit Installation routes", async (t) => {
  const load = async (
    configuration: SandboxInstallation & { sandboxNetworkPolicyDefaults?: string[] },
  ) => {
    const driver = (await loadInstallationFile(t, configuration))?.sandboxDriver;
    assert.ok(driver instanceof OpenShellSandboxDriver);
    return driver;
  };
  const optedOut = { ...sandboxInstallation(), sandboxNetworkPolicyDefaults: [] };
  const original = (await load(optedOut)).admitNetworkPolicy([], 1).defaults;
  assert.deepEqual(Object.keys(original), ["model-egress"]);
  const legacy = sandboxInstallation();
  policiesOf(legacy)[0]!.name = "oce-public-git-reads";
  const retained = (await load(legacy)).admitNetworkPolicy([], 1).defaults;
  assert.deepEqual(asRecord(retained["oce-public-git-reads"])?.endpoints, [endpointOf(legacy)]);
  policiesOf(legacy)[0]!.name = "source-control";
  Object.assign(endpointOf(legacy), { host: "github.com", tls: "skip" });
  const priorLocal = (await load(legacy)).admitNetworkPolicy([], 1).defaults;
  assert.deepEqual(Object.keys(priorLocal), ["source-control"]);
  assert.deepEqual(asRecord(priorLocal["source-control"])?.endpoints, [
    { host: "github.com", ports: [443], tls: "NETWORK_TLS_MODE_SKIP" },
  ]);
  const configuration = sandboxInstallation();
  const policy = sandboxOf(configuration).policy;
  const enabled = await load(configuration);
  const admitted = enabled.admitNetworkPolicy([], 1).defaults;
  assert.deepEqual(admitted, {
    ...original,
    "oce-public-git-reads": {
      name: "oce-public-git-reads",
      binaries: [{ path: "/**" }],
      endpoints: [
        {
          host: "github.com",
          ports: [443],
          protocol: "rest",
          enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
          rules: [
            {
              allow: {
                method: "GET",
                path: "/*/*/info/refs",
                query: { service: { glob: "git-upload-pack" } },
              },
            },
            { allow: { method: "POST", path: "/*/*/git-upload-pack" } },
          ],
        },
      ],
    },
  });
  assert.deepEqual(enabled.admitNetworkPolicy([], 2, original).defaults, original);

  policy.networkPolicies = [];
  const publicOnly = (await load(configuration)).admitNetworkPolicy([], 1);
  assert.deepEqual(Object.keys(publicOnly.defaults), ["oce-public-git-reads"]);
  const pinned = { ...configuration, sandboxNetworkPolicyDefaults: ["github-public-git"] };
  assert.deepEqual((await load(pinned)).admitNetworkPolicy([], 1), publicOnly);
  const disabled = await load({ ...configuration, sandboxNetworkPolicyDefaults: [] });
  assert.deepEqual(disabled.admitNetworkPolicy([], 1).defaults, {});
  assert.deepEqual(disabled.admitNetworkPolicy([], 2, admitted).defaults, admitted);

  const grant = {
    id: "git",
    binary: "/usr/bin/git",
    host: "github.com",
    ports: [{ from: 442, to: 444 }],
  };
  // Saved Agent grants that may reach github.com:443 are refused by name with the remedies,
  // both at deployment (no saved defaults) and against frozen defaults.
  const other = { ...grant, id: "docs", host: "docs.example.com", ports: [{ from: 443, to: 443 }] };
  const refusesGrant = (run: () => unknown, index: number, id: string) =>
    assert.throws(run, (error: unknown) => {
      assert.ok(error instanceof ConfigurationValidationError);
      assert.deepEqual(
        error.error.details,
        invalidValue(
          `/additions/${index}`,
          `Grant ${id} may reach github.com:443, which the github-public-git default reserves for public Git reads. Remove or narrow the grant, or set the Installation's sandboxNetworkPolicyDefaults to [] to turn public Git reads off.`,
        ),
      );
      return true;
    });
  refusesGrant(() => enabled.admitNetworkPolicy([other, grant], 2), 1, "git");
  refusesGrant(
    () => enabled.admitNetworkPolicy([{ ...grant, id: "any-com", host: "*.com" }], 2),
    0,
    "any-com",
  );
  refusesGrant(() => disabled.admitNetworkPolicy([grant], 2, admitted), 0, "git");
  assert.deepEqual((await load(optedOut)).admitNetworkPolicy([other, grant], 2).additions, [
    other,
    grant,
  ]);
  assert.deepEqual(
    enabled.admitNetworkPolicy([{ ...grant, host: "api.github.com" }], 2).defaults,
    admitted,
  );
});

test("Installation startup distinguishes omitted defaults, an empty list and unsupported requests", async (t) => {
  const path = "/sandboxNetworkPolicyDefaults";
  const configuration = createInstallationDriverConfiguration();
  const omitted = await loadInstallationFile(t, configuration);
  assert.ok(omitted);
  assert.equal(omitted.installation.sandboxNetworkPolicyDefaults, undefined);
  const disabled = await loadInstallationFile(t, {
    ...configuration,
    sandboxNetworkPolicyDefaults: [],
  });
  assert.deepEqual(disabled?.installation.sandboxNetworkPolicyDefaults, []);
  await assertStartupRefusal(
    t,
    { ...configuration, sandboxNetworkPolicyDefaults: ["github-public-git"] },
    invalidValue(`${path}/0`, "github-public-git is not supported by the selected Sandbox Driver."),
  );

  await assert.rejects(
    loadInstallationFile(
      t,
      { sandboxNetworkPolicyDefaults: ["github-public-git"] },
      { mode: "development" },
    ),
    (error: unknown) =>
      error instanceof ConfigurationValidationError && error.error.details[0].path === `${path}/0`,
  );
  for (const value of [null, "github-public-git", true, {}]) {
    await assertStartupRefusal(
      t,
      { ...sandboxInstallation(), sandboxNetworkPolicyDefaults: value },
      [
        {
          path,
          code: "INVALID_TYPE",
          message: "Expected a list of Sandbox network policy defaults.",
        },
      ],
    );
  }
  for (const [value, expected] of [
    [[false], [{ path: `${path}/0`, code: "INVALID_TYPE", message: "Expected a default name." }]],
    [
      ["unknown"],
      invalidValue(
        `${path}/0`,
        "Unknown Sandbox network policy default. Supported name: github-public-git.",
      ),
    ],
    [
      ["github-public-git", "github-public-git"],
      invalidValue(`${path}/1`, "Duplicate Sandbox network policy default github-public-git."),
    ],
  ] as const) {
    await assertStartupRefusal(
      t,
      { ...sandboxInstallation(), sandboxNetworkPolicyDefaults: value },
      expected,
    );
  }
});

test("Strands Box freezes public Git reads on managed stock launchers unless operator rules conflict", async (t) => {
  const loadBox = async (configuration: Record<string, unknown>) => {
    const loaded = await loadInstallationFile(t, configuration);
    assert.ok(loaded?.sandboxDriver instanceof StrandsBoxSandboxDriver);
    return loaded.sandboxDriver;
  };
  // Public reads need no ordinary GitHub grant. A change of defaults applies at deployment.
  const base = createStrandsCredentialProxyInstallationConfiguration();
  const enabled = await loadBox(base);
  const admitted = enabled.admitNetworkPolicy!([], 1);
  assert.deepEqual(Object.keys(admitted.defaults), ["oce-public-git-reads"]);
  assert.deepEqual(enabled.admitNetworkPolicy!([], 2, {}).defaults, {});
  const pinned = await loadBox({ ...base, sandboxNetworkPolicyDefaults: ["github-public-git"] });
  assert.deepEqual(pinned.admitNetworkPolicy!([], 1), admitted);
  const disabled = await loadBox({ ...base, sandboxNetworkPolicyDefaults: [] });
  assert.deepEqual(disabled.admitNetworkPolicy!([], 1).defaults, {});
  assert.deepEqual(
    disabled.admitNetworkPolicy!([], 2, admitted.defaults).defaults,
    admitted.defaults,
  );
  assert.throws(
    () => disabled.admitNetworkPolicy!([], 2, { custom: { allow: true } }),
    /whole-Agent selector/,
  );

  // An operator's own rule takes precedence on omission. An explicit request must fail.
  const unsupportedDefault = invalidValue(
    "/sandboxNetworkPolicyDefaults/0",
    "github-public-git requires managed stock Strands Box with its Credential Proxy and no conflicting rule name or github.com:443 destination.",
  );
  const conflict = createStrandsCredentialProxyInstallationConfiguration();
  const policy = conflict.drivers.sandbox.configuration.policy;
  Object.assign(policy, {
    networkPolicies: [
      { name: "source-control", endpoints: [{ host: "github.com", ports: [443] }] },
    ],
  });
  assert.deepEqual(Object.keys((await loadBox(conflict)).admitNetworkPolicy!([], 1).defaults), [
    "source-control",
  ]);
  await assertStartupRefusal(
    t,
    { ...conflict, sandboxNetworkPolicyDefaults: ["github-public-git"] },
    unsupportedDefault,
  );

  // The receiver and the dedicated-key launcher have no managed Git proxy.
  const { credential_proxy: _proxy, ...drivers } = base.drivers;
  const dedicated = { ...base, drivers };
  const receiver = structuredClone(dedicated);
  const kubernetes = receiver.drivers.sandbox.configuration.kubernetes;
  Reflect.deleteProperty(kubernetes, "stockLauncher");
  Object.assign(kubernetes.nodeSelector, { "kubernetes.io/arch": "arm64" });
  for (const unsupported of [receiver, dedicated]) {
    const omitted = await loadBox(unsupported);
    assert.equal(omitted.publicGitReadsEnabled, false);
    await loadBox({ ...unsupported, sandboxNetworkPolicyDefaults: [] });
    await assertStartupRefusal(
      t,
      { ...unsupported, sandboxNetworkPolicyDefaults: ["github-public-git"] },
      unsupportedDefault,
    );
  }
});

test("Strands Box admits only enforceable shared network defaults", async (t) => {
  const endpoint = { host: "docs.example.com", ports: [80, 443, 8080, 8443] };
  const rule = { name: "documentation", endpoints: [endpoint] };
  const load = async (policy: unknown) => {
    const input = createStrandsCredentialProxyInstallationConfiguration();
    Reflect.set(input.drivers.sandbox.configuration, "policy", policy);
    const loaded = await loadInstallationFile(t, { ...input, sandboxNetworkPolicyDefaults: [] });
    assert.ok(loaded?.sandboxDriver instanceof StrandsBoxSandboxDriver);
    return loaded.sandboxDriver.admitNetworkPolicy!([], 1);
  };
  const wholeAgent = { ...rule, binaries: [{ path: "/**" }] };
  const snapshot = await load({ networkPolicies: [rule] });
  assert.deepEqual(snapshot, await load({ networkPolicies: [wholeAgent] }));
  assert.deepEqual(snapshot.defaults, { documentation: wholeAgent });
  const unprotected = createStrandsCredentialProxyInstallationConfiguration();
  Reflect.deleteProperty(unprotected.drivers.compute.configuration.network, "excludedCidrs");
  await assertStartupRefusal(t, unprotected, /Pod, Service and node CIDRs/);
  // Unsupported restrictions and old endpoint lists must never become whole-Agent grants.
  await assert.rejects(
    load({ networkPolicies: [], network: { endpoints: [endpoint] } }),
    /Box no longer accepts endpoint lists or egress modes/,
  );
  for (const policy of [
    ...[null, [], [{ path: "/usr/bin/curl" }], [{ path: "/**" }, { path: "/usr/bin/node" }]].map(
      (binaries) => ({ networkPolicies: [{ ...rule, binaries }] }),
    ),
    ...[{ tls: "skip" }, { protocol: "tcp" }].map((setting) => ({
      networkPolicies: [{ ...rule, endpoints: [{ ...endpoint, ...setting }] }],
    })),
  ]) {
    await assert.rejects(load(policy), ConfigurationValidationError);
  }
});

test("OpenShell rejects missing policies and routes that conflict with a pinned public Git default", async (t) => {
  await rejectsAtStartup(t, (c) => Reflect.deleteProperty(sandboxOf(c).policy, "networkPolicies"), [
    {
      path: "/policy/networkPolicies",
      code: "REQUIRED",
      message: "This configuration field is required.",
    },
  ]);
  const conflict = invalidValue(
    "/sandboxNetworkPolicyDefaults/0",
    "github-public-git conflicts with policy.networkPolicies. Remove the conflicting name or github.com:443 route, or omit this default.",
  );
  await rejectsAtStartup(
    t,
    (c) => {
      Object.assign(c, { sandboxNetworkPolicyDefaults: ["github-public-git"] });
      policiesOf(c)[0]!.name = "oce-public-git-reads";
    },
    conflict,
  );
  await rejectsAtStartup(
    t,
    (c) => {
      Object.assign(c, { sandboxNetworkPolicyDefaults: ["github-public-git"] });
      Object.assign(endpointOf(c), { host: "GitHub.com.", tls: "skip" });
    },
    conflict,
  );
});

test("OpenShell network policy compiles tls: terminate by omitting tls while preserving tls: skip", async (t) => {
  for (const [configuredTls, expectedWireTls] of [
    [undefined, undefined],
    ["terminate", undefined],
    ["skip", "NETWORK_TLS_MODE_SKIP"],
  ] as const) {
    const configuration = sandboxInstallation();
    const endpoint = endpointOf(configuration);
    if (configuredTls === undefined) {
      Reflect.deleteProperty(endpoint, "tls");
    } else {
      Object.assign(endpoint, { tls: configuredTls });
    }
    const loaded = await loadInstallationFile(t, configuration);
    const driver = loaded?.sandboxDriver;
    assert.ok(driver instanceof OpenShellSandboxDriver);
    const policy = asRecord(driver.admitNetworkPolicy([], 1).defaults["model-egress"]);
    assert.ok(policy);
    const endpoints = policy.endpoints;
    assert.ok(Array.isArray(endpoints));
    const sent = asRecord(endpoints[0]);
    assert.ok(sent);
    if (expectedWireTls === undefined) {
      assert.equal(Object.hasOwn(sent, "tls"), false);
      assert.equal(sent.tls, undefined);
    } else {
      assert.equal(sent.tls, expectedWireTls);
    }
  }
});

test("startup requires the managed OpenShell workspace mount and write policy", async (t) => {
  const dataMount = (c: SandboxInstallation) => sandboxOf(c).kubernetes.sandboxDataMount;
  const refused = invalidValue(
    "/kubernetes/sandboxDataMount",
    "OpenShell requires writable /sandbox and the logical workspace at /sandbox/oce/workspace.",
  );
  for (const change of [
    (c) => (dataMount(c).mountPath = "/data"),
    (c) => (dataMount(c).subPath = "."),
    (c) => (dataMount(c).readOnly = true),
    (c) => Object.assign(sandboxOf(c).policy, { filesystem: { readOnly: ["/sandbox"] } }),
  ] satisfies ConfigurationMutation[]) {
    await rejectsAtStartup(t, change, refused);
  }
  await loadInstallationFile(t, sandboxInstallation());
});

test("startup selects a Gitea repository policy without authorizing an unqualified Git sender", async (t) => {
  const directory = await temporaryDirectory(t, "gitea-installation-");
  const registryPath = join(directory, "repositories.json");
  const registry = {
    version: 1,
    backendId: "private-forge",
    providerInstanceId: "fixture-forge",
    origin: "https://git.example.test:8443",
    repositories: [
      {
        repositoryRef: "private-app",
        repositoryId: "42",
        repository: "example/app",
        namespaces: [{ namespaceId: "team", sourceId: "forge-source", maximumAccess: "write" }],
      },
    ],
  };
  const writeRegistry = (value: typeof registry) =>
    writeFile(registryPath, JSON.stringify(value), { mode: 0o600 });
  await writeRegistry(registry);
  const configuration = {
    ...createInstallationDriverConfiguration(),
    repository: {
      id: "private-repo",
      implementation: "gitea",
      configuration: { sessionDurationSeconds: 240 },
    },
    backend: [
      {
        id: "private-forge",
        type: "gitea",
        drivers: { repo: "private-repo" },
        configuration: { registryPath },
      },
    ],
    presets: { includeDefaults: false },
  };
  const installation = await loadInstallationFile(t, configuration);
  assert.equal(installation?.installation.repository?.implementation, "gitea");
  const admitted = installation?.repositoryAdmission;
  assert.ok(admitted);
  assert.equal(admitted.backendId, "private-forge");
  assert.deepEqual(await admitted.policy.listOptions({ namespaceId: "team" }), {
    options: [
      {
        repositoryRef: "private-app",
        displayName: "example/app",
        allowedProfiles: ["git-read", "git-write"],
      },
    ],
  });
  assert.deepEqual(await admitted.policy.listOptions({ namespaceId: "other" }), { options: [] });
  assert.equal(installation?.nativeRepositorySender, undefined);

  // The existing GitHub custody payload cannot qualify a Gitea repository for protected delivery.
  await assert.rejects(
    loadInstallationFile(t, {
      ...configuration,
      repository: { ...configuration.repository, preparedGitHub: {} },
    }),
    /unsupported option preparedGitHub/,
  );

  // A credential must never go to the default HTTPS port when the registry pins port zero.
  await writeRegistry({ ...registry, origin: "https://git.example.test:0" });
  await assert.rejects(loadInstallationFile(t, configuration), {
    message: "The Gitea repository registry is invalid.",
  });

  // The options limit applies to the visible Namespace catalog, not the entire forge.
  const repositories = Array.from({ length: 1002 }, (_, index) => ({
    repositoryRef: `r${index}`,
    repositoryId: String(index + 1),
    repository: `example/r${index}`,
    namespaces: [{ namespaceId: "team", sourceId: "forge-source", maximumAccess: "read" }],
  }));
  await writeRegistry({ ...registry, repositories });
  await assert.rejects(loadInstallationFile(t, configuration), /1,001 repositories per Namespace/);

  const [first, ...remaining] = repositories;
  assert.ok(first);
  await writeRegistry({
    ...registry,
    repositories: [
      {
        ...first,
        namespaces: [{ namespaceId: "other", sourceId: "forge-source", maximumAccess: "read" }],
      },
      ...remaining,
    ],
  });
  const accepted = await loadInstallationFile(t, configuration);
  assert.ok(accepted?.repositoryAdmission);
  const catalog = await accepted.repositoryAdmission.policy.listOptions({ namespaceId: "team" });
  assert.equal(catalog.options.length, 1001);
});
