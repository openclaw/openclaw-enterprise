import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { ResourceKind } from "@openclaw-enterprise/contracts";
import type { PlatformStateStore, PlatformUnitOfWork } from "../../packages/occ/src/index.ts";
import {
  CredentialSourceResponse,
  type InstallationResponse,
  type NamespaceAgentCapabilitiesResponse,
} from "../../packages/contracts/src/api/resources.ts";
import { installationControllerOptions } from "../../apps/controller/src/composition/installation-config.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { installTokenServiceDriver } from "../../apps/controller/src/composition/token-service.ts";
import { kubernetesNamespaceName } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import {
  CodexPluginDriver,
  OCCPluginDriver,
} from "../../apps/controller/src/drivers/plugin/index.ts";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { createStrandsCredentialProxyInstallationConfiguration } from "../helpers/installation-driver-configuration.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { modelAccount } from "../helpers/model-account.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import { createRuntimeComputeDriver } from "../integration/postgres-agent-provisioning-transport-fixture.ts";
import { responseTo } from "./console-action-helpers.ts";
import {
  apiRequests,
  detailUrl,
  isRecord,
  login,
  MEMBER_WRITE,
  newPage,
  nonAuthWriteRequests,
  pathRequests,
} from "./console-agents-browser-helpers.ts";
import {
  createAgentThroughForm,
  enterModelCredential,
  enterModelId,
  openCreateTab,
  submitCreateAgent,
  waitForCreateFormReads,
} from "./console-agents-ui-test-support.ts";

type Checkpoint = Parameters<PlatformUnitOfWork["provisioning"]["create"]>[0];

async function boxFixture(t: TestContext, guidedProvisioning: boolean) {
  const namespaceId = `ns_${randomUUID()}`;
  const config = createStrandsCredentialProxyInstallationConfiguration();
  config.drivers.sandbox.configuration.kubernetes.stockLauncher.namespace =
    kubernetesNamespaceName(namespaceId);
  const runtime = await loadInstallationFile(t, {
    ...config,
    sandboxNetworkPolicyCeiling: [
      {
        id: "delegated-git",
        binary: "/**",
        host: "github.com",
        ports: [{ from: 443, to: 443 }],
      },
      {
        id: "catalog",
        binary: "/**",
        host: "catalog.example.org",
        ports: [{ from: 8080, to: 8080 }],
      },
      {
        id: "model",
        binary: "/**",
        host: "api.openai.com",
        ports: [{ from: 443, to: 443 }],
      },
    ],
  });
  assert.ok(
    runtime?.secretDriver && runtime.sandboxDriver && runtime.credentialDeliveryRegistration,
  );
  assert.equal(runtime.nativeCredentialDelivery?.kind, "strands-box");
  const { sandboxDriver, credentialDeliveryRegistration } = runtime;
  t.after(() => credentialDeliveryRegistration.close());
  // Keep the production Box pair, model admission and TokenService. Transport and storage
  // are local. A Source selection must never send the synthetic key to model discovery.
  const computeDriver = createRuntimeComputeDriver({
    sandboxDriver,
    credentialDeliveryRegistration,
  });
  if (!guidedProvisioning) {
    Object.assign(computeDriver, { agentProvisioning: undefined });
  }
  // Even an unexpected Kubernetes read cannot initialize an in-cluster client.
  assert.ok(Reflect.set(computeDriver, "apiClients", Promise.resolve({})));
  const configurationDriver = createTestConfigurationDriver({ exact: true });
  const secretDriver = createTestSecretDriver({ id: runtime.secretDriver.id });
  const checkpoints: Checkpoint[] = [];
  const account = await modelAccount(t);
  let state: PlatformStateStore | undefined;
  let namespaces = 0;
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Box models", {
    ...installationControllerOptions(runtime),
    publicOrigin: true,
    oauthIssuer: account.issuer.operations,
    backends: runtime.installation.backend,
    configurationDriver,
    computeDriver,
    secretDriver,
    stateOwnedIAM: true,
    // Bootstrap creates the default Namespace first. Match the second to the Box tenant.
    createId(kind: ResourceKind) {
      if (kind === "namespace" && ++namespaces === 2) {
        return namespaceId;
      }
      const prefixes: Partial<Record<ResourceKind, string>> = {
        namespace: "ns",
        configuration: "cfg",
        credential_source: "cs",
        agent: "agt",
        sandbox_policy: "sbp",
      };
      assert.ok(prefixes[kind], kind);
      return `${prefixes[kind]}_${randomUUID()}`;
    },
    wrapState(store: PlatformStateStore) {
      // Observe the plan at the actual checkpoint boundary. Preserve the in-memory
      // repository's refusal so an earlier admission or dependency failure cannot pass.
      state = {
        read: store.read.bind(store),
        transact: (work, options) =>
          store.transact(
            (unit) =>
              work({
                ...unit,
                provisioning: {
                  ...unit.provisioning,
                  create(record, requestId) {
                    checkpoints.push(record);
                    return unit.provisioning.create(record, requestId);
                  },
                },
              }),
            options,
          ),
      };
      return state;
    },
  });
  assert.equal(namespace.id, namespaceId);
  assert.ok(state);
  await installTokenServiceDriver(
    fixture.controller,
    { ...runtime, computeDriver, secretDriver },
    state,
  );
  installSelectedSandboxDrivers(fixture.controller, runtime);
  fixture.controller.installPluginDrivers([new OCCPluginDriver(), new CodexPluginDriver()]);
  assert.equal(fixture.controller.selectedDriver("sandbox"), sandboxDriver);
  assert.equal(
    fixture.controller.selectedDriver("credential_proxy"),
    runtime.nativeCredentialDelivery.proxy,
  );
  // A valid Responses provider can be browsed on Box, but cannot be used by this launcher.
  const host = "models.example.com";
  const template = await fixture.request("POST", "/connection-templates", {
    body: {
      ...account.template,
      destinations: [{ host, port: 443, path: "/responses", methods: ["POST"] }],
    },
  });
  assert.equal(template.status, 201, JSON.stringify(template.body));
  const provider = await fixture.request("POST", "/model-providers", {
    body: {
      displayName: "Research OAuth",
      baseUrl: "https://" + host,
      protocol: "openai-responses",
      connectionTemplateIds: [template.data.id],
      models: [{ id: "research" }],
    },
  });
  assert.equal(provider.status, 201, JSON.stringify(provider.body));
  const catalog = await fixture.request("GET", `/namespaces/${namespaceId}/model-providers`);
  assert.deepEqual(catalog.data, [provider.data]);
  return { fixture, namespaceId, checkpoints, state, configurationDriver };
}

async function setup(t: TestContext, role: "admin" | "member", guidedProvisioning = true) {
  const box = await boxFixture(t, guidedProvisioning);
  const { fixture, namespaceId } = box;
  const actor =
    role === "admin"
      ? fixture
      : await fixture.createNamespaceMember("box-member", namespaceId, MEMBER_WRITE);
  const viewport = role === "admin" ? { width: 1280, height: 900 } : { width: 390, height: 844 };
  const { page } = await newPage(t, fixture, { context: { viewport } });
  const root = `/namespaces/${namespaceId}`;
  const unexpectedFetch = t.mock.method(globalThis, "fetch", async () => {
    assert.fail("Unexpected provider fetch during model setup");
  });
  t.after(() => assert.equal(unexpectedFetch.mock.callCount(), 0));
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === fixture.origin ? route.fallback() : route.abort(),
  );
  const installation = responseTo(page, "GET", fixture.origin + "/installation");
  const capabilities =
    role === "admin"
      ? installation
      : responseTo(page, "GET", fixture.origin + root + "/agent-capabilities");
  await login(page, fixture, `/console/agents/new?namespace=${namespaceId}`, actor.credentials);
  assert.equal((await installation).status(), role === "admin" ? 200 : 403);
  const response = await capabilities;
  assert.equal(response.status(), 200);
  const { data }: InstallationResponse | NamespaceAgentCapabilitiesResponse = await response.json();
  assert.equal(data.capabilities?.dedicatedModelDelivery, "proxy");
  assert.equal(data.capabilities.savedModelProviders, undefined);
  await waitForCreateFormReads(page);
  assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "codex");
  const method = page.getByLabel("Authentication method", { exact: true });
  assert.equal(await method.inputValue(), "api_key");
  const requests = apiRequests(page, fixture.origin);
  const name = `Box ${role}`;
  await page.getByLabel("Agent name", { exact: true }).fill(name);
  await enterModelId(page, "gpt-5");
  const sourcePath = root + "/credential-sources";
  const enrollment = responseTo(page, "POST", fixture.origin + sourcePath);
  const material = `synthetic-box-${randomUUID()}`;
  const sourceId = await enterModelCredential(page, material);
  const enrolled = await enrollment;
  assert.equal(await page.getByRole("button", { name: "Add model provider" }).count(), 0);
  assert.equal(
    await page.locator("#model-provider option").filter({ hasText: "Research OAuth" }).count(),
    0,
  );
  const source = fixture.fixtureResponse(
    { status: enrolled.status(), body: await enrolled.json() },
    201,
    CredentialSourceResponse,
    "enroll OpenAI Source",
  ).data;
  assert.ok(source.type === "static" && source.state === "ready");
  assert.equal(source.config["provider_preset"], "openai");
  assert.deepEqual(source.ref, { kind: "credential_source", namespaceId, id: sourceId });
  assert.equal(source.id, sourceId);
  assert.equal(source.namespaceId, namespaceId);
  const enrollmentBody: unknown = enrolled.request().postDataJSON();
  assert.ok(isRecord(enrollmentBody) && enrollmentBody.secret === material);

  function checkCustody(...saved: unknown[]) {
    assert.equal(pathRequests(requests, "POST", sourcePath).length, 1);
    const other = nonAuthWriteRequests(requests).filter(({ path }) => path !== sourcePath);
    assert.equal(JSON.stringify([source, other, ...saved]).includes(material), false);
    return other.map(({ path }) => path).filter((path) => path !== root + "/agents/plugins");
  }
  return {
    ...box,
    page,
    name,
    root,
    checkCustody,
    auth: { method: "credential_source", sourceId },
  };
}

test("Managed Box submits the admin's Codex model to guided provisioning", async (t) => {
  const { fixture, page, namespaceId, name, root, checkpoints, auth, checkCustody } = await setup(
    t,
    "admin",
  );
  // Disabling Slack needs no account or tool, but leaves a plugin in the submitted plan.
  await openCreateTab(page, "plugins");
  const configure = page.getByRole("button", { name: "Configure plugins", exact: true });
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await configure.click();
  await button("Slack").click();
  await button("Add Slack").click();
  await dialog.getByRole("checkbox", { name: "Enable Slack", exact: true }).uncheck();
  await button("Done").click();
  const blocked = await submitCreateAgent(page, fixture, namespaceId, {
    path: "agents/provision",
    status: 409,
  });
  const rejectedPlan: unknown = blocked.request().postDataJSON();
  assert.ok(isRecord(rejectedPlan));
  assert.deepEqual(rejectedPlan.harnessAuth, auth);
  assert.deepEqual(rejectedPlan.plugins, { "occ-plugin:slack@1.0.1": { enabled: false } });
  const refusal: unknown = await blocked.json();
  assert.ok(isRecord(refusal) && isRecord(refusal.error));
  assert.equal(refusal.error.code, "RESOURCE_CONFLICT");
  const message = String(refusal.error.message);
  assert.match(message, /OpenAI preset and no Connection Template/u);
  assert.match(message, /Remove Agent plugins, including disabled entries/u);
  await page.getByRole("alert").filter({ hasText: message }).waitFor();
  assert.equal(checkpoints.length, 0);

  await openCreateTab(page, "plugins");
  await configure.click();
  await button("Configured plugins").click();
  await button("Slack").click();
  await button("More actions").click();
  await button("Remove Slack").click();
  await button("Done").click();

  // Only PostgreSQL can accept the job. Reach its storage boundary once without
  // substituting a successful Worker response or creating a second draft.
  const response = await submitCreateAgent(page, fixture, namespaceId, {
    path: "agents/provision",
  });
  assert.equal(response.status(), 503, "Model admission must reach the PostgreSQL checkpoint");
  assert.equal(checkpoints.length, 1);
  const [record] = checkpoints;
  assert.ok(record);
  assert.equal(record.namespaceId, namespaceId);
  assert.equal(record.actorId, fixture.principal.id);
  const plan: unknown = response.request().postDataJSON();
  assert.ok(isRecord(plan));
  assert.equal(record.requestId, plan.requestId);
  assert.equal(record.plan.name, name);
  assert.equal(record.plan.development, false);
  assert.equal(record.plan.executionMode, "dedicated");
  assert.deepEqual(record.plan.harnessAuth, auth);
  assert.deepEqual(record.plan.plugins ?? {}, {});
  assert.deepEqual(checkCustody(record, refusal), [
    root + "/agents/validate",
    root + "/agents/provision",
    root + "/agents/provision",
  ]);
});

test("Managed Box saves a Namespace member's draft at 390px without deploying", async (t) => {
  const box = await setup(t, "member", false);
  const { fixture, page, namespaceId, name, root, checkpoints, state, auth, checkCustody } = box;
  const created = await createAgentThroughForm(page, fixture, namespaceId);
  await page.waitForURL(
    (url) =>
      url.pathname.endsWith(`/agents/${created.id}`) &&
      url.searchParams.get("revision") === "draft",
  );
  const saved = await state.read(async (view) => {
    const agent = await view.agents.findAgent(namespaceId, created.id);
    assert.ok(agent);
    assert.deepEqual(await view.revisions.listRevisionMetadata(namespaceId, agent.id), []);
    return agent;
  });
  const configuration = box.configurationDriver.stored({ namespaceId, id: saved.configurationId });
  assert.ok(configuration);
  assert.equal(saved.name, name);
  assert.equal(saved.servicePrincipalId, created.servicePrincipalId);
  assert.equal(saved.configurationId, created.configurationId);
  assert.equal(saved.executionMode, "dedicated");
  assert.deepEqual(saved.harnessAuth, auth);
  assert.deepEqual(saved.credentialSources, [{ sourceId: auth.sourceId }]);
  assert.deepEqual(saved.plugins ?? {}, {});
  assert.equal(checkpoints.length, 0);
  assert.deepEqual(checkCustody(created, saved, configuration), [
    root + "/agents/validate",
    root + "/agents/validate",
    root + "/configurations",
    root + "/agents",
  ]);
});

test("Managed Box refuses public Git conflicts and saves whole-Agent rules for deployment", async (t) => {
  const { fixture, page: creator, namespaceId, root, state } = await setup(t, "member", false);
  const created = await createAgentThroughForm(creator, fixture, namespaceId);
  // The member creates a draft. Only the administrator may turn on policy editing.
  const { page } = await newPage(t, fixture);
  const base = `${root}/agents/${created.id}/sandbox-policy/networking`;
  await login(page, fixture, detailUrl(fixture, namespaceId, created.id, "draft", "policy"));
  const editing = responseTo(page, "PATCH", fixture.origin + base + "/editing");
  await page.getByRole("switch", { name: "Policy editing" }).click();
  assert.equal((await editing).status(), 200);
  await page.getByRole("button", { name: "Manage rules" }).click();
  const dialog = page.getByRole("dialog");
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  await action("Add rule").press("Enter");
  await dialog.getByText("Whole Agent", { exact: true }).filter({ visible: true }).waitFor();
  assert.equal(await dialog.getByRole("combobox", { name: "Applies to" }).count(), 0);
  assert.equal(await dialog.getByRole("textbox", { name: "Executable path" }).count(), 0);
  const host = dialog.getByRole("textbox", { name: "Destination hostname" });
  assert.equal(await host.evaluate((node) => document.activeElement === node), true);
  // Public Git reserves this destination even if the Installation ceiling delegates it.
  // Show the specific grant conflict in the editor, without committing the draft.
  await host.fill("github.com");
  await action("Add Port ranges").click();
  await dialog.getByLabel("Start port", { exact: true }).fill("443");
  await dialog.getByLabel("End port", { exact: true }).fill("443");
  const preview = responseTo(page, "POST", fixture.origin + base + "/validate");
  await action("Review changes").click();
  const conflict = await preview;
  assert.equal(conflict.status(), 200);
  assert.partialDeepStrictEqual((await conflict.json()).data, {
    success: false,
    error: { details: [{ path: "/additions/0", code: "INVALID_VALUE" }] },
  });
  await dialog
    .getByText(/conflicts with protected GitHub access/)
    .filter({ visible: true })
    .first()
    .waitFor();
  await host.fill("catalog.example.org");
  await dialog.getByLabel("Start port", { exact: true }).fill("8080");
  await dialog.getByLabel("End port", { exact: true }).fill("8080");
  await action("Back to rules").click();
  // The model binding restricts only its own port and keeps Box's HTTPS requirement.
  await action("Add rule").click();
  await host.fill("api.openai.com");
  await action("Add Port ranges").click();
  await dialog.getByLabel("Start port", { exact: true }).fill("443");
  await dialog.getByLabel("End port", { exact: true }).fill("443");
  await action("Review changes").click();
  await dialog.getByText("api.openai.com:443 · POST /v1/responses", { exact: true }).waitFor();
  await dialog.getByText(/Strands Box adds credentials only to matching HTTPS requests/).waitFor();
  await dialog
    .getByText("catalog.example.org:8080", { exact: true })
    .filter({ visible: true })
    .waitFor();
  assert.equal(await action("Save and apply to current revision").count(), 0);
  const save = responseTo(page, "PUT", fixture.origin + base);
  await action("Save for later").click();
  assert.equal((await save).status(), 200);
  await page.getByText(/Deploy a new version to use the saved rules/).waitFor();
  const saved = await state.read((view) => view.sandboxPolicies.find(namespaceId, created.id));
  assert.partialDeepStrictEqual(saved, {
    version: 2,
    additions: [
      { binary: "/**", host: "catalog.example.org", ports: [{ from: 8080, to: 8080 }] },
      { binary: "/**", host: "api.openai.com", ports: [{ from: 443, to: 443 }] },
    ],
  });
  assert.equal(saved?.application, undefined);
});
