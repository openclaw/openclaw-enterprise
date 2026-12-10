import { DEDICATED_OPENCLAW_SUPPORT } from "../helpers/sandbox-driver.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { Page, Route } from "playwright";
import type {
  AgentRevision,
  Namespace,
  SandboxFacet,
  HarnessExecutionMode,
} from "../../packages/contracts/src/index.ts";
import { OpenClawController } from "../../packages/occ/src/index.ts";
import defaultCodexPreset from "../../deploy/presets/default-codex.json" with { type: "json" };

import { dedicatedModelDelivery } from "../../apps/controller/src/composition/installation-config.ts";
import { GitHubRepositoryPolicy } from "../../apps/controller/src/drivers/repo/github/policy.ts";
import { validateGitHubRepositoryRegistry } from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import { createConsoleAppFixture, backendFixtures } from "../helpers/console-app.mjs";
import { withNativeAdminGateway } from "../helpers/harness-configuration.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { isRecord, nativeValues, pathRequests } from "./console-agents-browser-helpers.ts";

import type { GitHubRepositoryRegistration } from "../../apps/controller/src/drivers/repo/github/access/registry.ts";

type Fixture = Awaited<ReturnType<typeof createConsoleAppFixture>>;

export const directModelOptions = { modelSources: true, dedicatedModelDelivery };

export function createModelConsoleAppFixture(
  t: TestContext,
  options: Record<string, unknown> = {},
) {
  return createConsoleAppFixture(t, {
    defaultPresets: [defaultCodexPreset],
    ...(options.sandboxDriver === undefined ? directModelOptions : { modelSources: true }),
    ...options,
  });
}
type OriginFixture = Pick<Fixture, "origin">;
type Requests = Parameters<typeof pathRequests>[0];

export const STARTER_CONTROL_UI = {
  enabled: true,
  allowedOrigins: ["http://127.0.0.1:18789", "http://localhost:18789"],
};

// Let the real operation finish, then change only the returned Agent ID. This tests a
// plausible success that cannot settle the selected Agent's Stop or Delete request.
export async function replyWithDifferentAgentId(
  route: Route,
  agentId: string,
  expectedStatus: number,
) {
  const response = await route.fetch();
  assert.equal(response.status(), expectedStatus);
  const body: unknown = await response.json();
  assert.ok(isRecord(body), "expected an object response envelope");
  const { data, meta } = body;
  assert.ok(
    isRecord(data) && typeof data.id === "string" && data.id.length > 0,
    "expected an Agent ID",
  );
  assert.equal(data.id, agentId);
  assert.ok(
    isRecord(meta) && typeof meta.requestId === "string" && meta.requestId.trim().length > 0,
    "expected response request metadata",
  );
  await route.fulfill({
    response,
    json: { ...body, data: { ...data, id: `agt_${randomUUID()}` } },
  });
}

export async function expectNativeAdminHidden(page: Page) {
  assert.equal(await page.locator(".native-admin-access").isVisible(), false);
  assert.equal(
    await page.getByRole("link", { name: "Open Agent UI", exact: true }).isVisible(),
    false,
  );
}

// Unavailable native admin access keeps an "Open Agent UI" button in the Tab order, marked
// aria-disabled and described by its reason, so a keyboard user reaches why it cannot open
// (finding 2714). A natively disabled button takes no focus.
export async function expectNativeAdminUnavailable(page: Page, reason: string) {
  const control = page.getByRole("button", { name: "Open Agent UI", exact: true });
  await control.focus();
  assert.deepEqual(
    await control.evaluate((node) => {
      const document = node.ownerDocument;
      const description = (node.getAttribute("aria-describedby") ?? "")
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
        .filter(Boolean)
        .join(" ");
      return {
        focused: document.activeElement === node,
        ariaDisabled: node.getAttribute("aria-disabled"),
        description,
      };
    }),
    { focused: true, ariaDisabled: "true", description: reason },
  );
  assert.equal(
    await page.getByRole("link", { name: "Open Agent UI", exact: true }).isVisible(),
    false,
  );
}

export function assertRevisionUrl(page: Page, revisionId: string) {
  const url = new URL(page.url());
  assert.equal(url.searchParams.get("revision"), revisionId);
}

export function configurationPostRequests(requests: Requests, namespaceId: string) {
  return pathRequests(requests, "POST", `/namespaces/${namespaceId}/configurations`);
}

export function agentProvisionPostRequests(requests: Requests, namespaceId: string) {
  return pathRequests(requests, "POST", `/namespaces/${namespaceId}/agents/provision`);
}

export async function routeInstallationProvisioning(
  page: Page,
  fixture: OriginFixture,
  executionModes: HarnessExecutionMode[] = ["dedicated"],
) {
  await page.route(`${fixture.origin}/installation`, async (route) => {
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const body: unknown = await response.json();
    assert.ok(isRecord(body) && isRecord(body.data));
    const actual = isRecord(body.data.capabilities) ? body.data.capabilities : {};
    body.data.capabilities = { ...actual, agentProvisioning: { executionModes } };
    await route.fulfill({ response, json: body });
  });
}

// A Sandbox Driver that can provision dedicated OpenClaw. Without one, the Installation does not
// report native worker support and the Console withholds Dedicated OpenClaw (finding 1608).
export function nativeSandboxDriver(
  facets: SandboxFacet[] = ["networking", "filesystem", "process"],
) {
  return {
    id: "console-native-sandbox",
    capability: "sandbox" as const,
    implementation: "console-native",
    supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
    facets,
    async provisionHarness() {
      assert.fail("provisioning admission must leave effects to the worker");
    },
    async cleanup() {},
  };
}

export async function routeInstallationWithoutProvisioning(
  page: Page,
  fixture: OriginFixture,
  capabilities?: Record<string, unknown>,
) {
  await page.route(`${fixture.origin}/installation`, async (route) => {
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const body: unknown = await response.json();
    assert.ok(isRecord(body) && isRecord(body.data));
    const actual = isRecord(body.data.capabilities) ? body.data.capabilities : {};
    const { agentProvisioning: _agentProvisioning, ...withoutProvisioning } = actual;
    body.data.capabilities = capabilities ?? withoutProvisioning;
    await route.fulfill({ response, json: body });
  });
}

/**
 * Another create takes `name` after Create Agent's preflight found it free: the form's next
 * Agent create first creates that Agent, then reaches the real API, which refuses the name with
 * 409. Reuse the submitted configuration and Source so the competing create uses the same
 * selected credential owner and does not alter the custody being tested.
 */
export async function raceAgentName(
  page: Page,
  fixture: Pick<Fixture, "origin" | "request">,
  namespaceId: string,
  name: string,
) {
  const path = `/namespaces/${namespaceId}/agents`;
  const url = `${fixture.origin}${path}`;
  let armed = true;
  const handler = async (route: Route) => {
    if (!armed || route.request().method() !== "POST") {
      await route.fallback();
      return;
    }
    armed = false;
    const body = route.request().postDataJSON();
    assert.ok(isRecord(body));
    const competing = await fixture.request("POST", path, { body: { ...body, name } });
    assert.equal(competing.status, 201);
    await route.continue();
    await page.unroute(url, handler);
  };
  await page.route(url, handler);
}

export function agentPostRequests(requests: Requests, namespaceId: string) {
  return pathRequests(requests, "POST", `/namespaces/${namespaceId}/agents`);
}

export function agentDeleteRequests(requests: Requests, namespaceId: string, agentId: string) {
  return pathRequests(
    requests,
    "DELETE",
    `/namespaces/${namespaceId}/agents/${encodeURIComponent(agentId)}`,
  );
}

export function agentStopRequests(requests: Requests, namespaceId: string, agentId: string) {
  return pathRequests(
    requests,
    "POST",
    `/namespaces/${namespaceId}/agents/${encodeURIComponent(agentId)}/stop`,
  );
}

export function configurationPatchRequests(
  requests: Requests,
  namespaceId: string,
  configurationId: string,
) {
  return pathRequests(
    requests,
    "PATCH",
    `/namespaces/${namespaceId}/configurations/${encodeURIComponent(configurationId)}`,
  );
}

export function nativeAdminComputeDriver(endpoint: string) {
  const driver = createTestKubernetesComputeDriver("console-native-admin-compute");

  return Object.assign(driver, {
    implementation: "test-native-admin-endpoint",
    async ensureNamespace(namespace: Pick<Namespace, "id">) {
      return { namespaceId: namespace.id, namespaceReady: true };
    },
    async deleteNamespace(namespace: Pick<Namespace, "id">) {
      return { namespaceId: namespace.id, namespaceDeleted: true };
    },
    async prepareRevision(revision: Pick<AgentRevision, "namespaceId" | "agentId" | "id">) {
      return {
        namespaceId: revision.namespaceId,
        agentId: revision.agentId,
        revisionId: revision.id,
        ready: true,
      };
    },
    async retireRevision() {},
    getGatewayEndpoint() {
      return endpoint;
    },
    async getGatewayBrowserRequest() {
      const url = new URL(endpoint);
      url.pathname = `/native-browser${url.pathname}`;
      return { endpoint: url.href, subject: "test:native-actor", headers: {} };
    },
  });
}

export const repositoryBackendFixture = Object.freeze({
  id: "console-repositories",
  type: "github",
  configuration: Object.freeze({ registryPath: "/unused/console/repositories.json" }),
  drivers: Object.freeze({ repo: "console-repository-driver" }),
});

export function repositoryFixtureOptions() {
  return { backends: [...backendFixtures, repositoryBackendFixture], repositoryCredentials: true };
}

export async function createRepositoryLaunchFixture(
  t: TestContext,
  buildRepositories: (namespaceId: string) => readonly GitHubRepositoryRegistration[],
  {
    reloadablePolicy = false,
    includeInstallationAccess = false,
  }: { reloadablePolicy?: boolean; includeInstallationAccess?: boolean } = {},
) {
  const fixture = await createConsoleAppFixture(t, {
    defaultPresets: [defaultCodexPreset],
    ...repositoryFixtureOptions(),
    modelSources: true,
    // This fixture selects a plain Dedicated receiver with no Sandbox or Proxy.
    dedicatedModelDelivery: () => "direct",
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Repository launch", { ready: true });
  const installationNamespaceId = includeInstallationAccess ? namespace.id : undefined;
  let currentPolicy = repositoryPolicyDriver(
    buildRepositories(namespace.id),
    installationNamespaceId,
  );
  // Simulate replacing mounted policy between requests while keeping all projection and resolution
  // decisions in the actual GitHub Driver. This does not prove production configuration reload.
  const repoDriver = reloadablePolicy
    ? {
        id: currentPolicy.id,
        capability: currentPolicy.capability,
        implementation: "test-reloadable-github-policy",
        listOptions: (input: Parameters<GitHubRepositoryPolicy["listOptions"]>[0]) =>
          currentPolicy.listOptions(input),
        resolve: (input: Parameters<GitHubRepositoryPolicy["resolve"]>[0]) =>
          currentPolicy.resolve(input),
      }
    : currentPolicy;
  const controller: unknown = fixture.controller;
  assert.ok(controller instanceof OpenClawController);
  controller.registerDriver(repoDriver);
  controller.selectDriver("repo", repoDriver.id);
  return {
    fixture,
    namespace,
    replacePolicy(repositories: readonly GitHubRepositoryRegistration[]) {
      assert.equal(reloadablePolicy, true);
      currentPolicy = repositoryPolicyDriver(repositories, installationNamespaceId);
    },
  };
}

export function repositoryPolicyDriver(
  repositories: readonly GitHubRepositoryRegistration[],
  installationNamespaceId?: string,
) {
  const backend = repositoryBackendFixture;
  const registry = validateGitHubRepositoryRegistry(
    {
      version: 1,
      backendId: backend.id,
      providerInstanceId: "console-repository-provider",
      appId: "123",
      githubInstallationId: "456",
      maximumDurationSeconds: 3600,
      repositories,
      ...(installationNamespaceId === undefined
        ? {}
        : {
            installationAccess: {
              repositoryRef: "test-installation",
              namespaces: [{ namespaceId: installationNamespaceId, accessMode: "installation" }],
            },
          }),
    },
    backend.id,
  );
  return new GitHubRepositoryPolicy(
    {
      driverId: backend.drivers.repo,
      backendId: backend.id,
    },
    registry,
    { sessionDurationSeconds: 600 },
  );
}

export function nativeAdminValues(marker: string, origin: string) {
  return withNativeAdminGateway(nativeValues(marker), origin);
}

// Serve the real native admin status, read as the fixture's administrator, with `fields`
// removed from its data, as an older API that predates them answers. Returns the URL to
// pass to page.unroute.
export async function omitNativeAdminStatusFields(
  page: Page,
  fixture: Pick<Fixture, "origin" | "request">,
  namespaceId: string,
  agentId: string,
  fields: readonly string[],
) {
  const path = `/namespaces/${namespaceId}/agents/${agentId}/native-admin`;
  const url = `${fixture.origin}${path}`;
  await page.route(url, async (route) => {
    const response = await fixture.request("GET", path);
    const body: unknown = response.body;
    assert.ok(isRecord(body) && isRecord(body.data), "native admin status must carry data");
    for (const field of fields) {
      delete body.data[field];
    }
    await route.fulfill({ status: response.status, json: body });
  });
  return url;
}

// Without a caller-permission summary the console keeps controls enabled, so the API's own
// denial is what the reader sees.
export async function withholdPermissionSummary(
  page: Page,
  fixture: OriginFixture,
  namespaceId: string,
  agentId: string,
) {
  await page.route(
    `${fixture.origin}/namespaces/${namespaceId}/agents/${agentId}/permissions`,
    async (route) => {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "DEPENDENCY_UNAVAILABLE", message: "Unavailable." },
          meta: { requestId: "req_test_permissions" },
        }),
      });
    },
  );
}
