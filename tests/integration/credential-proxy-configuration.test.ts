import { DEDICATED_OPENCLAW_SUPPORT } from "../helpers/sandbox-driver.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  assertExecutionAdmission,
  ConfigurationValidationError,
  repositoryGitAuthorization,
  requireConfiguration,
  type DriverCapability,
  type DriverImplementation,
  type ProxyPlan,
  type ProxyRevisionContext,
  type SandboxDriver,
} from "../../packages/contracts/src/index.ts";
import { DriverConfigurationRegistry, InstalledDriver } from "../../packages/occ/src/index.ts";
import { OpenShellGateway } from "../../apps/controller/src/backends/openshell/backend.ts";
import { GitHubRepositoryPolicy } from "../../apps/controller/src/drivers/repo/github/policy.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { openShellExchangeCapabilities } from "../../apps/controller/src/backends/openshell/supervisor-middleware/exchange-capabilities.ts";
import {
  OpenShellLegacyEgressProxyDriver,
  openShellEgressConfiguration,
} from "../../apps/controller/src/drivers/egress-proxy/openshell.ts";
import * as releaseFixture from "../fixtures/driver-packages/protected-execution-driver/index.ts";
import * as repositoryFixture from "../fixtures/driver-packages/protected-execution-driver/repository-git.ts";
import { createExternalSandboxDriver } from "../../apps/controller/src/composition/driver-packages.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";

const sensitive = "SECRET-DO-NOT-LEAK";
const releaseConfiguration = {
  endpoint: "https://127.0.0.1:41001/supervisor/status",
  ca: "validation-only",
};
const invalidReleaseConfigurations = [
  sensitive,
  "http://127.0.0.1:41001/supervisor",
  "https://outside-review.invalid:8443/supervisor",
  "https://localhost:41001/supervisor",
  "https://[::1]:41001/supervisor",
  "https://127.0.0.2:41001/supervisor",
  "https://127.1:41001/supervisor",
  "https://2130706433:41001/supervisor",
  "https://0x7f000001:41001/supervisor",
  "https://127.0.0.1.outside-review.invalid:41001/supervisor",
  `https://${sensitive}@127.0.0.1:41001/supervisor`,
  `https://user:${sensitive}@127.0.0.1:41001/supervisor`,
  `https://:${sensitive}@127.0.0.1:41001/supervisor`,
  "https://@127.0.0.1:41001/supervisor",
  `https://127.0.0.1:${sensitive}@outside-review.invalid:8443/supervisor`,
].map((endpoint) => ({ ...releaseConfiguration, endpoint }));
const repositoryConfiguration = {
  origin: "https://127.0.0.1:41001",
  peerOrigin: "https://127.0.0.1:41002",
  capabilityOrigin: "https://127.0.0.1:41003",
  installationApiOrigin: "https://127.0.0.1:41004",
  certFile: "not-read-during-validation",
  releaseKey: "not-used-during-validation",
};
const invalidRepositoryConfigurations = [
  ...(["origin", "peerOrigin", "capabilityOrigin", "installationApiOrigin"] as const).flatMap(
    (field) =>
      [
        sensitive,
        "",
        "http://127.0.0.1:41005",
        "https://example.invalid",
        "https://localhost:41005",
        "https://127.0.0.1:41005/path",
        "https://127.0.0.1:41005?query",
        "https://127.0.0.1:41005#fragment",
        `https://${sensitive}@127.0.0.1:41005`,
      ].map((origin) => ({ ...repositoryConfiguration, [field]: origin })),
  ),
  { ...repositoryConfiguration, capabilityOrigin: repositoryConfiguration.peerOrigin },
];
const owners: readonly {
  capability: DriverCapability;
  implementation: string;
  definition: DriverImplementation;
  valid: Readonly<Record<string, unknown>>;
  invalid: readonly unknown[];
}[] = [
  {
    capability: "sandbox",
    implementation: "external-release-fixture",
    definition: releaseFixture,
    valid: releaseConfiguration,
    invalid: [null, {}, ...invalidReleaseConfigurations],
  },
  {
    capability: "sandbox",
    implementation: "external-repository-fixture",
    definition: repositoryFixture,
    valid: repositoryConfiguration,
    invalid: [null, {}, ...invalidRepositoryConfigurations],
  },
  {
    capability: "repo",
    implementation: "github",
    definition: GitHubRepositoryPolicy,
    valid: { sessionDurationSeconds: 60 },
    invalid: [
      null,
      {},
      { sessionDurationSeconds: 0 },
      { sessionDurationSeconds: 1.5 },
      { sessionDurationSeconds: Number.MAX_SAFE_INTEGER },
      { sessionDurationSeconds: sensitive },
      { sessionDurationSeconds: 60, [sensitive]: sensitive },
    ],
  },
  {
    capability: "credential_proxy",
    implementation: "openshell",
    definition: OpenShellLegacyEgressProxyDriver,
    valid: {
      middlewareName: "credential-proxy",
      authorityScope: "execution",
      repositoryMiddlewareName: "repository-proxy",
      observedHookPreviewWorkspace: "preview-1",
    },
    invalid: [
      null,
      {},
      { middlewareName: " ", authorityScope: "execution" },
      { middlewareName: "proxy", authorityScope: sensitive },
      { middlewareName: { token: sensitive }, authorityScope: "execution" },
      { middlewareName: "proxy", authorityScope: "execution", repositoryMiddlewareName: 42 },
      {
        middlewareName: "proxy",
        authorityScope: "execution",
        observedHookPreviewWorkspace: "-invalid",
      },
      {
        middlewareName: "proxy",
        authorityScope: "execution",
        observedHookPreviewWorkspace: sensitive,
      },
      { middlewareName: "proxy", authorityScope: "execution", [sensitive]: sensitive },
    ],
  },
];

test("external fixture factories enforce structured validation before any peer or file access", () => {
  for (const configuration of invalidRepositoryConfigurations) {
    assert.throws(
      () =>
        repositoryFixture.createDriver({ id: "fixture", implementation: "fixture", configuration }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(
          error.message,
          "Protected Git fixture requires distinct, exact loopback TLS origins and valid configuration.",
        );
        return true;
      },
    );
  }
  for (const configuration of invalidReleaseConfigurations) {
    const before = { ...releaseFixture.calls };
    const diagnostics = releaseFixture.validateConfiguration(configuration);
    assert.deepEqual(diagnostics, [
      {
        path: "",
        code: "INVALID_VALUE",
        message: "Fixture peer requires a valid TLS configuration.",
      },
    ]);
    assert.ok(!JSON.stringify(diagnostics).includes(sensitive));
    assert.throws(
      () =>
        releaseFixture.createDriver({ id: "fixture", implementation: "fixture", configuration }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, "Fixture peer requires a valid TLS configuration.");
        assert.ok(!String(error).includes(sensitive));
        return true;
      },
    );
    assert.deepEqual(
      releaseFixture.calls,
      { ...before, validate: before.validate + 1 },
      "refusal must precede construction, lifecycle and close effects",
    );
  }
  assert.deepEqual(releaseFixture.validateConfiguration(releaseConfiguration), []);
  const beforeCreate = releaseFixture.calls.create;
  const registration = releaseFixture.createDriver({
    id: "fixture",
    implementation: "fixture",
    configuration: releaseConfiguration,
  });
  assert.equal(releaseFixture.calls.create, beforeCreate + 1);
  assert.ok(registration.capabilities.sandbox);
  registration.close?.();
});

function redactedConfigurationError(error: unknown): boolean {
  assert.ok(error instanceof ConfigurationValidationError);
  assert.ok(error.error.details.length > 0);
  assert.ok(error.error.details.every((detail) => detail.code && detail.message));
  assert.ok(!JSON.stringify(error.error).includes(sensitive));
  assert.ok(!String(error).includes(sensitive));
  return true;
}

for (const owner of owners) {
  test(`${owner.implementation} registers its real structured validator and rejects malformed input safely`, () => {
    const registry = new DriverConfigurationRegistry();
    registry.register({
      capability: owner.capability,
      driverId: "configured-owner",
      implementation: owner.implementation,
      definition: owner.definition,
    });
    const entry = registry.resolve(owner.capability, "configured-owner", "installation", "startup");
    assert.equal(entry.definition, owner.definition);
    assert.deepEqual(owner.definition.validateConfiguration(owner.valid), []);
    assert.deepEqual(entry.contribution.validateConfiguration(owner.valid), []);
    assert.equal(requireConfiguration(entry.contribution, owner.valid), owner.valid);
    for (const input of owner.invalid) {
      assert.throws(
        () => requireConfiguration(entry.contribution, input),
        redactedConfigurationError,
      );
    }
  });
}

test("the external protected factory closes a registration it refuses", async () => {
  const selection = {
    id: "external-protected",
    implementation: "external-release-fixture",
    configuration: releaseConfiguration,
    definition: releaseFixture,
  };
  const { calls } = releaseFixture;
  const closed = calls.close;
  const options = { legacyProxySelected: true, credentialServiceSelected: false };
  const accepted = await createExternalSandboxDriver(releaseFixture, selection, options);
  assert.ok(accepted instanceof InstalledDriver);
  assert.equal(calls.close, closed, "an accepted registration stays open");
  await accepted.close();
  assert.equal(calls.close, closed + 1);

  // A registration missing a capability is closed, and a failing close keeps the refusal.
  let closes = 0;
  const partial = (close: () => void) => ({
    ...releaseFixture,
    createDriver(options: Parameters<typeof releaseFixture.createDriver>[0]) {
      const { capabilities } = releaseFixture.createDriver(options);
      return { capabilities: { sandbox: capabilities.sandbox }, close };
    },
  });
  await assert.rejects(
    createExternalSandboxDriver(
      partial(() => void closes++),
      selection,
      options,
    ),
    { name: "DriverSelectionError" },
  );
  await assert.rejects(
    createExternalSandboxDriver(
      partial(() => {
        closes++;
        throw new Error("close failed");
      }),
      selection,
      options,
    ),
    { name: "DriverSelectionError" },
  );
  assert.equal(closes, 2);
});

test("OpenShell direct construction and policy rendering still enforce configuration validation", () => {
  for (const options of [
    { middlewareName: " ", authorityScope: "execution" },
    { middlewareName: "proxy", authorityScope: sensitive },
    { middlewareName: "proxy", authorityScope: "execution", repositoryMiddlewareName: 42 },
  ]) {
    // Malformed runtime input must fail before selection or route rendering.
    assert.throws(
      () => Reflect.construct(OpenShellLegacyEgressProxyDriver, [options, undefined]),
      redactedConfigurationError,
    );
    assert.throws(
      () => Reflect.apply(openShellEgressConfiguration, undefined, [{ routes: [] }, options]),
      redactedConfigurationError,
    );
  }
});

test("OpenShell discovery and policy use the installed configuration after caller mutation", async (t) => {
  let registration = "installed";
  let gatewayVersion = "0.1.5";
  let executionCapable = true;
  const gatewayClient = new (class extends GrpcOpenShellGatewayClient {
    override async getGatewayInfo() {
      return {
        gateway_version: gatewayVersion,
        extensions: [
          {
            configured_name: registration,
            kind: 4,
            protocol_major: 1,
            ...(executionCapable && {
              required_capabilities: openShellExchangeCapabilities,
              supported_capabilities: openShellExchangeCapabilities,
            }),
          },
        ],
      };
    }
  })({ endpoint: "http://127.0.0.1:1" });
  const sandbox: SandboxDriver = {
    id: "sandbox",
    implementation: "fixture",
    capability: "sandbox",
    supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
    facets: ["networking"],
    harnessResource: () => {
      throw new Error("Discovery must not access a Harness");
    },
    cleanup: async () => {},
  };
  const options = {
    middlewareName: "installed",
    repositoryMiddlewareName: "installed",
    authorityScope: "execution" as const,
    observedHookPreviewWorkspace: "preview-1",
  };
  const proxy = new OpenShellLegacyEgressProxyDriver(options, {
    id: "proxy",
    backend: {
      id: "openshell",
      drivers: {},
      client: new OpenShellGateway({ serviceName: "openshell" }, { gatewayClient }),
    },
    sandbox,
    previewEnforcement: async () => undefined,
  });
  options.middlewareName = "replacement";
  options.repositoryMiddlewareName = "replacement";

  const plan: ProxyPlan = {
    id: "plan",
    generation: 1,
    sandboxDriverId: sandbox.id,
    egressDriverId: proxy.id,
    driver: {
      id: proxy.id,
      implementation: proxy.implementation,
      configurationId: "a".repeat(64),
    },
    execution: {
      installationId: "installation",
      namespaceId: "namespace",
      agentId: "agent",
      revisionId: "revision",
      servicePrincipalId: "principal",
      executionId: "execution",
    },
    routes: [],
  };
  // A zero-route protected admission carries no Git binding or artifact snapshot.
  const createdAt = new Date().toISOString();
  const context: ProxyRevisionContext = {
    namespace: {
      id: plan.execution.namespaceId,
      name: "fixture",
      status: "ready",
      createdAt,
    },
    revision: {
      id: plan.execution.revisionId,
      namespaceId: plan.execution.namespaceId,
      agentId: plan.execution.agentId,
      revision: 1,
      backendId: "openshell",
      configurationId: "fixture-configuration",
      configurationKind: "agent",
      configurationGeneration: 1,
      configuration: createHarnessConfiguration("openclaw", "fixture"),
      gatewayManagedMode: false,
      harness: {
        id: "openclaw",
        version: "2026.9.1",
        mode: "dedicated",
        overrides: {},
        configuration: {},
      },
      compute: { id: "kubernetes", implementation: "kubernetes" },
      sandboxDriverId: sandbox.id,
      harnessAuth: { method: "runtime" },
      servicePrincipalId: plan.execution.servicePrincipalId,
      createdAt,
      executionAdmission: { version: 3, mode: "protected" },
      egressPlan: plan,
    },
    plan,
    signal: t.signal,
  };
  assertExecutionAdmission(context.revision);
  const wiring = await proxy.configureRevision(context);
  assert.deepEqual(wiring.configuration.network_policies, {});
  assert.partialDeepStrictEqual(wiring.configuration.network_middlewares, {
    "oce-egress": { middleware: "installed" },
  });
  assert.equal(
    await repositoryGitAuthorization(proxy.sourceControl, t.signal, "github_installation"),
    "request-hook-observed",
  );
  await assert.rejects(proxy.sourceControl.assertAvailable(t.signal, "repository_git"), {
    code: "REPOSITORY_GIT_SENDER_UNQUALIFIED",
  });
  gatewayVersion = "0.1.6";
  assert.equal(
    await repositoryGitAuthorization(proxy.sourceControl, t.signal, "github_installation"),
    "request-hook-observed",
  );
  gatewayVersion = "0.1.7";
  assert.equal(
    await repositoryGitAuthorization(proxy.sourceControl, t.signal, "github_installation"),
    "request-hook-observed",
  );
  gatewayVersion = "unknown";
  assert.equal(
    await repositoryGitAuthorization(proxy.sourceControl, t.signal, "github_installation"),
    "request-hook-observed",
  );

  registration = "replacement";
  await assert.rejects(proxy.configureRevision(context), { name: "RetryLaterError" });
  await assert.rejects(proxy.sourceControl.assertAvailable(t.signal, "github_installation"), {
    name: "RetryLaterError",
  });

  registration = "installed";
  executionCapable = false;
  await assert.rejects(proxy.sourceControl.assertAvailable(t.signal), {
    name: "CredentialProxyRepositoryOnlyError",
  });
});
