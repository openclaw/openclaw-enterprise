import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import type { APIResponse, Locator, Page } from "playwright";
import type { createFastifyApp } from "../../apps/controller/src/index.ts";
import test, { type TestContext } from "node:test";
import { InstalledDriver, type PlatformStateStore } from "../../packages/occ/src/index.ts";
import {
  AgentResponse,
  IAMRoleListResponse,
  CredentialSourceSchema,
  PresetResponse,
  type CredentialSourceWire,
} from "../../packages/contracts/src/api/resources.ts";
import { Check } from "typebox/value";
import { OpenShellGateway } from "../../apps/controller/src/backends/openshell/backend.ts";
import { sandboxNamespaceLifecycleBinding } from "../../apps/controller/src/composition/namespace-lifecycle.ts";
import { dedicatedModelDelivery } from "../../apps/controller/src/composition/installation-config.ts";
import { ManagedOpenShellSandbox } from "../../apps/controller/src/drivers/sandbox/openshell/managed.ts";
import { OpenShellSandboxDriver } from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { responseTo } from "./console-action-helpers.ts";
import { refocus } from "./console-refocus-helpers.ts";
import { trackSettledFetches, waitForIdleFetches } from "./console-fetch-accounting.ts";
import { apiErrorResponse } from "../helpers/api-error-response.ts";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { installDeviceTokenService } from "../helpers/device-token-service.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { completeOpenShellGatewayClient } from "../helpers/openshell-gateway-client.ts";
import { openShellWorkspaceProtocol } from "../helpers/openshell-workspace-protocol.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import {
  MEMBER_WRITE,
  revokeMemberGrant,
  apiRequests,
  detailUrl,
  login,
  nativeValues,
  newPage,
  pathRequests,
} from "./console-agents-browser-helpers.ts";
import {
  enterModelCredential,
  enterManualModel,
  submitCreateAgent,
  useDefaultPreset,
} from "./console-agents-ui-test-support.ts";

const defaultCodexPreset: unknown = JSON.parse(
  await readFile(new URL("../../deploy/presets/default-codex.json", import.meta.url), "utf8"),
);
const createUrl = (namespace: { id: string }) => `/console/agents/new?namespace=${namespace.id}`;

type RouteHandler = Parameters<ReturnType<typeof createFastifyApp>["get"]>[1]["handler"];
type OnSend = (
  request: Parameters<RouteHandler>[0],
  reply: Parameters<RouteHandler>[1],
  payload: unknown,
) => Promise<unknown>;

async function createDirectSourceFixture(
  t: TestContext,
  label: string,
  options: {
    stateOwnedIAM?: boolean;
    withDeploymentDrivers?: boolean;
    recordOperations?: boolean;
    onSend?: OnSend;
  } = {},
) {
  const secretDriver = createTestSecretDriver({ id: `direct-source-${randomUUID()}` });
  let state: PlatformStateStore | undefined;
  const deploymentNetworkGrants = [
    {
      id: "openai-responses",
      binary: "/**",
      host: "api.openai.com",
      ports: [
        { from: 443, to: 443 },
        { from: 8443, to: 8443 },
      ],
    },
    {
      id: "reports-api",
      binary: "/**",
      host: "reports.example.test",
      ports: [{ from: 443, to: 443 }],
    },
  ];
  const sandboxDriver = options.withDeploymentDrivers
    ? new ManagedOpenShellSandbox(
        {
          gateway: {},
          kubernetes: {
            serviceAccount: { mode: "gatewayConfigured" },
            sandboxDataMount: {
              subPath: "workspace",
              mountPath: "/sandbox/oce/workspace",
              readOnly: false,
            },
          },
          policy: {
            process: { runAsUser: "1000", runAsGroup: "1000" },
            networkPolicies: [
              {
                name: "default",
                binaries: [{ path: "/usr/bin/codex" }],
                endpoints: [{ host: "example.com", ports: [443], tls: "skip" }],
              },
            ],
          },
        },
        {
          id: "direct-sandbox",
          implementation: "openshell",
          backend: {
            id: "openshell",
            drivers: { sandbox: "direct-sandbox" },
            client: new OpenShellGateway(
              { serviceName: "openshell-gateway" },
              { gatewayClient: completeOpenShellGatewayClient(openShellWorkspaceProtocol()) },
            ),
          },
        },
      )
    : undefined;
  const deploymentComputeDriver = sandboxDriver
    ? Object.assign(
        createTestKubernetesComputeDriver("console-compute", {
          gatewayRuntime: true,
          modelProvider: {
            baseUrl: "https://api.openai.com/v1",
            protocol: "openai-responses",
          },
          privateStatus: true,
          sandboxDriver,
          routed: true,
        }),
        {
          implementation: "test-memory-lifecycle",
          requiresAgentRuntimeCredentials: undefined,
          agentProvisioning: undefined,
          validateHarnessAuth() {},
          validateExecutionAdmission() {},
          async ensureNamespace(ns: { id: string }) {
            return { namespaceId: ns.id, namespaceReady: true };
          },
          async deleteNamespace(ns: { id: string }) {
            return { namespaceId: ns.id, namespaceDeleted: true };
          },
          async resolveSandboxNamespace(ns: { id: string }) {
            return { ...ns, name: `ns-${ns.id}` };
          },
          async resolveSandboxNamespaceContext(ns: { id: string }, signal?: AbortSignal) {
            return {
              namespace: { ...ns, name: `ns-${ns.id}` },
              kubernetes: {},
              signal,
            };
          },
          async checkNamespaceDeletion(ns: { id: string }) {
            return { namespaceId: ns.id, deletionAllowed: true };
          },
          async prepareRevision(revision: { namespaceId: string; agentId: string; id: string }) {
            return {
              namespaceId: revision.namespaceId,
              agentId: revision.agentId,
              revisionId: revision.id,
              ready: true,
            };
          },
          async retireRevision() {},
        },
      )
    : undefined;

  const sandboxOwner = sandboxDriver
    ? new InstalledDriver(
        {
          id: sandboxDriver.id,
          implementation: sandboxDriver.implementation,
          configuration: {},
        },
        {
          capabilities: {
            sandbox: sandboxDriver,
            credential_proxy: {
              capability: "credential_proxy" as const,
              id: sandboxDriver.id,
              implementation: sandboxDriver.implementation,
              async deployProxy() {
                return {};
              },
              async configureDeployment() {
                return { credentialProjections: [] };
              },
              async getDeploymentStatus() {
                return { state: "ready" as const };
              },
              async removeDeployment() {},
              async retireSource() {},
            },
          },
        },
      )
    : undefined;

  const { fixture, namespace } = await createReadyConsoleNamespace(t, label, {
    stateOwnedIAM: options.stateOwnedIAM ?? false,
    ...(options.onSend ? { onSend: options.onSend } : {}),
    secretDriver,
    defaultPresets: [defaultCodexPreset],
    modelCredentialSourcePresets: ["openai", "codex-pat"],
    dedicatedModelDelivery,
    ...(deploymentComputeDriver && sandboxDriver && sandboxOwner
      ? {
          computeDriver: deploymentComputeDriver,
          namespaceLifecycleBindings: [
            sandboxNamespaceLifecycleBinding(deploymentComputeDriver, sandboxDriver, sandboxOwner),
          ],
        }
      : {}),
    ...(options.withDeploymentDrivers
      ? {
          recordOperations: options.recordOperations ?? true,
          sandboxNetworkPolicyCeiling: deploymentNetworkGrants,
          driverConfigurations: [
            {
              capability: "sandbox",
              driverId: sandboxDriver!.id,
              implementation: sandboxDriver!.implementation,
              definition: OpenShellSandboxDriver,
            },
          ],
          modelCredentialPreset: () => ({
            providerId: "openai",
            provider: {
              baseUrl: "https://api.openai.com/v1",
              protocol: "openai-responses" as const,
            },
            destinations: [
              {
                method: "POST",
                host: "api.openai.com",
                port: 443,
                path: "/v1/responses",
                presentation: { header: "authorization" as const },
              },
            ],
            binaries: ["/usr/bin/codex"],
            projection: { environment: "OPENAI_API_KEY" },
          }),
          supportsCredentialDeployment: () => true,
          gatewayStartupSourceDelivery: (compute: { id: string }, owner: unknown) =>
            compute.id === "console-compute" && owner instanceof OCCTokenServiceDriver,
        }
      : {}),
    wrapState(current: PlatformStateStore) {
      state = current;
      return current;
    },
  });
  assert.ok(state);
  await installDeviceTokenService(fixture.controller, state, secretDriver);

  if (sandboxOwner) {
    fixture.controller.installDriver(sandboxOwner, ["sandbox", "credential_proxy"]);
  }

  async function createStaticTemplate(displayName: string, host: string, path = "/v1/**") {
    const response = await fixture.request("POST", "/connection-templates", {
      body: {
        displayName,
        namespaceId: namespace.id,
        mode: "static",
        destinations: [{ methods: ["GET"], host, port: 443, path }],
      },
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return (response.data as { id: string }).id;
  }

  async function enrollTemplateSource(name: string, connectionTemplateId: string) {
    const response = await fixture.request(
      "POST",
      `/namespaces/${namespace.id}/credential-sources`,
      {
        body: {
          name,
          type: "static",
          connectionTemplateId,
          secret: `direct-token-${randomUUID()}`,
        },
      },
    );
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.ok(Check(CredentialSourceSchema, response.data));
    return response.data as CredentialSourceWire;
  }

  async function enrollOpenAiModelSource(name: string, preset: "openai" | "codex-pat" = "openai") {
    const response = await fixture.request(
      "POST",
      `/namespaces/${namespace.id}/credential-sources`,
      {
        body: {
          name,
          type: "static",
          config: { provider_preset: preset },
          secret: `sk-test-${randomUUID()}`,
        },
      },
    );
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.ok(Check(CredentialSourceSchema, response.data));
    return response.data as CredentialSourceWire;
  }

  return {
    fixture,
    namespace,
    createStaticTemplate,
    enrollTemplateSource,
    enrollOpenAiModelSource,
  };
}

// A deployed-ready Agent with the model Source and one direct Reports Source, whose service
// principal may operate both. Neither Source needs an ordinary network rule.
async function createDeployableDirectAgent(
  t: TestContext,
  label: string,
  name: string,
  slug: string,
  options: { recordOperations?: boolean } = {},
) {
  const {
    fixture,
    namespace,
    createStaticTemplate,
    enrollTemplateSource,
    enrollOpenAiModelSource,
  } = await createDirectSourceFixture(t, label, { withDeploymentDrivers: true, ...options });
  const templateId = await createStaticTemplate(
    "Reports API",
    "reports.example.test",
    "/reports/**",
  );
  const reportsSource = await enrollTemplateSource("Reports API key", templateId);
  const modelSource = await enrollOpenAiModelSource("OpenAI model key", "openai");

  const agent = await fixture.createAgent(
    namespace.id,
    name,
    nativeValues(slug, { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [
        { sourceId: modelSource.id },
        { sourceId: reportsSource.id, environment: "REPORTS_TOKEN" },
      ],
    },
  );
  if (!fixture.policy.identities.some((identity) => identity.id === agent.servicePrincipalId)) {
    fixture.policy.identities.push({
      id: agent.servicePrincipalId,
      kind: "service_principal",
      namespaceId: namespace.id,
      agentId: agent.id,
    });
  }
  const sourceRoleId = `${slug}-operate-${randomUUID()}`;
  fixture.policy.roles.push({
    id: sourceRoleId,
    namespaceId: namespace.id,
    permissions: [{ action: "operate", resourceKind: "credential_source" }],
  });
  for (const sourceId of [modelSource.id, reportsSource.id]) {
    fixture.policy.bindings.push({
      id: `${sourceRoleId}-${sourceId}`,
      namespaceId: namespace.id,
      subjectKind: "identity",
      subjectId: agent.servicePrincipalId,
      roleId: sourceRoleId,
      resourceKind: "credential_source",
      resourceId: sourceId,
    });
  }
  const policyBase = `/namespaces/${namespace.id}/agents/${agent.id}/sandbox-policy/networking`;
  assert.equal(
    (await fixture.request("PATCH", `${policyBase}/editing`, { body: { enabled: true } })).status,
    200,
  );
  return { fixture, namespace, agent, reportsSource, modelSource };
}

test("creating an Agent with a direct Template-associated credential source persists and displays on Agent detail", async (t) => {
  const {
    fixture,
    namespace,
    createStaticTemplate,
    enrollTemplateSource,
    enrollOpenAiModelSource,
  } = await createDirectSourceFixture(t, "Direct create");
  const templateId = await createStaticTemplate(
    "Reports API",
    "reports.example.test",
    "/reports/**",
  );
  const reportsSource = await enrollTemplateSource("Reports API key", templateId);
  await enrollOpenAiModelSource("OpenAI model key");

  const { page } = await newPage(t, fixture);
  await login(page, fixture, createUrl(namespace));
  const requests = apiRequests(page, fixture.origin);

  await useDefaultPreset(page);
  await page.getByLabel("Agent name").fill("Reports Assistant");
  await enterManualModel(page, "sk-test-direct-create", "gpt-5.1");

  // Add a direct API credential row and confirm only ready template-associated sources are listed.
  await page.getByRole("button", { name: "Add API credential", exact: true }).click();
  const directSection = page.locator("section.direct-credentials-section");
  const sourceSelect = directSection.getByLabel("Credential Source", { exact: true });
  await sourceSelect.locator(`option[value="${reportsSource.id}"]`).waitFor({ state: "attached" });
  const optionLabels = await sourceSelect.locator("option").allTextContents();
  assert.ok(
    optionLabels.some(
      (label) => label.includes("Reports API key") && label.includes("Static Template"),
    ),
    `Expected template-associated source label, got: ${JSON.stringify(optionLabels)}`,
  );
  assert.equal(
    optionLabels.some((label) => label.includes("OpenAI model key")),
    false,
    "Model credential sources must not appear in direct API credential choices",
  );

  await sourceSelect.selectOption(reportsSource.id);
  await directSection.getByLabel("Environment variable", { exact: true }).fill("REPORTS_TOKEN");
  // The status line says why this Agent is saved as a draft rather than blaming the Installation.
  await page
    .locator("#create-agent-capability-status")
    .getByText(
      "This Agent will be saved as a draft with its direct API credentials. Deploy it from the Agent page after creation.",
      { exact: true },
    )
    .waitFor();

  const agentResponse = await submitCreateAgent(page, fixture, namespace.id, { status: 201 });
  const created = (await agentResponse.json()).data as {
    id: string;
    credentialSources?: { sourceId: string; environment?: string }[];
  };
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/provision`).length,
    0,
    "Direct API credentials must bypass guided provisioning and use POST /agents",
  );
  assert.ok(
    created.credentialSources?.some(
      (entry) => entry.sourceId === reportsSource.id && entry.environment === "REPORTS_TOKEN",
    ),
    `Expected REPORTS_TOKEN on created agent, got: ${JSON.stringify(created.credentialSources)}`,
  );

  // Confirm Agent detail displays REPORTS_TOKEN on Configuration draft and Credentials tab.
  await page.getByRole("heading", { name: "Configuration draft", exact: true }).waitFor();
  await page
    .locator("dl.configuration-summary")
    .getByText("REPORTS_TOKEN", { exact: true })
    .waitFor();

  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  const directCard = page.locator("section.direct-credentials-card");
  await directCard
    .getByLabel("Environment variable", { exact: true })
    .waitFor({ state: "visible" });
  assert.equal(
    await directCard.getByLabel("Environment variable", { exact: true }).inputValue(),
    "REPORTS_TOKEN",
  );
  assert.equal(
    await directCard.getByLabel("Credential Source", { exact: true }).inputValue(),
    reportsSource.id,
  );
});

test("the direct API credential picker omits a Source whose Template the server refuses", async (t) => {
  const { fixture, namespace, createStaticTemplate, enrollTemplateSource } =
    await createDirectSourceFixture(t, "Direct picker filter");
  const reportsSource = await enrollTemplateSource(
    "Reports API key",
    await createStaticTemplate("Reports API", "reports.example.test", "/reports/**"),
  );
  // A destination off port 443 is refused for a direct binding.
  const alternatePort = await fixture.request("POST", "/connection-templates", {
    body: {
      displayName: "Alternate port API",
      namespaceId: namespace.id,
      mode: "static",
      destinations: [
        { methods: ["GET"], host: "alternate.example.test", port: 8443, path: "/v1/**" },
      ],
    },
  });
  assert.equal(alternatePort.status, 201, JSON.stringify(alternatePort.body));
  const refusedSource = await enrollTemplateSource(
    "Alternate port key",
    (alternatePort.data as { id: string }).id,
  );
  assert.equal(refusedSource.state, "ready");

  const { page } = await newPage(t, fixture);
  await login(page, fixture, createUrl(namespace));
  await useDefaultPreset(page);
  await page.getByRole("button", { name: "Add API credential", exact: true }).click();
  const sourceSelect = page
    .locator("section.direct-credentials-section")
    .getByLabel("Credential Source", { exact: true });
  await sourceSelect.locator(`option[value="${reportsSource.id}"]`).waitFor({ state: "attached" });
  assert.equal(await sourceSelect.locator(`option[value="${refusedSource.id}"]`).count(), 0);
});

test("the direct API credential picker says when no readable Template Source can be attached", async (t) => {
  const { fixture, namespace, enrollTemplateSource } = await createDirectSourceFixture(
    t,
    "Direct picker none attachable",
  );
  // A destination off port 443 is refused for a direct binding.
  const alternatePort = await fixture.request("POST", "/connection-templates", {
    body: {
      displayName: "Alternate port API",
      namespaceId: namespace.id,
      mode: "static",
      destinations: [
        { methods: ["GET"], host: "alternate.example.test", port: 8443, path: "/v1/**" },
      ],
    },
  });
  assert.equal(alternatePort.status, 201, JSON.stringify(alternatePort.body));
  const refusedSource = await enrollTemplateSource(
    "Alternate port key",
    (alternatePort.data as { id: string }).id,
  );
  assert.equal(refusedSource.state, "ready");

  const { page } = await newPage(t, fixture);
  await login(page, fixture, createUrl(namespace));
  await useDefaultPreset(page);
  await page.getByRole("button", { name: "Add API credential", exact: true }).click();
  const directSection = page.locator("section.direct-credentials-section");
  await directSection
    .getByText(
      "None of the ready template-associated Credential Sources readable in this Namespace can be attached directly.",
      { exact: true },
    )
    .waitFor();
  assert.equal(
    await directSection
      .getByLabel("Credential Source", { exact: true })
      .locator(`option[value="${refusedSource.id}"]`)
      .count(),
    0,
  );
});

test("editing direct API credentials validates environment names and preserves Harness Auth model credentialSources", async (t) => {
  const {
    fixture,
    namespace,
    createStaticTemplate,
    enrollTemplateSource,
    enrollOpenAiModelSource,
  } = await createDirectSourceFixture(t, "Direct edit");
  const reportsTemplateId = await createStaticTemplate("Reports API", "reports.example.test");
  const billingTemplateId = await createStaticTemplate("Billing API", "billing.example.test");
  const reportsSource = await enrollTemplateSource("Reports API key", reportsTemplateId);
  const billingSource = await enrollTemplateSource("Billing API key", billingTemplateId);
  const modelSource = await enrollOpenAiModelSource("OpenAI model key");

  const agent = await fixture.createAgent(
    namespace.id,
    "Editable Direct Agent",
    nativeValues("direct-edit", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
    },
  );

  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials").toString(),
  );
  const requests = apiRequests(page, fixture.origin);
  const directCard = page.locator("section.direct-credentials-card");
  await directCard.getByRole("heading", { name: "Direct API credentials", exact: true }).waitFor();

  // Client-side validation blocks invalid format and reserved variable names before any PATCH.
  await directCard.getByRole("button", { name: "Add API credential", exact: true }).click();
  const sourceSelect = directCard.getByLabel("Credential Source", { exact: true });
  await sourceSelect.locator(`option[value="${reportsSource.id}"]`).waitFor({ state: "attached" });
  await sourceSelect.selectOption(reportsSource.id);
  const envInput = directCard.getByLabel("Environment variable", { exact: true });
  await envInput.fill("bad-name");
  await directCard
    .getByRole("button", { name: "Save direct API credentials", exact: true })
    .click();
  await directCard
    .getByRole("alert")
    .filter({ hasText: /uppercase letters/i })
    .waitFor();
  assert.equal(
    pathRequests(requests, "PATCH", `/namespaces/${namespace.id}/agents/${agent.id}`).length,
    0,
  );

  await envInput.fill("OPENCLAW_TOKEN");
  await directCard
    .getByRole("button", { name: "Save direct API credentials", exact: true })
    .click();
  await directCard
    .getByRole("alert")
    .filter({ hasText: /reserved/i })
    .waitFor();
  assert.equal(
    pathRequests(requests, "PATCH", `/namespaces/${namespace.id}/agents/${agent.id}`).length,
    0,
  );

  // Valid save preserves the existing model credentialSource binding untouched.
  await envInput.fill("REPORTS_TOKEN");
  const firstPatch = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === `/namespaces/${namespace.id}/agents/${agent.id}`,
  );
  await directCard
    .getByRole("button", { name: "Save direct API credentials", exact: true })
    .click();
  assert.equal((await firstPatch).status(), 200);
  await directCard.getByText("Direct API credentials saved.", { exact: true }).waitFor();

  const afterFirst = fixture.fixtureResponse(
    await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`),
    200,
    AgentResponse,
    "read Agent after adding direct source",
  ).data;
  assert.deepEqual(afterFirst.harnessAuth, {
    method: "credential_source",
    sourceId: modelSource.id,
  });
  assert.deepEqual(afterFirst.credentialSources, [
    { sourceId: modelSource.id },
    { sourceId: reportsSource.id, environment: "REPORTS_TOKEN" },
  ]);

  // Add a second direct source, update the first environment name, then remove the second.
  await directCard.getByRole("button", { name: "Add API credential", exact: true }).click();
  const rows = directCard.locator(".direct-credential-row");
  await rows.nth(0).getByLabel("Environment variable", { exact: true }).fill("REPORTS_API_TOKEN");
  await rows.nth(1).getByLabel("Credential Source", { exact: true }).selectOption(billingSource.id);
  await rows.nth(1).getByLabel("Environment variable", { exact: true }).fill("BILLING_TOKEN");
  const secondPatch = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === `/namespaces/${namespace.id}/agents/${agent.id}`,
  );
  await directCard
    .getByRole("button", { name: "Save direct API credentials", exact: true })
    .click();
  assert.equal((await secondPatch).status(), 200);
  await directCard.getByText("Direct API credentials saved.", { exact: true }).waitFor();

  await directCard
    .locator(".direct-credential-row")
    .nth(1)
    .getByRole("button", { name: "Remove direct API credential", exact: true })
    .click();
  const thirdPatch = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === `/namespaces/${namespace.id}/agents/${agent.id}`,
  );
  await directCard
    .getByRole("button", { name: "Save direct API credentials", exact: true })
    .click();
  assert.equal((await thirdPatch).status(), 200);
  await directCard.getByText("Direct API credentials saved.", { exact: true }).waitFor();

  const afterRemove = fixture.fixtureResponse(
    await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`),
    200,
    AgentResponse,
    "read Agent after updating direct source",
  ).data;
  assert.deepEqual(afterRemove.credentialSources, [
    { sourceId: modelSource.id },
    { sourceId: reportsSource.id, environment: "REPORTS_API_TOKEN" },
  ]);

  // Saving Harness Auth must continue preserving direct { sourceId, environment } entries untouched.
  const authForm = page.locator("form:has(#harness-auth-method)");
  const authPatch = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === `/namespaces/${namespace.id}/agents/${agent.id}`,
  );
  await authForm.getByRole("button", { name: "Save authentication source", exact: true }).click();
  assert.equal((await authPatch).status(), 200);
  await authForm.getByText("Authentication source saved.", { exact: true }).waitFor();

  const afterAuthSave = fixture.fixtureResponse(
    await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`),
    200,
    AgentResponse,
    "read Agent after saving Harness Auth",
  ).data;
  assert.equal(afterAuthSave.credentialSources?.length, 2);
  assert.ok(
    afterAuthSave.credentialSources?.some(
      (binding) => binding.sourceId === modelSource.id && binding.environment === undefined,
    ),
  );
  assert.ok(
    afterAuthSave.credentialSources?.some(
      (binding) =>
        binding.sourceId === reportsSource.id && binding.environment === "REPORTS_API_TOKEN",
    ),
  );
});

test("Agent network review shows the approved requests on protected ports and saves both ports for deployment", async (t) => {
  const { fixture, namespace, agent } = await createDeployableDirectAgent(
    t,
    "Network review",
    "Protected network",
    "protected-network",
  );
  // Start with managed model and API bindings, but no ordinary rules. The current
  // revision must retain its credential policy when an editor adds network access.
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  const base = `/namespaces/${namespace.id}/agents/${agent.id}/sandbox-policy/networking`;
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revision.id, "policy"));
  const dialog = page.getByRole("dialog");
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  await page.getByRole("button", { name: "Manage rules" }).click();
  const additions = [
    {
      id: "model",
      host: "api.openai.com",
      binary: "/**",
      ports: [
        { from: 443, to: 443 },
        { from: 8443, to: 8443 },
      ],
    },
    { id: "reports", host: "reports.example.test", binary: "/**", ports: [{ from: 443, to: 443 }] },
  ];
  for (const grant of additions) {
    await action("Add rule").click();
    await dialog.getByRole("textbox", { name: "Rule ID" }).fill(grant.id);
    await dialog.getByRole("textbox", { name: "Destination hostname" }).fill(grant.host);
    for (const { from, to } of grant.ports) {
      await action("Add Port ranges").click();
      await dialog.getByLabel("Start port", { exact: true }).last().fill(String(from));
      await dialog.getByLabel("End port", { exact: true }).last().fill(String(to));
    }
    await action("Back to rules").click();
  }
  const preview = responseTo(page, "POST", fixture.origin + base + "/validate");
  await action("Review changes").click();
  assert.equal((await preview).status(), 200);
  await dialog.getByText("Restricted ports", { exact: true }).waitFor();
  await dialog
    .getByRole("alert")
    .filter({ hasText: /OpenShell can add credentials to matching plaintext HTTP requests/ })
    .waitFor();
  assert.deepEqual((await dialog.getByRole("listitem").allTextContents()).sort(), [
    "api.openai.com:443 · POST /v1/responses",
    "reports.example.test:443 · GET /reports/**",
  ]);
  assert.equal(
    await dialog.getByText("Whole Agent", { exact: true }).filter({ visible: true }).count(),
    2,
  );
  assert.equal(await action("Save and apply to current revision").count(), 0);
  const saved = responseTo(page, "PUT", fixture.origin + base);
  await action("Save for later").click();
  assert.equal((await saved).status(), 200);
  await page.getByText(/Policy v2 saved/).waitFor();
  const view = (await fixture.request("GET", base)).data;
  assert.deepEqual(view.policy.additions, additions);
  assert.equal(view.policy.version, 2);
  assert.equal(view.policy.application, undefined);
  assert.equal(view.deployedPolicyVersion, 1);
});

test("withdrawing a direct credential source from Agent detail updates the withdrawal status", async (t) => {
  const { fixture, namespace, agent, reportsSource } = await createDeployableDirectAgent(
    t,
    "Direct withdraw",
    "Deployed Direct Agent",
    "direct-withdraw",
  );

  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id).toString());

  await page.getByRole("heading", { name: "Configuration snapshot", exact: true }).waitFor();
  const statusCard = page.locator("section.direct-credentials-status");
  await statusCard.getByRole("heading", { name: "Direct API credentials", exact: true }).waitFor();
  await statusCard.getByText("REPORTS_TOKEN", { exact: true }).waitFor();
  await statusCard.getByText("Active", { exact: true }).waitFor();

  // Trigger real POST .../withdraw from the Agent detail view and confirm status transitions to Pending.
  await statusCard.getByRole("button", { name: "Withdraw REPORTS_TOKEN", exact: true }).click();
  const confirmDialog = page.getByRole("dialog", { name: "Withdraw direct API credential" });
  const withdrawPost = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname ===
        `/namespaces/${namespace.id}/agents/${agent.id}/credential-sources/${reportsSource.id}/withdraw`,
  );
  await confirmDialog.getByRole("button", { name: "Withdraw credential", exact: true }).click();
  const withdrawRes = await withdrawPost;
  assert.equal(withdrawRes.status(), 202, await withdrawRes.text());
  // A worker may confirm the withdrawal before the status read: either state follows the POST.
  await statusCard.locator(".badge", { hasText: /^(Pending|Revoked)$/ }).waitFor();

  // Verify Stop-required guidance renders clearly when the runtime reports CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT.
  const withdrawalUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/credential-sources/${reportsSource.id}/withdrawal`;
  let simulatedState: "stop-required" | "revoked" = "stop-required";
  await page.route(withdrawalUrl, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data:
          simulatedState === "stop-required"
            ? {
                namespaceId: namespace.id,
                agentId: agent.id,
                revisionId: revision.id,
                credentialSourceId: reportsSource.id,
                state: "pending",
                requestedBy: "admin",
                requestedAt: new Date().toISOString(),
                reason: "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT",
                withdrawalInProgress: false,
              }
            : {
                namespaceId: namespace.id,
                agentId: agent.id,
                revisionId: revision.id,
                credentialSourceId: reportsSource.id,
                state: "revoked",
                requestedBy: "admin",
                requestedAt: new Date().toISOString(),
                completedAt: new Date().toISOString(),
                withdrawalInProgress: false,
              },
        meta: { requestId: "req-withdrawal-ui" },
      }),
    });
  });

  await statusCard
    .getByRole("button", { name: "Refresh withdrawal status for REPORTS_TOKEN", exact: true })
    .click();
  await statusCard.getByText("Pending · Stop required", { exact: true }).waitFor();
  await statusCard.getByText(/Stop the Agent to complete credential withdrawal/i).waitFor();
  assert.equal(await statusCard.locator(".badge").getAttribute("data-tone"), "warning");

  simulatedState = "revoked";
  await statusCard
    .getByRole("button", { name: "Refresh withdrawal status for REPORTS_TOKEN", exact: true })
    .click();
  await statusCard.getByText("Revoked", { exact: true }).waitFor();
  assert.equal(
    await statusCard
      .getByRole("button", { name: "Withdraw REPORTS_TOKEN", exact: true })
      .isVisible(),
    false,
  );
});

test("launching a Preset with agent.credentialSources bypasses guided provisioning and preserves credentialSources", async (t) => {
  const { fixture, namespace, createStaticTemplate, enrollTemplateSource } =
    await createDirectSourceFixture(t, "Direct preset");
  const templateId = await createStaticTemplate(
    "Reports API",
    "reports.example.test",
    "/reports/**",
  );
  const reportsSource = await enrollTemplateSource("Reports API key", templateId);

  const presetRes = await fixture.request("POST", `/namespaces/${namespace.id}/presets`, {
    body: {
      name: "reports-direct-preset",
      template: {
        agent: {
          name: "Preset Reports Agent",
          executionMode: "dedicated",
          harnessAuth: { method: "api_key" },
          credentialSources: [{ sourceId: reportsSource.id, environment: "PRESET_REPORTS_TOKEN" }],
        },
        configuration: {
          values: createHarnessConfiguration("codex", "gpt-5.1"),
        },
      },
    },
  });
  const preset = fixture.fixtureResponse(
    presetRes,
    201,
    PresetResponse,
    "create direct preset",
  ).data;

  const { page } = await newPage(t, fixture);
  await login(page, fixture, createUrl(namespace));
  const requests = apiRequests(page, fixture.origin);

  await page.getByLabel("Preset").selectOption(preset.id);
  await page.getByRole("button", { name: "Use Preset", exact: true }).click();

  const directSection = page.locator("section.direct-credentials-section");
  const envInput = directSection.getByLabel("Environment variable", { exact: true });
  await envInput.waitFor({ state: "visible" });
  assert.equal(await envInput.inputValue(), "PRESET_REPORTS_TOKEN");
  assert.equal(
    await directSection.getByLabel("Credential Source", { exact: true }).inputValue(),
    reportsSource.id,
  );

  // Enroll a model Source; the direct API binding must still keep this on the draft path.
  await enterModelCredential(page, "sk-test-preset-direct");

  const agentResponse = await submitCreateAgent(page, fixture, namespace.id, { status: 201 });
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/provision`).length,
    0,
    "Preset with agent.credentialSources must not drop credentialSources via /agents/provision",
  );
  const created = (await agentResponse.json()).data as {
    id: string;
    credentialSources?: { sourceId: string; environment?: string }[];
  };
  assert.ok(
    created.credentialSources?.some(
      (entry) =>
        entry.sourceId === reportsSource.id && entry.environment === "PRESET_REPORTS_TOKEN",
    ),
    `Expected PRESET_REPORTS_TOKEN on created agent, got: ${JSON.stringify(created.credentialSources)}`,
  );
});

test("deployed revision direct API credentials and withdrawal controls stay immutable after draft edits", async (t) => {
  const { fixture, namespace, agent, reportsSource, modelSource } =
    await createDeployableDirectAgent(
      t,
      "Direct immutable revision",
      "Immutable Direct Agent",
      "direct-immutable",
    );

  // Deploy Revision 1 with REPORTS_TOKEN, then mutate the draft (first rename, then remove) without redeploying.
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  assert.equal(
    (
      await fixture.request("PATCH", `/namespaces/${namespace.id}/agents/${agent.id}`, {
        body: {
          configurationId: agent.configurationId,
          credentialSources: [
            { sourceId: modelSource.id },
            { sourceId: reportsSource.id, environment: "RENAMED_DRAFT_TOKEN" },
          ],
        },
      })
    ).status,
    200,
  );

  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revision.id).toString());

  // Deployed Revision 1 must render its immutable REPORTS_TOKEN placeholder, not the renamed draft placeholder.
  await page.getByRole("heading", { name: "Configuration snapshot", exact: true }).waitFor();
  const snapshotSummary = page.locator("dl.configuration-summary");
  await snapshotSummary.getByText("REPORTS_TOKEN", { exact: true }).waitFor();
  assert.equal(
    await snapshotSummary.getByText("RENAMED_DRAFT_TOKEN", { exact: true }).count(),
    0,
    "Deployed revision summary must not reflect renamed draft placeholder",
  );

  // Now remove the direct source entirely from the draft without redeploying.
  assert.equal(
    (
      await fixture.request("PATCH", `/namespaces/${namespace.id}/agents/${agent.id}`, {
        body: {
          configurationId: agent.configurationId,
          credentialSources: [{ sourceId: modelSource.id }],
        },
      })
    ).status,
    200,
  );

  // Reloading Revision 1 must still show REPORTS_TOKEN and its withdrawal panel.
  await page.reload();
  await page.getByRole("heading", { name: "Configuration snapshot", exact: true }).waitFor();
  await page
    .locator("dl.configuration-summary")
    .getByText("REPORTS_TOKEN", { exact: true })
    .waitFor();
  const revisionStatusCard = page.locator("section.direct-credentials-status");
  await revisionStatusCard.getByText("REPORTS_TOKEN", { exact: true }).waitFor();

  // Opening Draft -> Credentials must show the empty draft editor while keeping the deployed revision withdrawal panel active.
  await page.goto(detailUrl(fixture, namespace.id, agent.id, "draft", "credentials").toString());
  const directCard = page.locator("section.direct-credentials-card");
  await directCard.getByText("No direct API credentials attached.", { exact: true }).waitFor();

  const activePanel = page.locator("section.direct-credentials-status");
  await activePanel
    .getByRole("heading", { name: "Active deployment direct API credentials", exact: true })
    .waitFor();
  await activePanel.getByText("REPORTS_TOKEN", { exact: true }).waitFor();
  await activePanel.getByText("Active", { exact: true }).waitFor();

  await activePanel.getByRole("button", { name: "Withdraw REPORTS_TOKEN", exact: true }).click();
  const confirmDialog = page.getByRole("dialog", { name: "Withdraw direct API credential" });
  const withdrawPost = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname ===
        `/namespaces/${namespace.id}/agents/${agent.id}/credential-sources/${reportsSource.id}/withdraw`,
  );
  await confirmDialog.getByRole("button", { name: "Withdraw credential", exact: true }).click();
  assert.equal((await withdrawPost).status(), 202);
  await activePanel.locator(".badge", { hasText: /^(Pending|Revoked)$/ }).waitFor();
});

test("historical revision snapshots omit live withdrawal status and do not query withdrawal", async (t) => {
  const { fixture, namespace, agent, reportsSource } = await createDeployableDirectAgent(
    t,
    "Direct historical revision",
    "Historical Direct Agent",
    "direct-historical",
    { recordOperations: false },
  );

  // Deploy Revision 1 with REPORTS_TOKEN, then deploy and activate Revision 2 so Revision 1 is a historical, non-active revision.
  const revision1 = await fixture.deployAgent(namespace.id, agent.id);
  const { revision: revision2 } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  assert.notEqual(revision1.id, revision2.id);

  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revision1.id).toString());
  await page.getByRole("heading", { name: "Configuration snapshot", exact: true }).waitFor();

  const historicalStatusCard = page.locator("section.direct-credentials-status");
  await historicalStatusCard.getByText("REPORTS_TOKEN", { exact: true }).waitFor();
  await historicalStatusCard.getByText("Snapshot", { exact: true }).waitFor();
  await historicalStatusCard
    .getByText(/Live withdrawal status applies only to the active deployment/i)
    .waitFor();
  assert.equal(
    await historicalStatusCard.getByText("Active", { exact: true }).count(),
    0,
    "Historical revision panel must not display Active status",
  );
  assert.equal(
    await historicalStatusCard.getByRole("button", { name: /Withdraw/i }).count(),
    0,
    "Historical revision panel must not display Withdraw buttons",
  );
  assert.equal(
    pathRequests(
      requests,
      "GET",
      `/namespaces/${namespace.id}/agents/${agent.id}/credential-sources/${reportsSource.id}/withdrawal`,
    ).length,
    0,
    "Historical revision panel must not query active-revision withdrawal status",
  );
});

test("saving Harness Authentication retains unsaved direct API credential edits", async (t) => {
  const {
    fixture,
    namespace,
    createStaticTemplate,
    enrollTemplateSource,
    enrollOpenAiModelSource,
  } = await createDirectSourceFixture(t, "Direct retain draft");
  const reportsTemplateId = await createStaticTemplate("Reports API", "reports.example.test");
  const billingTemplateId = await createStaticTemplate("Billing API", "billing.example.test");
  const reportsSource = await enrollTemplateSource("Reports API key", reportsTemplateId);
  const billingSource = await enrollTemplateSource("Billing API key", billingTemplateId);
  const modelSource = await enrollOpenAiModelSource("OpenAI model key");

  const agent = await fixture.createAgent(
    namespace.id,
    "Retained Direct Draft Agent",
    nativeValues("direct-retain", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [
        { sourceId: modelSource.id },
        { sourceId: reportsSource.id, environment: "REPORTS_TOKEN" },
      ],
    },
  );

  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials").toString(),
  );

  const directCard = page.locator("section.direct-credentials-card");
  const firstEnv = directCard
    .locator(".direct-credential-row")
    .nth(0)
    .getByLabel("Environment variable", { exact: true });
  await firstEnv.waitFor({ state: "visible" });
  assert.equal(await firstEnv.inputValue(), "REPORTS_TOKEN");

  // Make unsaved edits to direct API credentials without saving them.
  await firstEnv.fill("UNSAVED_REPORTS_TOKEN");
  await directCard.getByRole("button", { name: "Add API credential", exact: true }).click();
  const secondRow = directCard.locator(".direct-credential-row").nth(1);
  await secondRow
    .getByLabel("Credential Source", { exact: true })
    .locator(`option[value="${billingSource.id}"]`)
    .waitFor({ state: "attached" });
  await secondRow.getByLabel("Credential Source", { exact: true }).selectOption(billingSource.id);
  await secondRow.getByLabel("Environment variable", { exact: true }).fill("UNSAVED_BILLING_TOKEN");

  // Save the unrelated Harness Authentication card, which rebuilds the tab via refreshDraftInPlace.
  const authForm = page.locator("form:has(#harness-auth-method)");
  const authPatch = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === `/namespaces/${namespace.id}/agents/${agent.id}`,
  );
  await authForm.getByRole("button", { name: "Save authentication source", exact: true }).click();
  assert.equal((await authPatch).status(), 200);
  await authForm.getByText("Authentication source saved.", { exact: true }).waitFor();

  // Both unsaved direct API credential edits must still be present after the in-place refresh.
  const rowsAfterRefresh = page.locator("section.direct-credentials-card .direct-credential-row");
  assert.equal(await rowsAfterRefresh.count(), 2);
  assert.equal(
    await rowsAfterRefresh.nth(0).getByLabel("Environment variable", { exact: true }).inputValue(),
    "UNSAVED_REPORTS_TOKEN",
  );
  assert.equal(
    await rowsAfterRefresh.nth(1).getByLabel("Credential Source", { exact: true }).inputValue(),
    billingSource.id,
  );
  assert.equal(
    await rowsAfterRefresh.nth(1).getByLabel("Environment variable", { exact: true }).inputValue(),
    "UNSAVED_BILLING_TOKEN",
  );

  // Explicit reload discards the unsaved direct edits and restores the saved server state.
  const reloadRead = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === `/namespaces/${namespace.id}/agents/${agent.id}`,
  );
  await page
    .locator("section.direct-credentials-card")
    .getByRole("button", { name: "Reload direct API credentials", exact: true })
    .click();
  assert.equal((await reloadRead).status(), 200);
  await page.waitForFunction(
    () =>
      document.querySelectorAll("section.direct-credentials-card .direct-credential-row").length ===
      1,
  );
  assert.equal(
    await page
      .locator("section.direct-credentials-card .direct-credential-row")
      .nth(0)
      .getByLabel("Environment variable", { exact: true })
      .inputValue(),
    "REPORTS_TOKEN",
  );
});

test("a withdrawal status 404 after the Agent stops serving the revision shows Not deployed, not Active", async (t) => {
  const { fixture, namespace, agent, reportsSource } = await createDeployableDirectAgent(
    t,
    "Direct stopped",
    "Stopped Direct Agent",
    "direct-stopped",
  );
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const withdrawalPath = `${agentPath}/credential-sources/${reportsSource.id}/withdrawal`;
  // Before the stop the runtime asks for one; after it the API has no active version (404) and
  // the Agent read no longer names this revision.
  let stopped = false;
  const { page } = await newPage(t, fixture);
  await page.route(`${fixture.origin}${withdrawalPath}`, (route) =>
    route.fulfill(
      stopped
        ? apiErrorResponse(404, "NOT_FOUND", "Credential withdrawal not found.")
        : {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              data: {
                namespaceId: namespace.id,
                agentId: agent.id,
                revisionId: revision.id,
                credentialSourceId: reportsSource.id,
                state: "pending",
                requestedBy: "admin",
                requestedAt: new Date().toISOString(),
                reason: "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT",
                withdrawalInProgress: false,
              },
              meta: { requestId: "req-withdrawal-stopped" },
            }),
          },
    ),
  );
  await page.route(
    (url) => url.pathname === agentPath,
    async (route) => {
      if (!stopped || route.request().method() !== "GET") {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      const json = (await response.json()) as { data: { activeRevisionId?: string } };
      delete json.data.activeRevisionId;
      await route.fulfill({ response, json });
    },
  );
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id).toString());

  const statusCard = page.locator("section.direct-credentials-status");
  await statusCard.getByText("Pending · Stop required", { exact: true }).waitFor();

  stopped = true;
  await statusCard
    .getByRole("button", { name: "Refresh withdrawal status for REPORTS_TOKEN", exact: true })
    .click();
  await statusCard.locator(".badge", { hasText: /^Not deployed$/ }).waitFor();
  await statusCard.getByText(/no longer the Agent’s active deployment/).waitFor();
  assert.equal(await statusCard.getByText("Active", { exact: true }).count(), 0);
  assert.equal(await statusCard.getByRole("button", { name: /Withdraw/ }).count(), 0);
  assert.equal(await statusCard.locator(".badge").getAttribute("data-tone"), null);
});

test("direct API credential saves show the API's conflict and keep a saved list when only the grant fails", async (t) => {
  const {
    fixture,
    namespace,
    createStaticTemplate,
    enrollTemplateSource,
    enrollOpenAiModelSource,
  } = await createDirectSourceFixture(t, "Direct save failures");
  const reportsTemplateId = await createStaticTemplate("Reports API", "reports.example.test");
  const reportsSource = await enrollTemplateSource("Reports API key", reportsTemplateId);
  const modelSource = await enrollOpenAiModelSource("OpenAI model key");
  const agent = await fixture.createAgent(
    namespace.id,
    "Direct Save Failures Agent",
    nativeValues("direct-save-failures", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
    },
  );
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials").toString(),
  );
  const directCard = page.locator("section.direct-credentials-card");
  const save = directCard.getByRole("button", { name: "Save direct API credentials", exact: true });
  await directCard.getByRole("button", { name: "Add API credential", exact: true }).click();
  const sourceSelect = directCard.getByLabel("Credential Source", { exact: true });
  await sourceSelect.locator(`option[value="${reportsSource.id}"]`).waitFor({ state: "attached" });
  await sourceSelect.selectOption(reportsSource.id);
  await directCard.getByLabel("Environment variable", { exact: true }).fill("REPORTS_TOKEN");

  // A refused save shows the API's own sentence, not the generic conflict text.
  const conflict = "Credential bindings require distinct environment variables.";
  await page.route(`${fixture.origin}${agentPath}`, async (route) => {
    if (route.request().method() !== "PATCH") {
      await route.continue();
      return;
    }
    await route.fulfill(apiErrorResponse(409, "RESOURCE_CONFLICT", conflict));
  });
  await save.click();
  await directCard.getByText(conflict, { exact: true }).waitFor();
  await page.unroute(`${fixture.origin}${agentPath}`);

  // The PATCH succeeds and only this Agent's access grant fails: the list is saved, with a
  // warning that names the Source, for a refusal and for an unanswered grant alike.
  const bindingsUrl = `${fixture.origin}/namespaces/${namespace.id}/iam/access-bindings`;
  for (const failure of [
    apiErrorResponse(403, "FORBIDDEN", "Access denied."),
    apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again later."),
  ]) {
    await page.route(bindingsUrl, async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      await route.fulfill(failure);
    });
    const grant = page.waitForResponse(
      (response) => response.url() === bindingsUrl && response.request().method() === "POST",
    );
    await page
      .locator("section.direct-credentials-card")
      .getByRole("button", { name: "Save direct API credentials", exact: true })
      .click();
    assert.equal((await grant).status(), failure.status);
    await page
      .locator("section.direct-credentials-card")
      .getByText(
        new RegExp(
          "^Direct API credentials saved, but this Agent’s access to Reports API key is not confirmed\\.",
        ),
      )
      .waitFor();
    await page.unroute(bindingsUrl);
    const saved = fixture.fixtureResponse(
      await fixture.request("GET", agentPath),
      200,
      AgentResponse,
      "read Agent after a failed grant",
    ).data;
    assert.deepEqual(saved.credentialSources, [
      { sourceId: modelSource.id },
      { sourceId: reportsSource.id, environment: "REPORTS_TOKEN" },
    ]);
  }
  assert.equal(
    await page
      .locator("section.direct-credentials-card .direct-credential-row")
      .getByLabel("Environment variable", { exact: true })
      .inputValue(),
    "REPORTS_TOKEN",
  );
});

test("direct API credential and Harness Authentication saves serialize and never clobber each other", async (t) => {
  const {
    fixture,
    namespace,
    createStaticTemplate,
    enrollTemplateSource,
    enrollOpenAiModelSource,
  } = await createDirectSourceFixture(t, "Serialized credential saves");
  const reportsTemplateId = await createStaticTemplate("Reports API", "reports.example.test");
  const reportsSource = await enrollTemplateSource("Reports API key", reportsTemplateId);
  const modelSourceA = await enrollOpenAiModelSource("OpenAI model key A");
  const modelSourceB = await enrollOpenAiModelSource("OpenAI model key B");

  const agent = await fixture.createAgent(
    namespace.id,
    "Serialized Credentials Agent",
    nativeValues("serialized-creds", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSourceA.id },
      credentialSources: [
        { sourceId: modelSourceA.id },
        { sourceId: reportsSource.id, environment: "REPORTS_TOKEN" },
      ],
    },
  );
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials").toString(),
  );
  const requests = apiRequests(page, fixture.origin);
  // A competing save would first reread the Agent; that GET is its first request, so its absence
  // proves the guard without waiting for a PATCH that comes after two reads.
  const agentReads = () => pathRequests(requests, "GET", agentPath).length;

  let patchCount = 0;
  let holdPatch = false;
  let patchReached!: () => void;
  let releasePatch!: () => void;
  const armPatchGate = () => {
    holdPatch = true;
    const arrived = new Promise<void>((resolve) => {
      patchReached = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releasePatch = resolve;
    });
    return { arrived, gate };
  };
  let activeGate: Promise<void> = Promise.resolve();
  await page.route(`${fixture.origin}${agentPath}`, async (route) => {
    if (route.request().method() !== "PATCH") {
      await route.continue();
      return;
    }
    patchCount += 1;
    if (holdPatch) {
      holdPatch = false;
      patchReached();
      await activeGate;
    }
    await route.continue();
  });

  // Case 1: Remove REPORTS_TOKEN and save direct API credentials while holding the PATCH.
  // Harness Authentication must become inert and ignore programmatic submits until the save settles.
  const directCard = page.locator("section.direct-credentials-card");
  await directCard
    .getByRole("button", { name: "Remove direct API credential", exact: true })
    .click();
  const firstGate = armPatchGate();
  activeGate = firstGate.gate;
  await directCard
    .getByRole("button", { name: "Save direct API credentials", exact: true })
    .click();
  await firstGate.arrived;

  const authForm = page.locator("form:has(#harness-auth-method)");
  assert.equal(await authForm.evaluate((node) => (node as HTMLElement).inert), true);
  // Attempt a competing programmatic submit on Harness Authentication while direct save is in flight.
  const readsBeforeAuthSubmit = agentReads();
  await authForm.evaluate((node) => {
    node.dispatchEvent(new Event("submit", { cancelable: true }));
  });
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  assert.equal(agentReads(), readsBeforeAuthSubmit);
  assert.equal(patchCount, 1);

  releasePatch();
  await page
    .locator("section.direct-credentials-card")
    .getByText("Direct API credentials saved.", { exact: true })
    .waitFor();
  await page.waitForFunction(
    () => !(document.querySelector("form:has(#harness-auth-method)") as HTMLElement | null)?.inert,
  );

  // Now save Harness Authentication with modelSourceB; REPORTS_TOKEN must remain removed.
  const refreshedAuthForm = page.locator("form:has(#harness-auth-method)");
  const authSourceSelect = refreshedAuthForm.locator("#harness-auth-existing-source");
  await authSourceSelect
    .locator(`option[value="${modelSourceB.id}"]`)
    .waitFor({ state: "attached" });
  await authSourceSelect.selectOption(modelSourceB.id);
  await refreshedAuthForm
    .getByRole("button", { name: "Save authentication source", exact: true })
    .click();
  await page
    .locator("form:has(#harness-auth-method)")
    .getByText("Authentication source saved.", { exact: true })
    .waitFor();

  const afterRemovalAndAuth = fixture.fixtureResponse(
    await fixture.request("GET", agentPath),
    200,
    AgentResponse,
    "read Agent after serialized direct removal then authentication save",
  ).data;
  assert.deepEqual(afterRemovalAndAuth.credentialSources, [{ sourceId: modelSourceB.id }]);

  // Case 2: Stage REPORTS_TOKEN back in Direct API credentials, hold Harness Authentication PATCH,
  // and verify Direct API credentials is inert and ignores programmatic submits until auth settles.
  const refreshedDirectCard = page.locator("section.direct-credentials-card");
  await refreshedDirectCard
    .getByRole("button", { name: "Add API credential", exact: true })
    .click();
  const sourceSelect = refreshedDirectCard.getByLabel("Credential Source", { exact: true });
  await sourceSelect.locator(`option[value="${reportsSource.id}"]`).waitFor({ state: "attached" });
  await sourceSelect.selectOption(reportsSource.id);
  await refreshedDirectCard
    .getByLabel("Environment variable", { exact: true })
    .fill("REPORTS_TOKEN");

  const authForm2 = page.locator("form:has(#harness-auth-method)");
  const authSourceSelect2 = authForm2.locator("#harness-auth-existing-source");
  await authSourceSelect2
    .locator(`option[value="${modelSourceA.id}"]`)
    .waitFor({ state: "attached" });
  await authSourceSelect2.selectOption(modelSourceA.id);
  const countBeforeAuth = patchCount;
  const secondGate = armPatchGate();
  activeGate = secondGate.gate;
  await authForm2.getByRole("button", { name: "Save authentication source", exact: true }).click();
  await secondGate.arrived;

  const directForm = page.locator("section.direct-credentials-card form");
  assert.equal(await directForm.evaluate((node) => (node as HTMLElement).inert), true);
  const readsBeforeDirectSubmit = agentReads();
  await directForm.evaluate((node) => {
    node.dispatchEvent(new Event("submit", { cancelable: true }));
  });
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  assert.equal(agentReads(), readsBeforeDirectSubmit);
  assert.equal(patchCount, countBeforeAuth + 1);

  releasePatch();
  await page
    .locator("form:has(#harness-auth-method)")
    .getByText("Authentication source saved.", { exact: true })
    .waitFor();
  await page.waitForFunction(
    () =>
      !(document.querySelector("section.direct-credentials-card form") as HTMLElement | null)
        ?.inert,
  );

  // Retained direct edit is now saved cleanly on top of modelSourceA.
  await page
    .locator("section.direct-credentials-card")
    .getByRole("button", { name: "Save direct API credentials", exact: true })
    .click();
  await page
    .locator("section.direct-credentials-card")
    .getByText("Direct API credentials saved.", { exact: true })
    .waitFor();

  const finalAgent = fixture.fixtureResponse(
    await fixture.request("GET", agentPath),
    200,
    AgentResponse,
    "read Agent after serialized authentication then direct save",
  ).data;
  assert.deepEqual(finalAgent.credentialSources, [
    { sourceId: modelSourceA.id },
    { sourceId: reportsSource.id, environment: "REPORTS_TOKEN" },
  ]);
});

test("a direct API credential save from a page whose direct list changed elsewhere is refused", async (t) => {
  const {
    fixture,
    namespace,
    createStaticTemplate,
    enrollTemplateSource,
    enrollOpenAiModelSource,
  } = await createDirectSourceFixture(t, "Stale direct save");
  const reportsTemplateId = await createStaticTemplate("Reports API", "reports.example.test");
  const reportsSource = await enrollTemplateSource("Reports API key", reportsTemplateId);
  const modelSource = await enrollOpenAiModelSource("OpenAI model key");
  const agent = await fixture.createAgent(
    namespace.id,
    "Stale Direct Agent",
    nativeValues("stale-direct", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [
        { sourceId: modelSource.id },
        { sourceId: reportsSource.id, environment: "REPORTS_TOKEN" },
      ],
    },
  );
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials").toString(),
  );
  const requests = apiRequests(page, fixture.origin);
  const directCard = page.locator("section.direct-credentials-card");
  const variable = directCard.getByLabel("Environment variable", { exact: true });
  await variable.waitFor({ state: "visible" });

  // Another tab removes the direct binding after this page loaded.
  const current = fixture.fixtureResponse(
    await fixture.request("GET", agentPath),
    200,
    AgentResponse,
    "read Agent before the other tab's save",
  ).data;
  const removed = await fixture.request("PATCH", agentPath, {
    body: {
      configurationId: current.configurationId,
      credentialSources: [{ sourceId: modelSource.id }],
    },
  });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));

  await variable.fill("REPORTS_KEY");
  await directCard
    .getByRole("button", { name: "Save direct API credentials", exact: true })
    .click();
  await directCard
    .getByText(
      "Direct API credentials changed since this page loaded. Reload direct API credentials before saving.",
      { exact: true },
    )
    .waitFor();
  assert.equal(pathRequests(requests, "PATCH", agentPath).length, 0);
  const after = fixture.fixtureResponse(
    await fixture.request("GET", agentPath),
    200,
    AgentResponse,
    "read Agent after the refused stale save",
  ).data;
  assert.deepEqual(after.credentialSources, [{ sourceId: modelSource.id }]);

  // Reload shows the other tab's list.
  await directCard
    .getByRole("button", { name: "Reload direct API credentials", exact: true })
    .click();
  await page
    .locator("section.direct-credentials-card .direct-credential-row")
    .waitFor({ state: "detached" });
});

async function openDirectGrantSave(t: TestContext, options: { onSend?: OnSend } = {}) {
  const {
    fixture,
    namespace,
    createStaticTemplate,
    enrollTemplateSource,
    enrollOpenAiModelSource,
  } = await createDirectSourceFixture(t, "Direct grant failures", options);
  const reportsTemplateId = await createStaticTemplate("Reports API", "reports.example.test");
  const reportsSource = await enrollTemplateSource("Reports API key", reportsTemplateId);
  const archiveSource = await enrollTemplateSource("Reports archive key", reportsTemplateId);
  const modelSource = await enrollOpenAiModelSource("OpenAI model key");
  const agent = await fixture.createAgent(
    namespace.id,
    "Direct Grant Failures Agent",
    nativeValues("direct-grant-failures", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
    },
  );
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials").toString(),
  );
  const directCard = page.locator("section.direct-credentials-card");
  const addRow = directCard.getByRole("button", { name: "Add API credential", exact: true });
  for (const [index, source, name] of [
    [0, reportsSource, "REPORTS_TOKEN"],
    [1, archiveSource, "ARCHIVE_TOKEN"],
  ] as const) {
    await addRow.click();
    const row = directCard.locator(".direct-credential-row").nth(index);
    const sourceSelect = row.getByLabel("Credential Source", { exact: true });
    await sourceSelect.locator(`option[value="${source.id}"]`).waitFor({ state: "attached" });
    await sourceSelect.selectOption(source.id);
    await row.getByLabel("Environment variable", { exact: true }).fill(name);
  }

  const bindingsUrl = `${fixture.origin}/namespaces/${namespace.id}/iam/access-bindings`;
  return {
    fixture,
    namespace,
    agent,
    agentPath,
    page,
    directCard,
    bindingsUrl,
    reportsSource,
    archiveSource,
    modelSource,
  };
}

for (const outcome of ["a lost reply", "an invalid role"] as const) {
  test(`a direct save does not repeat a shared role creation after ${outcome}`, async (t) => {
    const { fixture, namespace, page, directCard, reportsSource, archiveSource } =
      await openDirectGrantSave(t);
    const rolesPath = `/namespaces/${namespace.id}/iam/roles`;
    const rolesUrl = fixture.origin + rolesPath;
    let before: APIResponse | undefined;
    const created: number[] = [];
    await page.route(rolesUrl, async (route) => {
      if (route.request().method() === "GET") {
        // The next Source sees the same empty list while the first write is still invisible.
        before ??= await route.fetch();
        await route.fulfill({ response: before });
        return;
      }
      assert.equal(route.request().method(), "POST");
      const response = await route.fetch();
      created.push(response.status());
      if (outcome === "a lost reply") {
        await route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again later."));
      } else {
        await route.fulfill({ response, json: { data: {} } });
      }
    });
    const save = directCard.getByRole("button", {
      name: "Save direct API credentials",
      exact: true,
    });
    await save.click();
    const warning = await directCard
      .getByText(/^Direct API credentials saved, but this Agent’s access to/)
      .innerText();
    assert.match(warning, /Reports API key, Reports archive key is not confirmed/);
    assert.match(warning, /Select Save direct API credentials to try again/);
    assert.deepEqual(created, [201]);
    const roles = fixture.fixtureResponse(
      await fixture.request("GET", rolesPath),
      200,
      IAMRoleListResponse,
      "read the committed role",
    ).data;
    assert.equal(roles.length, 1);
    assert.deepEqual(await fixture.addedAccessBindings(namespace.id), []);

    // A new Save sees the committed role and can grant both Sources.
    await page.unroute(rolesUrl);
    await save.click();
    await directCard.getByText("Direct API credentials saved.", { exact: true }).waitFor();
    const bindings = await fixture.addedAccessBindings(namespace.id);
    assert.deepEqual(
      bindings.map((binding) => {
        assert.ok("resourceId" in binding);
        return [binding.roleId, binding.resourceId];
      }),
      [
        [roles[0]!.id, reportsSource.id],
        [roles[0]!.id, archiveSource.id],
      ],
    );
  });
}

for (const first of ["committed", "refused"] as const) {
  test(`a direct save still grants the next Source after a ${first} role request`, async (t) => {
    const { fixture, namespace, page, directCard, agent, archiveSource } =
      await openDirectGrantSave(t);
    const rolesUrl = `${fixture.origin}/namespaces/${namespace.id}/iam/roles`;
    let posts = 0;
    await page.route(rolesUrl, async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      posts += 1;
      if (posts > 1) {
        await route.continue();
        return;
      }
      if (first === "refused") {
        await route.fulfill(apiErrorResponse(403, "FORBIDDEN", "Access denied."));
      } else {
        assert.equal((await route.fetch()).status(), 201);
        await route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again later."));
      }
    });
    await directCard
      .getByRole("button", { name: "Save direct API credentials", exact: true })
      .click();
    const warning = await directCard
      .getByText(/^Direct API credentials saved, but this Agent’s access to/)
      .innerText();
    assert.match(warning, /Reports API key is not confirmed/);
    assert.doesNotMatch(warning, /Reports archive key/);
    assert.equal(posts, first === "refused" ? 2 : 1);
    const bindings = await fixture.addedAccessBindings(namespace.id);
    assert.equal(bindings.length, 1);
    const [binding] = bindings;
    assert.ok(binding && "resourceId" in binding);
    assert.equal(binding.subjectId, agent.servicePrincipalId);
    assert.equal(binding.resourceId, archiveSource.id);
  });
}

test("a direct API credential save names every Source whose grant failed and says how to retry", async (t) => {
  const {
    fixture,
    agentPath,
    page,
    directCard,
    bindingsUrl,
    reportsSource,
    archiveSource,
    modelSource,
  } = await openDirectGrantSave(t);
  let grantPosts = 0;
  await page.route(bindingsUrl, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    grantPosts += 1;
    await route.fulfill(apiErrorResponse(403, "FORBIDDEN", "Access denied."));
  });
  await directCard
    .getByRole("button", { name: "Save direct API credentials", exact: true })
    .click();
  await page
    .locator("section.direct-credentials-card")
    .getByText(
      "Direct API credentials saved, but this Agent’s access to Reports API key, Reports archive key is not confirmed. The request to grant it was refused; an Installation administrator can grant it. Deploy checks it again. Select Save direct API credentials to try again.",
      { exact: true },
    )
    .waitFor();
  assert.equal(grantPosts, 2);
  const saved = fixture.fixtureResponse(
    await fixture.request("GET", agentPath),
    200,
    AgentResponse,
    "read Agent after both grants failed",
  ).data;
  assert.deepEqual(saved.credentialSources, [
    { sourceId: modelSource.id },
    { sourceId: reportsSource.id, environment: "REPORTS_TOKEN" },
    { sourceId: archiveSource.id, environment: "ARCHIVE_TOKEN" },
  ]);
});

test("Refresh during a direct credential grant prevents another grant from the retired editor", async (t) => {
  const { fixture, namespace, agent, page, directCard, bindingsUrl, reportsSource } =
    await openDirectGrantSave(t);
  const posts: { subjectId: string; resourceId: string }[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(bindingsUrl, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    const { subjectId, resourceId } = route.request().postDataJSON();
    posts.push({ subjectId, resourceId });
    if (resourceId === reportsSource.id) {
      // Do not forward this request. A later grant goes to the real controller.
      await held;
      await route.fulfill(apiErrorResponse(403, "FORBIDDEN", "Access denied."));
      return;
    }
    await route.continue();
  });
  const first = page.waitForRequest(
    (request) => request.url() === bindingsUrl && request.method() === "POST",
  );
  await directCard
    .getByRole("button", { name: "Save direct API credentials", exact: true })
    .click();
  const reports = await first;
  const cancelled = page.waitForEvent("requestfailed", (request) => request === reports);
  const oldForm = await directCard.locator("form").elementHandle();
  try {
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await oldForm.waitForElementState("hidden");
  } finally {
    release();
  }
  assert.match((await cancelled).failure()?.errorText ?? "", /ERR_ABORTED/);
  await directCard.getByLabel("Environment variable", { exact: true }).nth(1).waitFor();
  await waitForIdleFetches(page);
  assert.deepEqual(posts, [{ subjectId: agent.servicePrincipalId, resourceId: reportsSource.id }]);
  assert.deepEqual(await fixture.addedAccessBindings(namespace.id), []);
});

async function saveUntilPolicyRead(t: TestContext, page: Page, directCard: Locator, url: string) {
  const held = Promise.withResolvers<void>();
  t.after(() => held.resolve());
  await page.exposeFunction("holdGrantPolicyRead", () => held.promise);
  // Pause after the real 200 body has been parsed. Aborting fetch can no longer retract it.
  await page.evaluate((url) => {
    const probe = Object.assign(globalThis, { grantPolicyRead: false });
    const read = Response.prototype.json;
    Response.prototype.json = async function () {
      const body = await read.call(this);
      if (this.url === url) {
        Response.prototype.json = read;
        probe.grantPolicyRead = true;
        await (
          globalThis as typeof globalThis & { holdGrantPolicyRead(): Promise<void> }
        ).holdGrantPolicyRead();
      }
      return body;
    };
  }, url);
  const policy = page.waitForResponse(
    (response) => response.url() === url && response.request().method() === "GET",
  );
  await directCard
    .getByRole("button", { name: "Save direct API credentials", exact: true })
    .click();
  assert.equal((await policy).status(), 200);
  await page.waitForFunction(() => "grantPolicyRead" in window && window.grantPolicyRead === true);
  return held;
}

test("a refocus that shows deletion stops the retired editor before it creates a role", async (t) => {
  const { fixture, namespace, agentPath, page, directCard, bindingsUrl } =
    await openDirectGrantSave(t);
  const { page: other } = await newPage(t, fixture);
  await login(other, fixture, new URL("/console/agents", fixture.origin).toString());
  const rolesPath = `/namespaces/${namespace.id}/iam/roles`;
  const rolesUrl = fixture.origin + rolesPath;
  const requests = apiRequests(page, fixture.origin);
  const roles = async () =>
    fixture.fixtureResponse(
      await fixture.request("GET", rolesPath),
      200,
      IAMRoleListResponse,
      "read Namespace roles",
    ).data;
  const before = await roles();
  assert.deepEqual(before, []);
  const held = await saveUntilPolicyRead(t, page, directCard, rolesUrl);
  try {
    const deleted = await other.request.delete(fixture.origin + agentPath, {
      headers: { origin: fixture.origin },
    });
    assert.equal(deleted.status(), 202);
    await refocus(page);
    await directCard.waitFor({ state: "detached", timeout: 8000 });
    await page.getByText("Deleting", { exact: true }).first().waitFor({ timeout: 8000 });
  } finally {
    held.resolve();
  }
  await waitForIdleFetches(page);
  assert.deepEqual(pathRequests(requests, "POST", rolesPath), []);
  assert.deepEqual(pathRequests(requests, "POST", new URL(bindingsUrl).pathname), []);
  assert.deepEqual(await roles(), before);
  assert.deepEqual(await fixture.addedAccessBindings(namespace.id), []);
});

test("Refresh after reading the policy prevents the retired editor from writing a binding", async (t) => {
  const { fixture, namespace, page, directCard, bindingsUrl } = await openDirectGrantSave(t);
  const requests = apiRequests(page, fixture.origin);
  const held = await saveUntilPolicyRead(t, page, directCard, bindingsUrl);
  const oldForm = await directCard.locator("form").elementHandle();
  try {
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await oldForm.waitForElementState("hidden");
  } finally {
    held.resolve();
  }
  await directCard.getByLabel("Environment variable", { exact: true }).nth(1).waitFor();
  await waitForIdleFetches(page);
  assert.deepEqual(pathRequests(requests, "POST", new URL(bindingsUrl).pathname), []);
  assert.deepEqual(await fixture.addedAccessBindings(namespace.id), []);
});

test("session expiry during a direct grant returns to sign-in without granting the next Source", async (t) => {
  const { fixture, namespace, page, directCard, bindingsUrl, reportsSource } =
    await openDirectGrantSave(t);
  const posts: string[] = [];
  await page.route(bindingsUrl, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    posts.push(route.request().postDataJSON().resourceId);
    await route.fulfill(apiErrorResponse(401, "UNAUTHENTICATED", "Sign in again."));
  });
  const first = page.waitForResponse(
    (response) => response.url() === bindingsUrl && response.request().method() === "POST",
  );
  await directCard
    .getByRole("button", { name: "Save direct API credentials", exact: true })
    .click();
  assert.equal((await first).status(), 401);
  await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
  await waitForIdleFetches(page);
  assert.deepEqual(posts, [reportsSource.id]);
  assert.deepEqual(await fixture.addedAccessBindings(namespace.id), []);
});

test("a refused direct grant stays distinct from an unanswered grant on the current page", async (t) => {
  const {
    fixture,
    namespace,
    agent,
    agentPath,
    page,
    directCard,
    bindingsUrl,
    reportsSource,
    archiveSource,
  } = await openDirectGrantSave(t);
  let archiveStatus: number | undefined;
  await page.route(bindingsUrl, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    if (route.request().postDataJSON().resourceId === reportsSource.id) {
      await route.fulfill(apiErrorResponse(403, "FORBIDDEN", "Access denied."));
      return;
    }
    // The controller grants Archive, but its successful reply never reaches the editor.
    const response = await route.fetch();
    archiveStatus = response.status();
    await route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again later."));
  });
  const replies: number[] = [];
  page.on("response", (response) => {
    if (response.url() === bindingsUrl && response.request().method() === "POST") {
      replies.push(response.status());
    }
  });
  await directCard
    .getByRole("button", { name: "Save direct API credentials", exact: true })
    .click();
  const text = await directCard
    .getByText(/^Direct API credentials saved, but this Agent’s access to/)
    .innerText();
  assert.deepEqual(replies, [403, 503]);
  assert.equal(archiveStatus, 201);
  const bindings = await fixture.addedAccessBindings(namespace.id);
  assert.equal(bindings.length, 1);
  const [binding] = bindings;
  assert.ok(binding && "resourceId" in binding);
  assert.equal(binding.subjectId, agent.servicePrincipalId);
  assert.equal(binding.resourceKind, "credential_source");
  assert.equal(binding.resourceId, archiveSource.id);
  const saved = fixture.fixtureResponse(
    await fixture.request("GET", agentPath),
    200,
    AgentResponse,
    "read saved Agent after mixed grants",
  ).data;
  assert.deepEqual(saved.credentialSources?.slice(-2), [
    { sourceId: reportsSource.id, environment: "REPORTS_TOKEN" },
    { sourceId: archiveSource.id, environment: "ARCHIVE_TOKEN" },
  ]);
  assert.match(
    text,
    /Reports API key is not confirmed\. The request to grant it was refused; an Installation administrator can grant it\./,
  );
  assert.match(text, /Reports archive key is not confirmed\. Outcome unknown\./);
  assert.doesNotMatch(text, /read could not be completed/);
});

for (const [status, reason] of [
  [400, "The API refused this request as malformed."],
  [403, "The request to grant it was refused; an Installation administrator can grant it."],
  [404, "Resource unavailable in this Namespace."],
  [409, "The request conflicts with the current state."],
  [429, "Too many requests. Try again in 17 seconds."],
] as const) {
  test(`an interrupted grant body preserves a received ${status} while an unreadable success stays unconfirmed`, async (t) => {
    let interrupted: ServerResponse | undefined;
    const { fixture, namespace, page, directCard, bindingsUrl, reportsSource, archiveSource } =
      await openDirectGrantSave(t, {
        async onSend(request, reply, payload) {
          if (request.method !== "POST" || !request.url.endsWith("/iam/access-bindings")) {
            return payload;
          }
          assert.ok(typeof payload === "string");
          reply.hijack();
          const headers: Record<string, string | number | string[] | undefined> =
            reply.getHeaders();
          // The controller refused the first POST before any write. Vary its wire status to
          // exercise each definitive refusal. Keep the real 201 on the second POST.
          assert.ok(reply.statusCode === 403 || reply.statusCode === 201);
          const wireStatus = reply.statusCode === 403 ? status : reply.statusCode;
          reply.raw.writeHead(wireStatus, {
            ...(wireStatus === 429 ? { "retry-after": "17" } : {}),
            ...headers,
            "content-length": Buffer.byteLength(payload),
          });
          reply.raw.write(payload.slice(0, 10));
          interrupted = reply.raw;
          return payload;
        },
      });
    t.after(() => {
      interrupted?.destroy();
    });
    const original = [...fixture.policy.bindings];
    await page.route(bindingsUrl, async (route) => {
      if (
        route.request().method() === "POST" &&
        route.request().postDataJSON().resourceId === reportsSource.id
      ) {
        // Withdraw administration only for the first POST, so the controller really refuses it.
        fixture.policy.bindings.splice(0);
      }
      await route.continue();
    });
    const nextHeaders = () =>
      page.waitForResponse((r) => r.url() === bindingsUrl && r.request().method() === "POST", {
        timeout: 10000,
      });
    const first = nextHeaders();
    await directCard
      .getByRole("button", { name: "Save direct API credentials", exact: true })
      .click();
    assert.equal((await first).status(), status);
    fixture.policy.bindings.splice(0, fixture.policy.bindings.length, ...original);
    const second = nextHeaders();
    assert.ok(interrupted);
    interrupted.destroy();
    assert.equal((await second).status(), 201);
    assert.ok(interrupted);
    interrupted.destroy();
    const text = await directCard
      .getByText(/^Direct API credentials saved, but this Agent’s access to/)
      .innerText({ timeout: 10000 });
    const bindings = await fixture.addedAccessBindings(namespace.id);
    assert.equal(bindings.length, 1);
    const [binding] = bindings;
    assert.ok(binding && "resourceId" in binding);
    assert.equal(binding.resourceId, archiveSource.id);
    assert.ok(text.includes(`Reports API key is not confirmed. ${reason}`), text);
    assert.match(text, /Reports archive key is not confirmed\. Outcome unknown\./);
  });
}

test("a direct API credential save with an unknown outcome holds the page until Reload", async (t) => {
  const {
    fixture,
    namespace,
    createStaticTemplate,
    enrollTemplateSource,
    enrollOpenAiModelSource,
  } = await createDirectSourceFixture(t, "Direct save unknown outcome");
  const reportsTemplateId = await createStaticTemplate("Reports API", "reports.example.test");
  const reportsSource = await enrollTemplateSource("Reports API key", reportsTemplateId);
  const modelSource = await enrollOpenAiModelSource("OpenAI model key");
  const agent = await fixture.createAgent(
    namespace.id,
    "Unknown Outcome Agent",
    nativeValues("direct-unknown-outcome", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [
        { sourceId: modelSource.id },
        { sourceId: reportsSource.id, environment: "REPORTS_TOKEN" },
      ],
    },
  );
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials").toString(),
  );
  const directCard = page.locator("section.direct-credentials-card");
  const save = directCard.getByRole("button", { name: "Save direct API credentials", exact: true });
  const variable = directCard.getByLabel("Environment variable", { exact: true });
  await variable.fill("REPORTS_KEY");

  // The PATCH reaches the server but its answer is lost: the save may or may not have applied.
  await page.route(`${fixture.origin}${agentPath}`, async (route) => {
    if (route.request().method() !== "PATCH") {
      await route.continue();
      return;
    }
    await route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again later."));
  });
  await save.click();
  await page.waitForFunction(
    () =>
      (document.querySelector("form:has(#harness-auth-method)") as HTMLElement | null)?.inert ===
      true,
  );
  assert.equal(
    await page
      .locator("section.direct-credentials-card form")
      .evaluate((node) => (node as HTMLElement).inert),
    false,
  );
  assert.equal(
    await save.evaluate(
      (node) =>
        (node as HTMLButtonElement).disabled || node.getAttribute("aria-disabled") === "true",
    ),
    true,
  );
  assert.equal(await variable.isDisabled(), true);
  await page.unroute(`${fixture.origin}${agentPath}`);

  // Reload direct API credentials shows the server's list and releases the page.
  await directCard
    .getByRole("button", { name: "Reload direct API credentials", exact: true })
    .click();
  await page.waitForFunction(
    () => !(document.querySelector("form:has(#harness-auth-method)") as HTMLElement | null)?.inert,
  );
  const reloaded = page
    .locator("section.direct-credentials-card")
    .getByLabel("Environment variable", { exact: true });
  await page.waitForFunction(() => {
    const input = document.querySelector(
      "section.direct-credentials-card .direct-credential-row input.code-input",
    ) as HTMLInputElement | null;
    return input !== null && !input.disabled && input.value === "REPORTS_TOKEN";
  });
  assert.equal(await reloaded.inputValue(), "REPORTS_TOKEN");
});

test("a member Direct API save receipt follows Deploy permission", async (t) => {
  const {
    fixture,
    namespace,
    createStaticTemplate,
    enrollTemplateSource,
    enrollOpenAiModelSource,
  } = await createDirectSourceFixture(t, "Direct receipt", { stateOwnedIAM: true });
  const source = await enrollTemplateSource(
    "Reports API key",
    await createStaticTemplate("Reports API", "reports.example.test"),
  );
  const model = await enrollOpenAiModelSource("Model key");
  const agent = await fixture.createAgent(
    namespace.id,
    "Direct receipt",
    nativeValues("direct-receipt", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: model.id },
      credentialSources: [{ sourceId: model.id }],
    },
  );
  const member = await fixture.createNamespaceMember("receipt-editor", namespace.id, MEMBER_WRITE);
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"),
    member.credentials,
  );
  const card = page.locator("section.direct-credentials-card");
  await card.getByRole("button", { name: "Add API credential" }).click();
  await card.getByLabel("Credential Source", { exact: true }).selectOption(source.id);
  const environment = card.getByLabel("Environment variable", { exact: true });
  await environment.fill("REPORTS_TOKEN");
  await card.getByRole("button", { name: "Save direct API credentials" }).click();
  const receipt = card.getByRole("status").filter({ hasText: "Direct API credentials saved." });
  await receipt.filter({ hasText: "Deployment grants this Agent access" }).waitFor();
  t.after(revokeMemberGrant(fixture, "receipt-editor", ["deploy", "agent"]));
  await refocus(page);
  await receipt
    .filter({ hasText: "Ask someone who can deploy this Agent" })
    .waitFor({ timeout: 5000 });
  assert.equal(await environment.inputValue(), "REPORTS_TOKEN");
  await environment.fill("UPDATED_TOKEN");
  assert.equal(await receipt.count(), 0);
});
