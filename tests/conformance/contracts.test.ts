import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fragmentedNetworkPolicy } from "../helpers/sandbox-network-capacity.ts";

import {
  DIRECT_CREDENTIAL_ENVIRONMENT_MAX_LENGTH,
  DIRECT_CREDENTIAL_ENVIRONMENT_PATTERN,
  STANDARD_HTTP_METHODS,
  inferenceKeyDestination,
  inferenceTemplateDestination,
  isAllowedDirectCredentialEnvironment,
  isStandardHttpMethod,
  modelProviderRequestApproved,
  normalizeConnectionDestinations,
  normalizeInferenceBaseUrl,
  connectionValuesChanged,
  validateConnectionTemplateDestinations,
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
  isServiceAccountHarnessAuth,
  isResourceKind,
  isSandboxFacet,
  normalizeHarnessAuthBinding,
  normalizeLoggingLevel,
  ConfigurationValidationError,
  ConnectionTemplateValidationError,
  requireConfiguration,
  SandboxNetworkPolicyConfiguration,
  sandboxNetworkGrantsWithinCeiling,
  createSandboxNetworkGrantChecker,
  derivePublicOnlyAdditions,
  intersectPorts,
  sandboxNetworkAuthorityRetained,
  splitSandboxNetworkAdditions,
  validatePublicOnlyAdditions,
  validateSandboxNetworkGrants,
  type AgentRevision,
  type PluginApprovalMode,
  type PluginReviewer,
  type ServiceAccountReference,
  type SandboxNetworkGrant,
} from "../../packages/contracts/src/index.ts";
import { intersectCredentialRequests } from "../../packages/contracts/src/deployment-request-match.ts";
import { registerDeploymentPolicyCases } from "./contracts-deployment-policy-cases.ts";
import { registerConfigurationCases } from "./contracts-configuration-cases.ts";
import { registerRuntimeDiagnosticCases } from "./contracts-runtime-diagnostic-cases.ts";

test("revision decoding rejects retargeted or expanded imported release pins", () => {
  const digest = "a".repeat(64);
  const pluginId = "occ-plugin:reports@unversioned";
  const selected = {
    driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
    plugins: { [pluginId]: { enabled: true } },
  };
  const server = { name: "reports", url: "https://reports.example.org/mcp" };
  const pin = { id: pluginId, name: "reports", digest, skills: [], mcpServers: [server] };
  const withPin = (record: unknown) => ({ ...selected, importedReleases: { [pluginId]: record } });
  assert.ok(validPluginRevisionState(withPin(pin)));

  // A persisted revision must still point at the release selected on admission.
  assert.equal(validPluginRevisionState(withPin({ ...pin, name: "other" })), false);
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

test("Static Templates canonicalize and version every approved HTTP destination", () => {
  const destinations = normalizeConnectionDestinations(
    [
      { host: "service.example.org", port: 8443, path: "/reports/**", methods: ["GET"] },
      { host: "10.77.43.42", port: 443, path: "/v1/responses", methods: ["POST"] },
      { host: "SERVICE.EXAMPLE.ORG", port: 8443, path: "/reports/**", methods: ["GET"] },
    ],
    "static",
  );
  assert.deepEqual(destinations, [
    { host: "10.77.43.42", port: 443, path: "/v1/responses", methods: ["POST"] },
    { host: "service.example.org", port: 8443, path: "/reports/**", methods: ["GET"] },
  ]);
  const template = { mode: "static" as const, destinations };
  assert.equal(
    connectionValuesChanged(template, {
      ...template,
      destinations: normalizeConnectionDestinations([...destinations].reverse(), "static"),
    }),
    false,
  );
  for (const change of [
    { host: "other.example.org" },
    { port: 8444 },
    { path: "/other" },
    { methods: ["PUT"] },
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
    () =>
      normalizeConnectionDestinations([{ ...destinations[0]!, host: "010.77.43.42" }], "static"),
    ConnectionTemplateValidationError,
  );
  assert.throws(
    () => normalizeConnectionDestinations([{ ...destinations[0]!, methods: ["post"] }], "static"),
    ConnectionTemplateValidationError,
  );
  // The database refuses "{" in a destination path, so the field check must refuse it first.
  assert.throws(
    () =>
      normalizeConnectionDestinations(
        [{ ...destinations[0]!, path: "/v1/items/{number}" }],
        "static",
      ),
    ConnectionTemplateValidationError,
  );
  assert.equal(
    normalizeConnectionDestinations([{ ...destinations[0]!, methods: ["M-SEARCH"] }], "static")[0]
      ?.methods?.[0],
    "M-SEARCH",
  );
});

test("direct credential environment validation enforces format and strict reserved-name denylist", () => {
  assert.equal(DIRECT_CREDENTIAL_ENVIRONMENT_PATTERN.source, "^[A-Z][A-Z0-9_]*$");
  assert.equal(DIRECT_CREDENTIAL_ENVIRONMENT_MAX_LENGTH, 128);

  for (const allowed of [
    "REST_API_TOKEN",
    "LINEAR_TOKEN_2",
    "ACME_API_KEY",
    "A",
    "A".repeat(128),
  ]) {
    assert.equal(isAllowedDirectCredentialEnvironment(allowed), true, allowed);
  }

  for (const disallowed of [
    // Format and length violations
    "",
    "A".repeat(129),
    "rest_api_token",
    "Rest_Api_Token",
    "_LEADING_UNDERSCORE",
    "1LEADING_DIGIT",
    "HAS-DASH",
    "HAS SPACE",
    // Secret binding reserved names and prefixes
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "ENV",
    "BASH_ENV",
    "IFS",
    "TMPDIR",
    "TMP",
    "TEMP",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "LOG_FORMAT",
    "RUST_LOG",
    "KUBECONFIG",
    "OPENCLAW_HOME",
    "OPENCLAW_NODE_WORKER_EXECUTION",
    "CODEX_HOME",
    "OCC_TOKEN",
    "KUBERNETES_SERVICE_HOST",
    "APP_SERVER_URL",
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "DYLD_INSERT_LIBRARIES",
    "PYTHONPATH",
    "SSL_CERT_FILE",
    "TLS_CERT",
    "NPM_TOKEN",
    "PNPM_HOME",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "OCE_MODEL_API_KEY",
    // OpenClaw host-environment blocked keys, prefixes, and patterns
    "CURL_HOME",
    "AWS_ACCESS_KEY_ID",
    "DATABASE_URL",
    "GITLAB_TOKEN",
    "PERL5LIB",
    "RUBYOPT",
    "JAVA_TOOL_OPTIONS",
    "DOCKER_HOST",
    "XDG_CONFIG_HOME",
    "BASH_FUNC_MYFN",
    "TF_VAR_SECRET",
    "CARGO_REGISTRIES_CRATES_IO_TOKEN",
    "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER",
    "CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_RUNNER",
    // Driver and runtime owned names and prefixes
    "OCE_DIRECT_API_0",
    "OCE_SANDBOX_MODE",
    "CREDSD_SOCKET",
    "GIT_AUTHOR_NAME",
    "GIT_CONFIG_GLOBAL",
    "GH_HOST",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "EXPERIMENTAL_LINUX_SUPPORT",
    "APP_TOKEN_SHA",
  ]) {
    assert.equal(isAllowedDirectCredentialEnvironment(disallowed), false, disallowed);
  }
});

test("manual OAuth connection templates validate optional methods, canonical paths, and version bumps", () => {
  assert.deepEqual(STANDARD_HTTP_METHODS, ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
  for (const method of STANDARD_HTTP_METHODS) {
    assert.equal(isStandardHttpMethod(method), true, method);
  }
  for (const bad of ["*", "get", "OPTIONS", "TRACE", "CONNECT", "", null, 42]) {
    assert.equal(isStandardHttpMethod(bad), false, String(bad));
  }

  // Normalization deduplicates and orders methods deterministically, preserving omitted methods.
  const normalized = normalizeConnectionDestinations([
    { host: "API.EXAMPLE.ORG", port: 443, path: "/v1/**", methods: ["POST", "GET", "POST"] },
    { host: "api.example.org", port: 443, path: "/v2/**" },
    { host: "api.example.org", port: 443, path: "/v1/**", methods: ["GET", "POST"] },
  ]);
  assert.deepEqual(normalized, [
    { host: "api.example.org", port: 443, path: "/v1/**", methods: ["GET", "POST"] },
    { host: "api.example.org", port: 443, path: "/v2/**" },
  ]);
  assert.equal("methods" in normalized[1]!, false);

  // Valid canonical paths including root subtree and UTF-8 / space escapes pass when methods are present.
  assert.deepEqual(
    normalizeConnectionDestinations([
      { host: "api.example.org", path: "/**", methods: ["GET"] },
      { host: "api.example.org", path: "/v1/caf%C3%A9/a%20b", methods: ["HEAD"] },
    ]),
    [
      { host: "api.example.org", port: 443, path: "/**", methods: ["GET"] },
      { host: "api.example.org", port: 443, path: "/v1/caf%C3%A9/a%20b", methods: ["HEAD"] },
    ],
  );

  // Invalid methods, invalid paths with methods, conflicting duplicate endpoints, and mcp_discovery methods fail.
  for (const invalidRows of [
    [{ host: "api.example.org", path: "/v1/**", methods: [] }],
    [{ host: "api.example.org", path: "/v1/**", methods: ["*"] }],
    [{ host: "api.example.org", path: "/v1/**", methods: ["GET", "OPTIONS"] }],
    [{ host: "api.example.org", path: "/v1/**", methods: ["get"] }],
    [{ host: "api.example.org", path: "/v1/../admin", methods: ["GET"] }],
    [{ host: "api.example.org", path: "/v1/./items", methods: ["GET"] }],
    [{ host: "api.example.org", path: "/v1/items?all=1", methods: ["GET"] }],
    [{ host: "api.example.org", path: "/v1/items;all", methods: ["GET"] }],
    [{ host: "api.example.org", path: "/v1//items", methods: ["GET"] }],
    [{ host: "api.example.org", path: "/v1/*/items", methods: ["GET"] }],
    [{ host: "api.example.org", path: "/v1/items/{number}", methods: ["GET"] }],
    [{ host: "api.example.org", path: "/v1/%2f/items", methods: ["GET"] }],
    [{ host: "api.example.org", path: "/v1/%ZZ", methods: ["GET"] }],
    [{ host: "api.example.org", path: "/v1/%C3%28", methods: ["GET"] }],
    [
      { host: "api.example.org", path: "/v1/**", methods: ["GET"] },
      { host: "api.example.org", path: "/v1/**", methods: ["POST"] },
    ],
    [
      { host: "api.example.org", path: "/v1/**" },
      { host: "api.example.org", path: "/v1/**", methods: ["GET"] },
    ],
  ]) {
    assert.throws(
      () => normalizeConnectionDestinations(invalidRows),
      ConnectionTemplateValidationError,
      JSON.stringify(invalidRows),
    );
  }

  // mcp_discovery explicitly refuses methods.
  assert.throws(
    () =>
      normalizeConnectionDestinations(
        [{ host: "mcp.example.org", port: 443, path: "/mcp", methods: ["POST"] }],
        "mcp_discovery",
      ),
    ConnectionTemplateValidationError,
  );
  const baseManual = {
    mode: "oauth" as const,
    oauthMetadata: {
      setup: "manual" as const,
      issuer: "https://auth.example.org",
      authorizationUrl: "https://auth.example.org/authorize",
      tokenUrl: "https://auth.example.org/token",
      scopes: ["read"],
      authorizationParameters: {},
      useSharedCallback: false,
      configured: true,
    },
    destinations: [{ host: "api.example.org", port: 443, path: "/v1/**" }],
  };
  assert.throws(
    () =>
      validateConnectionTemplateDestinations({
        ...baseManual,
        oauthMetadata: { ...baseManual.oauthMetadata, setup: "mcp_discovery" },
        destinations: [{ host: "mcp.example.org", port: 443, path: "/mcp", methods: ["POST"] }],
      }),
    ConnectionTemplateValidationError,
  );
  // Non-canonical method order is rejected by validateConnectionTemplateDestinations.
  assert.throws(
    () =>
      validateConnectionTemplateDestinations({
        ...baseManual,
        destinations: [
          { host: "api.example.org", port: 443, path: "/v1/**", methods: ["POST", "GET"] },
        ],
      }),
    ConnectionTemplateValidationError,
  );
  assert.doesNotThrow(() =>
    validateConnectionTemplateDestinations({
      ...baseManual,
      destinations: [
        { host: "api.example.org", port: 443, path: "/v1/**", methods: ["GET", "POST"] },
      ],
    }),
  );

  // Adding, editing, or removing methods bumps the immutable Template version.
  const withGet = {
    ...baseManual,
    destinations: [
      { host: "api.example.org", port: 443, path: "/v1/**", methods: ["GET" as const] },
    ],
  };
  const withGetPost = {
    ...baseManual,
    destinations: [
      {
        host: "api.example.org",
        port: 443,
        path: "/v1/**",
        methods: ["GET" as const, "POST" as const],
      },
    ],
  };
  assert.equal(connectionValuesChanged(baseManual, withGet), true);
  assert.equal(connectionValuesChanged(withGet, withGetPost), true);
  assert.equal(connectionValuesChanged(withGetPost, baseManual), true);
  assert.equal(connectionValuesChanged(withGetPost, structuredClone(withGetPost)), false);

  // intersectCredentialRequests honors destination.methods when present.
  const reviewed = [
    {
      binary: "/usr/bin/curl",
      host: "api.example.org",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http" as const, method: "GET", path: "/v1/items" },
    },
    {
      binary: "/usr/bin/curl",
      host: "api.example.org",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http" as const, method: "DELETE", path: "/v1/items" },
    },
  ];
  assert.deepEqual(intersectCredentialRequests(reviewed, withGet.destinations), [reviewed[0]]);
  // A method-limited destination keeps only HTTP rules with a listed method: a rule
  // without a request policy or an MCP rule gets nothing, though both fit an unlimited row.
  const unlimited = [{ host: "api.example.org", port: 443, path: "/**" }];
  const getOnly = [{ ...unlimited[0]!, methods: ["GET" as const] }];
  const transportOnly = {
    binary: "/usr/bin/curl",
    host: "api.example.org",
    ports: [{ from: 443, to: 443 }],
  };
  const mcp = {
    ...transportOnly,
    requestPolicy: { type: "mcp" as const, method: "tools/call", path: "/v1/mcp" },
  };
  for (const rule of [transportOnly, mcp]) {
    assert.deepEqual(intersectCredentialRequests([rule], getOnly), []);
    assert.deepEqual(intersectCredentialRequests([rule], unlimited), [rule]);
  }
});

test("a provider request must match a static template's approved method and destination", () => {
  const provider = { baseUrl: "https://10.77.43.42/v1", protocol: "openai-responses" as const };
  const request = inferenceTemplateDestination(provider.baseUrl, provider.protocol);
  const template = { mode: "static" as const, destinations: [request] };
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
      destinations: [{ ...request, methods: ["GET"] }],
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
  // An addition or a ceiling entry may name a glob. Coverage compares the text: a glob in the
  // ceiling delegates only that same glob, never the executables it would match.
  for (const binary of ["/**", "/usr/bin/*"]) {
    const glob = { ...grant, binary };
    assert.doesNotThrow(() => validateSandboxNetworkGrants([glob]), binary);
    assert.equal(sandboxNetworkGrantsWithinCeiling([glob], [glob]), true, binary);
    assert.equal(sandboxNetworkGrantsWithinCeiling([grant], [glob]), false, binary);
    assert.equal(sandboxNetworkGrantsWithinCeiling([glob], ceiling), false, binary);
  }
  // Only an editor's input can omit the selector. A stored grant or ceiling cannot.
  const { binary: _executable, ...omitted } = grant;
  const input = (addition: unknown) =>
    requireConfiguration(SandboxNetworkPolicyConfiguration, { additions: [addition] });
  assert.doesNotThrow(() => input(omitted));
  assert.throws(
    () => validateSandboxNetworkGrants([omitted], "/rules"),
    ConfigurationValidationError,
  );
  for (const invalid of [
    { ...grant, binary: null },
    { ...grant, binary: "/usr/bin/\x7f" },
    { ...grant, subject: "agent" },
    { ...omitted, subject: "agent" },
  ]) {
    assert.throws(() => input(invalid), ConfigurationValidationError);
  }
  // A dotted IP is never a DNS label pattern, even when every label matches.
  const literal = { ...grant, host: "10.22.33.44" };
  assert.doesNotThrow(() => validateSandboxNetworkGrants([literal]));
  assert.equal(sandboxNetworkGrantsWithinCeiling([literal], [literal]), true);
  for (const host of ["*.*.*.*", "*.22.33.44", "10.22.33.45"]) {
    assert.equal(sandboxNetworkGrantsWithinCeiling([literal], [{ ...grant, host }]), false);
  }
  for (const host of ["010.22.33.44", "10.22", "0x0a.0x16.0x21.0x2c"]) {
    assert.throws(
      () => validateSandboxNetworkGrants([{ ...grant, host }]),
      ConfigurationValidationError,
    );
  }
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
      "Use a valid DNS hostname pattern supported by the selected Sandbox Driver.",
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

test("a wildcard ceiling limits exact additions to public addresses on the delegated ports", () => {
  const range = (from: number, to = from) => ({ from, to });
  const addition = {
    id: "reports",
    binary: "/**",
    host: "reports.example.org",
    ports: [range(8082, 8085), range(8080, 8082), range(443)],
  };
  const wildcard = { ...addition, id: "public", host: "report*.example.org" };
  const exact = { ...addition, id: "private", ports: [range(8081), range(8082, 8083)] };
  const curl = { ...addition, id: "curl", binary: "/usr/bin/curl" };
  const ceiling = [wildcard, exact, curl];
  const additions = [addition];
  const frozen = { additions, publicOnlyAdditions: derivePublicOnlyAdditions(additions, ceiling) };
  const restricted = [range(443), range(8080), range(8084, 8085)];
  assert.deepEqual(frozen.publicOnlyAdditions, [{ id: "reports", ports: restricted }]);
  assert.deepEqual(splitSandboxNetworkAdditions(frozen), [
    { ...addition, ports: [range(8081, 8083)], publicOnly: false },
    { ...addition, ports: restricted, publicOnly: true },
  ]);
  // Credential admission removed 443 from the transport. Only overlapping surviving ports remain.
  assert.deepEqual(intersectPorts(restricted, [range(8080, 8084)]), [range(8080), range(8084)]);
  assert.deepEqual(intersectPorts([range(443)], [range(8443)]), []);
  // Duplicate ranges in either input must not multiply the resulting grants.
  const repeated = Array.from({ length: 512 }, () => range(80, 443));
  const overlap = intersectPorts(repeated, [...repeated, range(1000)]);
  assert.equal(overlap.length, 1);
  assert.deepEqual(overlap[0], range(80, 443));

  // A narrower ceiling cannot authorize the frozen private part. A broader one
  // permits recovery but cannot turn the frozen public part into private access.
  assert.equal(sandboxNetworkAuthorityRetained(frozen, [wildcard]), false);
  assert.equal(sandboxNetworkAuthorityRetained(frozen, [wildcard, exact]), true);
  assert.equal(sandboxNetworkAuthorityRetained(frozen, [addition]), true);
  assert.deepEqual(frozen.publicOnlyAdditions, [{ id: "reports", ports: restricted }]);
  assert.equal(sandboxNetworkAuthorityRetained({ additions }, [wildcard]), false);
  assert.equal(sandboxNetworkAuthorityRetained({ additions: [wildcard] }, [wildcard]), true);
  assert.equal(sandboxNetworkAuthorityRetained({ additions: [wildcard] }, [addition]), false);

  // Sixteen exact exceptions can split one legal range into seventeen public intervals.
  const span = { ...addition, ports: [range(8000, 8032)] };
  const alternate = Array.from({ length: 16 }, (_, i) => range(8001 + 2 * i));
  const fragmented = {
    additions: [span],
    publicOnlyAdditions: derivePublicOnlyAdditions(
      [span],
      [
        { ...wildcard, ports: span.ports },
        { ...exact, ports: alternate },
      ],
    ),
  };
  assert.deepEqual(
    splitSandboxNetworkAdditions(fragmented).map((part) => part.ports),
    [alternate, Array.from({ length: 17 }, (_, i) => range(8000 + 2 * i))],
  );
  // The limit applies across the whole snapshot. Use just one extra interval,
  // keeping the pre-fix allocation small enough to run under the ordinary test budget.
  const capacity = fragmentedNetworkPolicy();
  const full = capacity.additions.slice(0, 512);
  const atLimit = derivePublicOnlyAdditions(full, capacity.ceiling);
  assert.ok(atLimit);
  assert.equal(
    atLimit.reduce((count, part) => count + part.ports.length, 0),
    262_144,
  );
  const last = { id: "extra", ports: [range(1)] };
  const excess = [...full, { ...capacity.grant, ...last }];
  assert.throws(
    () => derivePublicOnlyAdditions(excess, capacity.ceiling),
    /262144 public-only port ranges/,
  );
  assert.throws(
    () =>
      validatePublicOnlyAdditions({ additions: excess, publicOnlyAdditions: [...atLimit, last] }),
    /262144 public-only port ranges/,
  );

  const part = { id: "reports", ports: [range(8080)] };
  for (const publicOnlyAdditions of [
    [],
    [part, part],
    [{ ...part, id: "missing" }],
    [{ ...part, ports: [] }],
    [{ ...part, ports: [range(8079, 8080)] }],
    [{ ...part, ports: [range(443, 8080)] }],
    [{ ...part, ports: [range(8081), range(8080)] }],
    [{ ...part, ports: [range(8081), range(8082)] }],
    [{ ...part, ports: [range(8081, 8083), range(8082)] }],
    [{ ...part, host: "other.example.org" }],
  ]) {
    assert.throws(
      () => validatePublicOnlyAdditions({ additions, publicOnlyAdditions }),
      /public-only/,
    );
  }
  for (const host of ["*.example.org", "10.57.0.2"]) {
    assert.throws(
      () =>
        splitSandboxNetworkAdditions({
          additions: [{ ...addition, host }],
          publicOnlyAdditions: [part],
        }),
      /public-only/,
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
    "platform",
    "repo",
    "credential_proxy",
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
    "credential_gateway",
    "credential_refresh",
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
    "agent",
    "agent_revision",
    "credential_source",
    "sandbox_policy",
  ]);
  assert.equal(Object.isFrozen(RESOURCE_KINDS), true);

  for (const kind of RESOURCE_KINDS) {
    assert.equal(isResourceKind(kind), true);
  }
  for (const unsupported of [
    "secret",
    "provider",
    "driver",
    "plugin",
    "gateway",
    "claw",
    "",
    undefined,
  ]) {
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
    development: true,
    revision: 1,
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

test("an admitted staged credential policy cannot be retargeted through its draft", () => {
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
    projection: { environment: "OPENAI_API_KEY" },
    injectionPolicy: {
      allowedRequests: [{ ...request, presentation: { header: "authorization" } }],
    },
  };
  const revision = {
    id: `rev_${randomUUID()}`,
    namespaceId,
    agentId: `agt_${randomUUID()}`,
    development: true,
    revision: 1,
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
    },
    credentialSources: [{ sourceId, tokenServiceInstanceId, sourceType: "static" }],
    credentialDeployment: {
      driver: { id: "openshell", implementation: "openshell", configurationId: "a".repeat(64) },
      proxyDriverId: "native-proxy",
      networkAccessPolicy: { allowed: [request] },
      bindings: [binding],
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
    policy.bindings[0]?.injectionPolicy.allowedRequests[0]?.requestPolicy?.path,
    "/v1/responses",
  );
  assert.equal(policy.bindings[0]?.sourceRef.id, sourceId);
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
  };
  const managed = { method: "codex_pat", source: account } as const;
  assert.deepEqual(normalizeHarnessAuthBinding(managed), managed);
  assert.equal(isServiceAccountHarnessAuth(managed), true);
  for (const method of ["api_key", "oauth"] as const) {
    const binding = { method, source: account };
    // @ts-expect-error Exercise the predicate on an unsupported JavaScript input.
    assert.equal(isServiceAccountHarnessAuth(binding), false, method);
  }
  for (const invalid of [
    // A managed account authenticates only through the Codex PAT login.
    { method: "api_key", source: account },
    { method: "oauth", source: account },
    // Only a Credential Source can supply a model key or token.
    { method: "api_key", source: secret },
    { method: "codex_pat", source: secret },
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
