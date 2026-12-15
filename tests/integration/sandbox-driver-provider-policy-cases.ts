import assert from "node:assert/strict";
import { openShellPolicyBaselineDigest } from "../../apps/controller/src/drivers/sandbox/openshell/policy.ts";
import test from "node:test";
import { openShellProviderName } from "../../apps/controller/src/backends/openshell/backend.ts";
import {
  managedMcpInstalls,
  bundledReleases,
  type ManagedMcpInstall,
} from "../../apps/controller/src/drivers/plugin/managed-catalog.ts";
import type {
  OpenShellGatewayClient,
  OpenShellSandboxCreateRequest,
} from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import type { AgentRevision, SandboxNetworkGrant } from "../../packages/contracts/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { storedSandbox } from "./sandbox-driver-gateway-response-fixture.ts";
import { openShellWorkspaceHarnessConfiguration } from "./sandbox-driver-installation-fixture.ts";
import { verifyManagedMcpProjection } from "./sandbox-driver-managed-mcp-rules-cases.ts";
import { ManagedOpenShellSandbox } from "../../apps/controller/src/drivers/sandbox/openshell/managed.ts";
import { backendFor, openShellDriver } from "./sandbox-driver-openshell-fixture.ts";
import { completeSandboxRevision } from "./sandbox-driver-revision-fixture.ts";
import { runtimeSandboxFixture } from "./sandbox-driver-startup-orchestration.ts";
import { workspaceGatewayClient } from "./sandbox-workspace-gateway-fixture.ts";

type PolicyRevision = Omit<AgentRevision, "plugins" | "sandboxPolicy" | "credentialSources"> & {
  -readonly [Key in "plugins" | "sandboxPolicy" | "credentialSources"]?: NonNullable<
    AgentRevision[Key]
  >;
};

function observedRecord(value: unknown, field: string) {
  const record = asRecord(value);
  assert.ok(record, `Expected an object at ${field}.`);
  return record;
}

function observedRecords(value: unknown, field: string) {
  assert.ok(Array.isArray(value), `Expected an array at ${field}.`);
  return value.map((entry: unknown) => observedRecord(entry, field));
}

function observedEndpoints(route: unknown) {
  return observedRecords(observedRecord(route, "network route").endpoints, "endpoints");
}

function observedSlackEndpoint(route: unknown) {
  const [endpoint] = observedEndpoints(route);
  assert.ok(endpoint, "Expected the Slack endpoint in the launch policy.");
  return endpoint;
}

function observedProviders(spec: OpenShellSandboxCreateRequest["spec"]) {
  const { providers } = spec;
  assert.ok(Array.isArray(providers));
  const entries: unknown[] = providers;
  assert.ok(
    entries.every((ref) => typeof ref === "string"),
    "Expected provider refs as strings.",
  );
  return entries;
}

function networkPolicies(policy: Record<string, unknown>) {
  return observedRecord(policy.network_policies, "network_policies");
}

// Model OpenShell's effective wire policy after attaching a Slack provider. The saved
// Sandbox keeps its original uncredentialed launch rule.
function admitSlackProvider(
  routes: Record<string, unknown>,
  ref: string,
  install: ManagedMcpInstall,
) {
  const providerName = "_provider_" + ref.replaceAll("-", "_");
  const endpoint = observedSlackEndpoint(routes["oce-slack-mcp"]);
  endpoint.provider_credentialed = true;
  observedRecord(endpoint.mcp, "mcp")._strict_tool_names = "strict_tool_names";
  routes[providerName] = {
    name: providerName,
    binaries: [{ path: "/usr/local/bin/node" }],
    endpoints: [
      {
        host: "mcp.slack.com",
        port: 443,
        path: "/mcp",
        protocol: "mcp",
        enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
        mcp: { strict_tool_names: true, versions: [...install.mcpVersions] },
        rules: [{ allow: { method: "ping" } }],
        provider_credentialed: true,
      },
    ],
  };
}

export function registerManagedPluginPolicyCases(): void {
  test("OpenShell launch and live updates keep public Git reads scoped to the admitted revision without an App", async () => {
    const client = workspaceGatewayClient();
    const options = openShellWorkspaceHarnessConfiguration();
    const selection = { id: "openshell-sandbox", backend: backendFor(client) };
    const enabled = new ManagedOpenShellSandbox(options, selection);
    const disabled = new ManagedOpenShellSandbox(options, {
      ...selection,
      sandboxNetworkPolicyDefaults: [],
    });
    const {
      context,
      revision: fixture,
      requirements,
    } = runtimeSandboxFixture(enabled, {
      harnessId: "openclaw",
    });
    const { sandboxPolicy: _omitted, ...legacy } = completeSandboxRevision(fixture);
    // Native OpenShell requires one address allowlist per connection. An
    // overlapping wildcard and exact hostname disagree on private answers.
    const wildcard = { id: "parent", host: "*.openai.com", binary: "/**" };
    assert.throws(
      () => enabled.admitNetworkPolicy([{ ...wildcard, ports: [{ from: 443, to: 443 }] }], 1),
      { name: "ConfigurationValidationError" },
    );
    enabled.admitNetworkPolicy([{ ...wildcard, ports: [{ from: 8443, to: 8443 }] }], 1);
    const snapshot = enabled.admitNetworkPolicy([], 1);
    const revision = { ...legacy, sandboxPolicy: snapshot };
    const name = "oce-public-git-reads";
    const launched = () => {
      const [sandbox] = client.sandboxes.values();
      return networkPolicies(observedRecord(sandbox?.spec?.policy, "launch policy"));
    };
    client.createSandbox = async (request) => {
      const sandbox = storedSandbox(request, { resourceVersion: "1", serviceUrls: {} });
      client.sandboxes.set(request.name, sandbox);
      return sandbox;
    };
    await enabled.ensureNamespace(context);
    const workerExecution = () =>
      observedRecord([...client.sandboxes.values()][0]?.spec?.environment, "launch environment")
        .OPENCLAW_NODE_WORKER_EXECUTION;
    await assert.rejects(
      enabled.provisionHarness({ ...context, revision: legacy, requirements }),
      /requires a frozen Sandbox policy/,
    );
    assert.equal(client.sandboxes.size, 0);

    // Only configuration input can omit a selector. Replay must reject malformed
    // snapshots before the Gateway creates a Sandbox or changes the running policy.
    const validRule = observedRecord(snapshot.defaults["model-egress"], "model default");
    const { binaries: _removed, ...missing } = validRule;
    const malformed = [
      null,
      ...[
        missing,
        { ...missing, binaries: null },
        { ...missing, binaries: [] },
        { ...missing, binaries: [{ path: null }] },
        { ...validRule, subject: "agent" },
        { ...missing, binaries: [{ path: "/**", subject: "agent" }] },
      ].map((rule) => ({ "model-egress": rule })),
    ].map((defaults) => ({ ...snapshot, defaults }) as typeof snapshot);
    for (const sandboxPolicy of malformed) {
      await assert.rejects(
        disabled.provisionHarness({
          ...context,
          revision: { ...revision, sandboxPolicy },
          requirements,
        }),
        /Invalid stored OpenShell network policy defaults|staged native credential policy is unsupported/,
      );
      assert.equal(client.sandboxes.size, 0);
    }

    const provision = () => disabled.provisionHarness({ ...context, revision, requirements });
    await provision();
    assert.deepEqual(launched()[name], snapshot.defaults[name]);
    assert.deepEqual(JSON.parse(String(workerExecution() ?? "null")), {
      gitConfigFile: "/usr/local/lib/oce/openshell-public-git.gitconfig",
    });
    const update = { snapshot, expectedProviderVersion: "1", operationId: "update" };
    const writes: Record<string, unknown>[] = [];
    client.updatePolicy = async ({ policy }) => {
      writes.push(policy);
    };
    await assert.rejects(
      disabled.applyNetworkPolicy({ ...context, revision: legacy }, update),
      /requires a frozen Sandbox policy/,
    );
    for (const changed of malformed) {
      await assert.rejects(
        disabled.applyNetworkPolicy({ ...context, revision }, { ...update, snapshot: changed }),
        /Invalid stored OpenShell network policy defaults/,
      );
      assert.equal(writes.length, 0);
    }
    await disabled.applyNetworkPolicy({ ...context, revision }, update);
    assert.deepEqual(networkPolicies(writes[0]!)[name], snapshot.defaults[name]);
  });

  test("OpenShell refuses unstaged HTTP skill account delivery and policy changes on a retained Sandbox", async () => {
    const client = workspaceGatewayClient();
    const driver = openShellDriver(client);
    const {
      context,
      revision: fixture,
      requirements,
    } = runtimeSandboxFixture(driver, {
      harnessId: "openclaw",
    });
    const graph = bundledReleases.find(({ id }) => id === "occ-plugin:microsoft-graph@1.0.1");
    assert.ok(graph);
    const sourceId = "cs_00000000-0000-4000-8000-000000000005";
    const ref = openShellProviderName(sourceId);
    const revision: AgentRevision = {
      ...completeSandboxRevision(fixture),
      plugins: {
        driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
        plugins: {
          [graph.id]: {
            enabled: true,
            releaseSha256: graph.digest,
            driverPolicy: { credentials: { account: sourceId } },
          },
        },
      },
    };
    await driver.ensureNamespace(context);
    await assert.rejects(
      driver.provisionHarness({
        ...context,
        revision,
        requirements: { ...requirements, credentialAttachments: [{ sourceId, ref }] },
      }),
      { code: "SANDBOX_HARNESS_UNSUPPORTED", message: /staged Credential Proxy delivery/ },
    );
    assert.equal(client.providers.size, 0);

    // A retained Provider cannot acquire new network grants, even if the middleware is gone.
    const snapshot = driver.admitNetworkPolicy([], 1, {});
    const middleware: Record<string, unknown> = { "oce-plugin-requests": {} };
    const policy = { network_policies: snapshot.defaults, network_middlewares: middleware };
    client.getSandbox = async ({ name, workspace }) =>
      storedSandbox(
        {
          name,
          workspace,
          labels: {},
          annotations: {
            "openclaw.dev/namespace-id": revision.namespaceId,
            "openclaw.dev/agent-id": revision.agentId,
            "openclaw.dev/revision-id": revision.id,
            "openclaw.dev/managed-policy-baseline-v1": openShellPolicyBaselineDigest(policy),
          },
          spec: {
            providers: [ref],
            policy,
          },
        },
        { resourceVersion: "1" },
      );
    client.updatePolicy = async () => assert.fail("A legacy policy must not be updated.");
    const apply = () =>
      driver.applyNetworkPolicy(
        { ...context, revision },
        { snapshot, expectedProviderVersion: "1", operationId: "legacy-policy-update" },
      );
    await assert.rejects(apply, /retired Plugin request guard/);
    delete middleware["oce-plugin-requests"];
    await assert.rejects(apply, /staged Credential Proxy delivery/);
  });

  test("OpenShell builds managed MCP rules for the declared endpoint and upstream tool name", () => {
    verifyManagedMcpProjection();
  });

  test("OpenShell limits Slack to exact MCP tools and refuses live launch changes after detach", async () => {
    const managedSlackInstall = managedMcpInstalls.find(
      ({ id }) => id === "occ-plugin:slack@1.0.1",
    );
    assert.ok(managedSlackInstall);
    const client = workspaceGatewayClient();
    const driver = openShellDriver(client);
    const {
      context,
      revision: fixture,
      requirements,
    } = runtimeSandboxFixture(driver, {
      harnessId: "openclaw",
    });
    const revision: PolicyRevision = completeSandboxRevision(fixture);
    const sourceId = "cs_00000000-0000-4000-8000-000000000091";
    const ref = openShellProviderName(sourceId);
    const routeName = "oce-slack-mcp";
    const broadGrant: SandboxNetworkGrant = {
      id: "slack-bypass",
      host: "*.slack.com",
      ports: [{ from: 443, to: 443 }],
      binary: "/usr/bin/curl",
    };
    const selection = {
      enabled: true,
      releaseSha256: managedSlackInstall.digest,
      driverPolicy: {
        servers: {
          account: { sourceId, tools: { slack_search_public: {}, slack_search_emojis: {} } },
        },
      },
    };
    revision.plugins = {
      driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
      plugins: { [managedSlackInstall.id]: selection },
    };
    const requestScope = {
      host: "mcp.slack.com",
      port: 443,
      path: "/mcp",
      scopes: ["search:read.public"],
    };
    requirements.credentialAttachments = [{ sourceId, ref, requestScope }];
    requirements.environment.push({ name: "SLACK_MCP_TOKEN", value: "arbitrary-unbound-value" });
    let created: ReturnType<typeof storedSandbox> | undefined;
    const getCreated = () => {
      assert.ok(created, "Expected the gateway to have recorded CreateSandbox.");
      return created;
    };
    let broadenEffective = false;
    const policyUpdates: Parameters<NonNullable<OpenShellGatewayClient["updatePolicy"]>>[0][] = [];
    client.createSandbox = async (request) => {
      created = storedSandbox(
        { ...request, spec: structuredClone(request.spec) },
        {
          serviceUrls: {},
          resourceVersion: "1",
        },
      );
      return created;
    };
    client.getSandbox = async () => created;
    client.updatePolicy = async (request) => {
      policyUpdates.push(request);
    };
    client.getSandboxConfig = async (workspace) => {
      const policy = observedRecord(structuredClone(getCreated().spec.policy), "policy");
      const routes = networkPolicies(policy);
      admitSlackProvider(routes, ref, managedSlackInstall);
      if (broadenEffective) {
        routes.unexpected = { endpoints: [{ host: "mcp.slack.com", port: 443 }] };
      }
      return {
        workspace,
        policy_source: 1,
        configuration_admitted: true,
        policy_validation_failure_mode: "fail_closed",
        policy,
      };
    };
    const provision = () => driver.provisionHarness({ ...context, revision, requirements });
    await driver.ensureNamespace(context);
    revision.sandboxPolicy = driver.admitNetworkPolicy([broadGrant], 1, {});
    await assert.rejects(provision, /overlaps the credentialed managed MCP endpoint/);
    assert.equal(created, undefined);
    revision.sandboxPolicy = driver.admitNetworkPolicy([], 2, {});
    const plugins = revision.plugins;
    delete revision.plugins;
    await provision();
    const { spec: unbound } = getCreated();
    const unboundNetworks = networkPolicies(observedRecord(unbound.policy, "policy"));
    assert.deepEqual(observedSlackEndpoint(unboundNetworks[routeName]).rules, [
      { allow: { method: "ping" } },
    ]);
    assert.ok(observedProviders(unbound).includes(ref));
    created = undefined;
    revision.plugins = plugins;
    revision.credentialSources = [
      { sourceId, credentialGatewayId: "openshell-credentials", sourceType: "bearer-token" },
    ];
    requestScope.port = 8443;
    await assert.rejects(
      provision,
      /requires its reviewed OpenShell provider and an isolated endpoint/,
    );
    assert.equal(created, undefined);
    requestScope.port = 443;
    await provision();
    const { spec } = getCreated();
    const policy = observedRecord(spec.policy, "policy");
    const route = networkPolicies(policy)[routeName];
    const slackEndpoint = observedSlackEndpoint(route);
    assert.equal(slackEndpoint.protocol, "mcp");
    assert.deepEqual(slackEndpoint.ports, [443]);
    assert.deepEqual(slackEndpoint.rules, [
      { allow: { method: "ping" } },
      { allow: { method: "initialize" } },
      { allow: { method: "notifications/initialized" } },
      { allow: { method: "tools/list" } },
      { allow: { method: "tools/call", params: { name: { glob: "slack_search_public" } } } },
      { allow: { method: "tools/call", params: { name: { glob: "slack_search_emojis" } } } },
    ]);
    assert.equal(observedRecord(spec.environment, "environment").SLACK_MCP_TOKEN, undefined);
    assert.equal(policy.network_middlewares, undefined);

    const snapshot = driver.admitNetworkPolicy([broadGrant], 3, {});
    await assert.rejects(
      () =>
        driver.applyNetworkPolicy(
          { ...context, revision },
          { snapshot, expectedProviderVersion: "1", operationId: "slack-policy-update" },
        ),
      /overlaps the credentialed managed MCP endpoint/,
    );
    assert.equal(policyUpdates.length, 0);
    const unrelated = driver.admitNetworkPolicy(
      [{ ...broadGrant, host: "docs.example.test" }],
      3,
      {},
    );
    await driver.applyNetworkPolicy(
      { ...context, revision },
      { snapshot: unrelated, expectedProviderVersion: "1", operationId: "unrelated-policy-update" },
    );
    assert.equal(policyUpdates.length, 1);
    const [update] = policyUpdates;
    assert.ok(update);
    assert.equal(update.requestId, "unrelated-policy-update");
    assert.equal(update.expectedResourceVersion, "1");
    assert.deepEqual(networkPolicies(update.policy)[routeName], route);
    broadenEffective = true;
    await assert.rejects(provision, /overlaps the credentialed managed MCP endpoint/);
    broadenEffective = false;

    // A detach does not authorize rewriting a running Sandbox's launch policy.
    requirements.credentialAttachments = [];
    const standing = getCreated();
    created = {
      ...standing,
      spec: {
        ...standing.spec,
        providers: observedProviders(standing.spec).filter((name) => name !== ref),
      },
    };
    await assert.rejects(provision, /Stop the previous managed workload/);
    assert.deepEqual(getCreated().spec.policy, standing.spec.policy);
  });
}
