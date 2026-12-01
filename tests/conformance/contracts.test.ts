import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import {
  inferenceKeyDestination,
  modelProviderRequestApproved,
  normalizeInferenceBaseUrl,
  normalizeStaticKeyDestinations,
  connectionValuesChanged,
  CONFIGURATION_KINDS,
  DRIVER_CAPABILITIES,
  LOGGING_LEVELS,
  admitLoggingConfiguration,
  admittedLoggingLevel,
  HARNESS_EXECUTION_MODES,
  RESOURCE_KINDS,
  SANDBOX_FACETS,
  freezeAgentRevision,
  validPluginRevisionState,
  isDriverCapability,
  isSecretHarnessAuth,
  isServiceAccountHarnessAuth,
  isResourceKind,
  isSandboxFacet,
  normalizeHarnessAuthBinding,
  normalizeLoggingLevel,
  ConfigurationValidationError,
  ConnectionTemplateValidationError,
  sandboxNetworkGrantsWithinCeiling,
  createSandboxNetworkGrantChecker,
  validateSandboxNetworkGrants,
  type AgentRevision,
  type PluginApprovalMode,
  type PluginReviewer,
  type SecretReference,
  type ServiceAccountReference,
  type SandboxNetworkGrant,
} from "../../packages/contracts/src/index.ts";
import { registerDeploymentPolicyCases } from "./contracts-deployment-policy-cases.ts";
import { registerConfigurationCases } from "./contracts-configuration-cases.ts";
import { registerRuntimeDiagnosticCases } from "./contracts-runtime-diagnostic-cases.ts";

test("revision decoding rejects missing, retargeted, or expanded imported release pins", () => {
  const digest = "a".repeat(64);
  const pluginId = `occ-import:${digest}`;
  const selected = {
    driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
    plugins: { [pluginId]: { enabled: true } },
  };
  const server = { name: "reports", url: "https://reports.example.org/mcp" };
  const pin = { name: "reports", digest, mcpServers: [server] };
  const withPin = (record: unknown) => ({ ...selected, importedReleases: { [pluginId]: record } });
  assert.ok(validPluginRevisionState(withPin(pin)));

  // A persisted revision must still point at the release selected on admission.
  assert.equal(validPluginRevisionState(selected), false);
  assert.equal(validPluginRevisionState(withPin({ ...pin, digest: "b".repeat(64) })), false);
  assert.equal(validPluginRevisionState(withPin({ ...pin, mcpServers: [server, server] })), false);
  // Executable bytes and credential material belong to their separate owners.
  assert.equal(validPluginRevisionState(withPin({ ...pin, skills: [{ files: [] }] })), false);
  assert.equal(
    validPluginRevisionState(withPin({ ...pin, mcpServers: [{ ...server, token: "invalid" }] })),
    false,
  );
  assert.equal(
    validPluginRevisionState({ ...withPin(pin), plugins: { [pluginId]: { enabled: false } } }),
    false,
  );
});

test("inference URLs preserve canonical private IPv4 destinations and reject unsafe aliases", () => {
  const baseUrl = "https://10.77.43.42:8443/v1";
  assert.equal(normalizeInferenceBaseUrl(baseUrl), baseUrl);
  assert.deepEqual(inferenceKeyDestination(baseUrl, "openai-responses"), {
    method: "POST",
    host: "10.77.43.42",
    port: 8443,
    path: "/v1/responses",
  });
  for (const host of ["127.0.0.1", "169.254.169.254", "10.1", "010.77.43.42"]) {
    assert.throws(
      () => normalizeInferenceBaseUrl(`https://${host}/v1`),
      ConnectionTemplateValidationError,
    );
  }
});

test("static bearer templates canonicalize and version every approved HTTP destination", () => {
  const destinations = normalizeStaticKeyDestinations([
    { host: "service.example.org", port: 8443, path: "/reports/**", method: "GET" },
    { host: "10.77.43.42", port: 443, path: "/v1/responses", method: "POST" },
    { host: "SERVICE.EXAMPLE.ORG", port: 8443, path: "/reports/**", method: "GET" },
  ]);
  assert.deepEqual(destinations, [
    { host: "10.77.43.42", port: 443, path: "/v1/responses", method: "POST" },
    { host: "service.example.org", port: 8443, path: "/reports/**", method: "GET" },
  ]);
  const template = { mode: "static_bearer" as const, destinations };
  assert.equal(
    connectionValuesChanged(template, { ...template, destinations: [...destinations].reverse() }),
    false,
  );
  for (const change of [
    { host: "other.example.org" },
    { port: 8444 },
    { path: "/other" },
    { method: "PUT" },
  ]) {
    assert.equal(
      connectionValuesChanged(template, {
        ...template,
        destinations: [{ ...destinations[0]!, ...change }, destinations[1]!],
      }),
      true,
    );
  }
  assert.throws(
    () => normalizeStaticKeyDestinations([{ ...destinations[0]!, host: "010.77.43.42" }]),
    ConnectionTemplateValidationError,
  );
  assert.throws(
    () => normalizeStaticKeyDestinations([{ ...destinations[0]!, method: "post" }]),
    ConnectionTemplateValidationError,
  );
  assert.equal(
    normalizeStaticKeyDestinations([{ ...destinations[0]!, method: "M-SEARCH" }])[0]?.method,
    "M-SEARCH",
  );
});

test("a provider request must match a static template's approved method and destination", () => {
  const provider = { baseUrl: "https://10.77.43.42/v1", protocol: "openai-responses" as const };
  const request = inferenceKeyDestination(provider.baseUrl, provider.protocol);
  const template = { mode: "static_bearer" as const, destinations: [request] };
  assert.equal(modelProviderRequestApproved(provider, template), true);
  assert.equal(
    modelProviderRequestApproved(provider, {
      ...template,
      destinations: [{ ...request, path: "/v1/**" }],
    }),
    true,
  );
  assert.equal(
    modelProviderRequestApproved(provider, {
      ...template,
      destinations: [{ ...request, method: "GET" }],
    }),
    false,
  );
  assert.equal(
    modelProviderRequestApproved(provider, {
      ...template,
      destinations: [{ ...request, host: "other.example.org" }],
    }),
    false,
  );
});

test("network delegation covers every requested host label and port without broadening executables", () => {
  const grant = {
    id: "python",
    binary: "/usr/bin/python3.11",
    host: "api.example.org",
    ports: [{ from: 443, to: 445 }],
  };
  const ceiling: [SandboxNetworkGrant, SandboxNetworkGrant] = [
    { ...grant, id: "first", host: "*.example.org", ports: [{ from: 443, to: 444 }] },
    { ...grant, id: "second", host: "*.example.org", ports: [{ from: 445, to: 445 }] },
  ];
  assert.equal(sandboxNetworkGrantsWithinCeiling([grant], ceiling), true);
  assert.equal(
    sandboxNetworkGrantsWithinCeiling([{ ...grant, host: "*.example.org" }], ceiling),
    true,
  );
  // A wildcard covers exactly one label; sampling a subdomain cannot authorize the apex or deeper names.
  for (const host of [
    "example.org",
    "deep.api.example.org",
    "*.api.example.org",
    "api.example.net",
  ]) {
    assert.equal(sandboxNetworkGrantsWithinCeiling([{ ...grant, host }], ceiling), false, host);
  }
  assert.equal(
    sandboxNetworkGrantsWithinCeiling([{ ...grant, binary: "/usr/bin/python3" }], ceiling),
    false,
  );
  assert.equal(
    sandboxNetworkGrantsWithinCeiling(
      [grant],
      [ceiling[0], { ...ceiling[1], ports: [{ from: 446, to: 446 }] }],
    ),
    false,
  );
  // Exact-host and wildcard grants can jointly cover a range; indexing must retain that union.
  assert.equal(
    sandboxNetworkGrantsWithinCeiling([grant], [{ ...ceiling[0], host: grant.host }, ceiling[1]]),
    true,
  );
  // Fragmented shared-host coverage must retain gaps and exact/wildcard union semantics.
  const fragmented = Array.from({ length: 16_384 }, (_, index) => ({
    ...grant,
    id: `fragment-${index}`,
    host: index % 2 === 0 ? grant.host : "*.example.org",
    ports: [{ from: index * 3 + 1, to: index * 3 + 1 }],
  }));
  const fragmentedChecker = createSandboxNetworkGrantChecker(fragmented);
  for (const entry of fragmented) {
    assert.equal(fragmentedChecker({ ...entry, host: grant.host }), true);
    assert.equal(
      fragmentedChecker({
        ...entry,
        host: grant.host,
        ports: [{ from: entry.ports[0]!.from + 1, to: entry.ports[0]!.from + 1 }],
      }),
      false,
    );
  }
  const mutableCeiling = structuredClone(ceiling);
  const admits = createSandboxNetworkGrantChecker(mutableCeiling);
  mutableCeiling[0].ports[0]!.to = 443;
  assert.equal(admits(grant), true, "compiled admission retains its ceiling snapshot");
  assert.equal(sandboxNetworkGrantsWithinCeiling([grant], mutableCeiling), false);
  assert.equal(sandboxNetworkGrantsWithinCeiling([grant], []), false);
  // Coverage needs a port: an empty or reversed range never proves containment.
  for (const ports of [[], [{ from: 445, to: 443 }], [{ from: 65535, to: 1 }]]) {
    assert.equal(sandboxNetworkGrantsWithinCeiling([{ ...grant, ports }], ceiling), false);
  }
  for (const [invalid, path, code, message] of [
    [
      [{ ...grant, binary: "/usr/bin/../python3.11" }],
      "/additions/0/binary",
      "INVALID_VALUE",
      "Use a normalized absolute executable path.",
    ],
    [
      [{ ...grant, host: "api..example.org" }],
      "/additions/0/host",
      "INVALID_VALUE",
      "Use a valid DNS host or single-label wildcard.",
    ],
    [
      [{ ...grant, ports: [{ from: 445, to: 443 }] }],
      "/additions/0/ports/0/to",
      "INVALID_RANGE",
      "The end port must be at least the start port.",
    ],
    [[grant, grant], "/additions/1/id", "INVALID_VALUE", "Grant IDs must be unique."],
  ] as const) {
    assert.throws(
      () => validateSandboxNetworkGrants(invalid),
      (error) => {
        assert.ok(error instanceof ConfigurationValidationError);
        assert.deepEqual(error.error.details, [{ path, code, message }]);
        return true;
      },
    );
  }
});

test("the Driver contract exposes the supported platform capabilities", () => {
  assert.deepEqual(DRIVER_CAPABILITIES, [
    "iam",
    "compute",
    "configuration",
    "service_account",
    "secret",
    "sandbox",
    "plugin",
    "channel",
    "repo",
    "credential_gateway",
    "credential_refresh",
    "credential_proxy",
    "credential_proxy_delivery",
    "token_service",
  ]);
  assert.equal(Object.isFrozen(DRIVER_CAPABILITIES), true);

  for (const capability of DRIVER_CAPABILITIES) {
    assert.equal(isDriverCapability(capability), true);
  }
  for (const unsupported of [
    "gateway",
    "secrets",
    "providers",
    "legacy",
    "repository_credentials",
    "",
    undefined,
  ]) {
    assert.equal(isDriverCapability(unsupported), false);
  }
});

test("Configuration consumer kinds contain only the explicitly supported Agent kind", () => {
  assert.deepEqual(CONFIGURATION_KINDS, ["agent"]);
  assert.equal(Object.isFrozen(CONFIGURATION_KINDS), true);
});

test("Harness execution supports only explicit embedded and dedicated placement", () => {
  assert.deepEqual(HARNESS_EXECUTION_MODES, ["embedded", "dedicated"]);
  assert.equal(Object.isFrozen(HARNESS_EXECUTION_MODES), true);
});

test("Sandbox facets expose only the initial containment surfaces", () => {
  assert.deepEqual(SANDBOX_FACETS, ["networking", "filesystem", "process"]);
  assert.equal(Object.isFrozen(SANDBOX_FACETS), true);

  for (const facet of SANDBOX_FACETS) {
    assert.equal(isSandboxFacet(facet), true);
  }
  for (const unsupported of ["exec", "tool", "workspace", "network", "", undefined]) {
    assert.equal(isSandboxFacet(unsupported), false);
  }
});

test("logging helpers admit one platform-owned native JSON policy", () => {
  assert.deepEqual(LOGGING_LEVELS, ["debug", "info", "warn", "error"]);
  assert.equal(normalizeLoggingLevel(undefined), "info");
  assert.equal(normalizeLoggingLevel("debug"), "debug");
  for (const value of ["trace", "INFO", "", null]) {
    assert.throws(() => normalizeLoggingLevel(value), /debug, info, warn, or error/);
  }

  const draft = {
    logging: {
      level: "debug",
      consoleLevel: "error",
      consoleStyle: "pretty",
      redactSensitive: "off",
      keep: true,
    },
    diagnostics: { otel: { logs: true, traces: true }, retain: "diagnostics" },
    feature: "preserved",
  };
  const admitted = admitLoggingConfiguration(draft, "warn");
  assert.deepEqual(admitted, {
    logging: {
      level: "warn",
      consoleLevel: "warn",
      consoleStyle: "json",
      keep: true,
    },
    diagnostics: { otel: { logs: false, traces: true }, retain: "diagnostics" },
    feature: "preserved",
  });
  assert.deepEqual(draft.logging, {
    level: "debug",
    consoleLevel: "error",
    consoleStyle: "pretty",
    redactSensitive: "off",
    keep: true,
  });
  assert.equal(admittedLoggingLevel(admitted), "warn");

  for (const configuration of [
    {},
    {
      logging: {
        level: "info",
        consoleLevel: "debug",
        consoleStyle: "json",
      },
      diagnostics: { otel: { logs: false } },
    },
    {
      logging: {
        level: "info",
        consoleLevel: "info",
        consoleStyle: "pretty",
      },
      diagnostics: { otel: { logs: false } },
    },
    {
      logging: {
        level: "info",
        consoleLevel: "info",
        consoleStyle: "json",
      },
      diagnostics: { otel: { logs: true } },
    },
    {
      logging: {
        level: "info",
        consoleLevel: "info",
        consoleStyle: "json",
        redactSensitive: "off",
      },
      diagnostics: { otel: { logs: false } },
    },
    {
      logging: {
        level: "info",
        consoleLevel: "info",
        consoleStyle: "json",
        redactSensitive: "tools",
      },
      diagnostics: { otel: { logs: false } },
    },
  ]) {
    assert.throws(() => admittedLoggingLevel(configuration), /admitted|Admitted/);
  }
});

test("the singleton platform resource model keeps Namespace ownership explicit", () => {
  assert.deepEqual(RESOURCE_KINDS, [
    "installation",
    "namespace",
    "configuration",
    "preset",
    "service_account",
    "secret",
    "agent",
    "agent_revision",
    "credential_source",
    "sandbox_policy",
  ]);
  assert.equal(Object.isFrozen(RESOURCE_KINDS), true);

  for (const kind of RESOURCE_KINDS) {
    assert.equal(isResourceKind(kind), true);
  }
  for (const unsupported of ["provider", "driver", "plugin", "gateway", "claw", "", undefined]) {
    assert.equal(isResourceKind(unsupported), false);
  }
});

test("an admitted AgentRevision is a detached and deeply immutable deployment snapshot", () => {
  const toolDefaults: { approval: PluginApprovalMode; reviewer: PluginReviewer } = {
    approval: "all_actions",
    reviewer: "human",
  };
  const harness: {
    -readonly [Key in keyof AgentRevision["harness"]]: AgentRevision["harness"][Key];
  } = {
    id: "codex",
    version: "1.0.0",
    mode: "dedicated",
    overrides: {},
    configuration: {},
  };
  const listTool: { enabled: boolean } = { enabled: true };
  const mutableRevision = {
    id: "revision-a-1",
    namespaceId: "namespace-a",
    agentId: "agent-a",
    revision: 1,
    executionAdmission: { version: 2, mode: "unprotected" },
    backendId: "chatgpt",
    configurationId: "configuration-a",
    configurationKind: "agent",
    configurationGeneration: 1,
    configuration: { model: "gpt-test", temperature: "0", tool: "lookup" },
    gatewayManagedMode: false,
    harness,
    compute: { id: "compute-test", implementation: "deterministic-fake" },
    harnessAuth: {
      method: "codex_pat",
      source: { kind: "service_account", namespaceId: "namespace-a", id: "service-account-a" },
      credential: { kind: "access_token", secretRef: { name: "account-source", key: "token" } },
      backendBinding: {
        backendId: "chatgpt",
        driverId: "accounts",
        workspaceId: "workspace-a",
        credentialIssued: true,
      },
    },
    sandboxDriverId: "sandbox-test",
    plugins: {
      driver: { id: "codex-plugin", implementation: "occ/codex-plugin" },
      plugins: {
        "codex-plugin:github@openai-curated-remote": {
          enabled: true,
          toolDefaults,
          tools: { "repos/list": listTool, "repos/write": { approval: "none" } },
          driverPolicy: { destructiveEnabled: false },
        },
      },
    },
    repositoryCredentials: {
      driver: { id: "repository-credentials", implementation: "repository-test" },
      deadlineWallMs: 1786755600000,
      bindings: [
        {
          repositoryRef: "application",
          profile: "write-profile",
          backendId: "repository-provider",
          grant: {
            providerInstanceId: "provider-instance",
            repositoryId: "repository-identity",
            grantId: "admitted-grant",
          },
        },
      ] satisfies [NonNullable<AgentRevision["repositoryCredentials"]>["bindings"][number]],
    },
    servicePrincipalId: "service-principal-agent-a",
    createdAt: "2026-08-15T00:00:00.000Z",
  } satisfies AgentRevision;

  const admitted = freezeAgentRevision(mutableRevision);
  assert.ok(isServiceAccountHarnessAuth(admitted.harnessAuth));
  assert.ok(admitted.repositoryCredentials?.bindings[0]);
  assert.notEqual(admitted, mutableRevision);
  assert.equal(Object.isFrozen(admitted), true);
  assert.equal(Object.isFrozen(admitted.configuration), true);
  assert.equal(Object.isFrozen(admitted.harness), true);
  assert.equal(Object.isFrozen(admitted.compute), true);
  assert.equal(Object.isFrozen(admitted.harnessAuth), true);
  assert.equal(Object.isFrozen(admitted.harnessAuth.credential.secretRef), true);
  assert.equal(Object.isFrozen(admitted.harnessAuth.backendBinding), true);
  assert.equal(Object.isFrozen(admitted.repositoryCredentials), true);
  assert.equal(Object.isFrozen(admitted.repositoryCredentials.driver), true);
  assert.equal(Object.isFrozen(admitted.repositoryCredentials.bindings), true);
  assert.equal(Object.isFrozen(admitted.repositoryCredentials.bindings[0]), true);
  assert.equal(Object.isFrozen(admitted.repositoryCredentials.bindings[0].grant), true);
  assert.equal(admitted.sandboxDriverId, "sandbox-test");
  assert.equal(admitted.configurationId, "configuration-a");
  assert.equal(admitted.configurationKind, "agent");
  assert.equal(admitted.configurationGeneration, 1);

  mutableRevision.configuration.model = "modified-after-admission";
  mutableRevision.configuration.temperature = "1";
  mutableRevision.configuration.tool = "mutated-tool";
  mutableRevision.harness.version = "changed-after-admission";
  mutableRevision.harness.mode = "embedded";
  mutableRevision.compute.implementation = "changed-after-admission";
  mutableRevision.sandboxDriverId = "changed-after-admission";
  mutableRevision.harnessAuth.credential.secretRef.name = "replacement-source";
  mutableRevision.harnessAuth.backendBinding.workspaceId = "replacement-workspace";
  const draftPlugin = mutableRevision.plugins.plugins["codex-plugin:github@openai-curated-remote"];
  draftPlugin.toolDefaults.approval = "none";
  draftPlugin.toolDefaults.reviewer = "auto";
  draftPlugin.tools["repos/list"].enabled = false;
  draftPlugin.driverPolicy.destructiveEnabled = true;
  // Partial tool policies stay partial in the immutable deployment snapshot.
  const admittedPlugin = admitted.plugins?.plugins["codex-plugin:github@openai-curated-remote"];
  assert.deepEqual(admittedPlugin, {
    enabled: true,
    toolDefaults: { approval: "all_actions", reviewer: "human" },
    tools: { "repos/list": { enabled: true }, "repos/write": { approval: "none" } },
    driverPolicy: { destructiveEnabled: false },
  });
  // Draft mutation must not retarget or extend an already admitted repository grant.
  mutableRevision.repositoryCredentials.driver.id = "replacement-driver";
  mutableRevision.repositoryCredentials.deadlineWallMs += 60_000;
  mutableRevision.repositoryCredentials.bindings[0].profile = "replacement-profile";
  mutableRevision.repositoryCredentials.bindings[0].grant.repositoryId = "replacement-repository";
  mutableRevision.repositoryCredentials.bindings.push({
    ...mutableRevision.repositoryCredentials.bindings[0],
    repositoryRef: "additional-repository",
  });
  assert.equal(admitted.harnessAuth.credential.secretRef.name, "account-source");
  assert.equal(admitted.harnessAuth.backendBinding.workspaceId, "workspace-a");
  assert.equal(admitted.repositoryCredentials.driver.id, "repository-credentials");
  assert.equal(admitted.repositoryCredentials.deadlineWallMs, 1786755600000);
  assert.equal(admitted.repositoryCredentials.bindings.length, 1);
  assert.equal(admitted.repositoryCredentials.bindings[0].profile, "write-profile");
  assert.equal(
    admitted.repositoryCredentials.bindings[0].grant.repositoryId,
    "repository-identity",
  );

  assert.deepEqual(admitted.configuration, {
    model: "gpt-test",
    temperature: "0",
    tool: "lookup",
  });
  assert.deepEqual(admitted.harness, {
    id: "codex",
    version: "1.0.0",
    mode: "dedicated",
    overrides: {},
    configuration: {},
  });
  assert.deepEqual(admitted.compute, {
    id: "compute-test",
    implementation: "deterministic-fake",
  });
  assert.equal(admitted.sandboxDriverId, "sandbox-test");
  // These writes are also refused when attempted by an untyped caller.
  assert.throws(() => {
    // @ts-expect-error Exercise the runtime freeze of the admitted configuration.
    admitted.configuration.model = "unauthorized-revision-mutation";
  }, TypeError);
  assert.throws(() => {
    // @ts-expect-error Exercise the runtime freeze of the Configuration generation.
    admitted.configurationGeneration = 2;
  }, TypeError);
  assert.throws(() => {
    // @ts-expect-error Exercise the runtime freeze of the Harness version.
    admitted.harness.version = "unauthorized-harness-mutation";
  }, TypeError);
  assert.throws(() => {
    // @ts-expect-error Exercise the runtime freeze of the Harness placement.
    admitted.harness.mode = "embedded";
  }, TypeError);
  assert.throws(() => {
    // @ts-expect-error Exercise the runtime freeze of the Compute selection.
    admitted.compute.implementation = "unauthorized-compute-mutation";
  }, TypeError);
  assert.throws(() => {
    // @ts-expect-error Exercise the runtime freeze of the Sandbox Driver selection.
    admitted.sandboxDriverId = "unauthorized-sandbox-mutation";
  }, TypeError);
  const admittedRepository = admitted.repositoryCredentials.bindings[0];
  assert.throws(() => {
    // @ts-expect-error Exercise the runtime freeze of the admitted repository grant.
    admittedRepository.grant.repositoryId = "unauthorized-repository";
  }, TypeError);
  const admittedListTool =
    admitted.plugins?.plugins["codex-plugin:github@openai-curated-remote"]?.tools?.["repos/list"];
  assert.ok(admittedListTool);
  assert.throws(() => {
    // @ts-expect-error Exercise the runtime freeze of a nested tool policy.
    admittedListTool.enabled = false;
  }, TypeError);
});

test("an admitted standalone credential policy cannot be retargeted through its draft", () => {
  const namespaceId = `ns_${randomUUID()}`;
  const sourceId = `cs_${randomUUID()}`;
  const tokenServiceInstanceId = randomUUID();
  const request = {
    binary: "/usr/bin/node",
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "POST", path: "/v1/responses" },
  };
  const binding = {
    bindingRef: "model",
    sourceRef: { kind: "credential_source" as const, namespaceId, id: sourceId },
    consumer: { kind: "model" as const, providerId: "openai" },
    projection: { environment: "OPENAI_API_KEY", presentation: "bearer" as const },
  };
  const revision = {
    id: `rev_${randomUUID()}`,
    namespaceId,
    agentId: `agt_${randomUUID()}`,
    revision: 1,
    executionAdmission: { version: 8, mode: "standalone" },
    backendId: null,
    configurationId: `cfg_${randomUUID()}`,
    configurationKind: "agent",
    configurationGeneration: 1,
    configuration: { agents: { defaults: { model: "codex/gpt-5" } } },
    gatewayManagedMode: true,
    harness: { id: "codex", version: "1.0.0", mode: "dedicated", overrides: {}, configuration: {} },
    compute: { id: "kubernetes", implementation: "kubernetes-local" },
    sandboxDriverId: "openshell",
    harnessAuth: {
      method: "credential_source",
      sourceId,
      tokenServiceInstanceId,
      sourceType: "static",
    },
    credentialSources: [{ sourceId, tokenServiceInstanceId, sourceType: "static" }],
    credentialDeployment: {
      driver: { id: "openshell", implementation: "openshell", configurationId: "a".repeat(64) },
      proxyDriverId: "native-proxy",
      networkAccessPolicy: { allowed: [request] },
      bindings: [binding],
      injectionPolicies: [{ bindingRef: binding.bindingRef, allowedRequests: [request] }],
    },
    servicePrincipalId: "agent-principal",
    createdAt: "2026-11-20T00:00:00.000Z",
  } satisfies AgentRevision;
  const admitted = freezeAgentRevision(revision);
  const policy = admitted.credentialDeployment;
  assert.ok(policy);

  // A Driver callback must not be able to change the validated destination or source through the draft.
  request.host = "other.example.org";
  request.requestPolicy.path = "/other";
  binding.sourceRef.id = `cs_${randomUUID()}`;
  assert.equal(policy.networkAccessPolicy.allowed[0]?.host, "api.openai.com");
  assert.equal(
    policy.injectionPolicies[0]?.allowedRequests[0]?.requestPolicy?.path,
    "/v1/responses",
  );
  assert.equal(policy.bindings[0]?.sourceRef.id, sourceId);
  assert.equal(Object.isFrozen(policy.bindings[0]?.sourceRef), true);
  assert.throws(() => {
    // @ts-expect-error Verify the runtime freeze for an untyped Driver callback.
    policy.bindings[0].sourceRef.id = "replacement";
  }, TypeError);
});

test("only a codex_pat Harness binding names a ServiceAccount source, and only exactly", () => {
  const namespaceId = `ns_${randomUUID()}`;
  const account = {
    kind: "service_account",
    namespaceId,
    id: `sa_${randomUUID()}`,
  } satisfies ServiceAccountReference;
  const secret = {
    kind: "secret",
    namespaceId,
    id: `sec_${randomUUID()}`,
  } satisfies SecretReference;
  const managed = { method: "codex_pat", source: account } as const;
  assert.deepEqual(normalizeHarnessAuthBinding(managed), managed);
  assert.equal(isServiceAccountHarnessAuth(managed), true);
  assert.equal(isSecretHarnessAuth(managed), false);
  for (const binding of [
    { method: "api_key", source: secret },
    { method: "codex_pat", source: secret },
  ] as const) {
    const { method } = binding;
    assert.deepEqual(normalizeHarnessAuthBinding(binding), binding);
    assert.equal(isSecretHarnessAuth(binding), true, method);
    assert.equal(isServiceAccountHarnessAuth(binding), false, method);
  }
  // The predicates read the method and the source kind together.
  for (const method of ["api_key", "oauth"] as const) {
    const binding = { method, source: account };
    // @ts-expect-error Exercise the predicate on an unsupported JavaScript input.
    assert.equal(isServiceAccountHarnessAuth(binding), false, method);
    // @ts-expect-error Exercise the predicate on an unsupported JavaScript input.
    assert.equal(isSecretHarnessAuth(binding), false, method);
  }
  for (const invalid of [
    // A managed account authenticates only through the Codex PAT login.
    { method: "api_key", source: account },
    { method: "oauth", source: account },
    // Browser OAuth now binds a Gateway credential source, never a Secret.
    { method: "oauth", source: secret },
    // The retired managed-account shape.
    { method: "chatgpt_service_account", serviceAccountId: account.id },
    // The account reference is closed and exactly typed.
    { method: "codex_pat", source: { ...account, name: "extra" } },
    { method: "codex_pat", source: { ...account, namespaceId: "default" } },
    { method: "codex_pat", source: { ...account, id: secret.id } },
    { method: "codex_pat", source: { ...account, kind: "secret" } },
  ]) {
    assert.throws(
      () => normalizeHarnessAuthBinding(invalid),
      /one supported exact source binding/,
      JSON.stringify(invalid),
    );
  }
});

registerRuntimeDiagnosticCases();
registerConfigurationCases();
registerDeploymentPolicyCases();
