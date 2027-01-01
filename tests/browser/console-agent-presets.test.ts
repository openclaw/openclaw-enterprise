/// <reference lib="es2024.promise" />

import { managedRelease } from "../../apps/controller/src/drivers/plugin/managed-catalog.ts";
import {
  enterModelCredential,
  openAdvancedSettings,
  optionValues,
  waitForCreateFormReads,
  submitCreateAgent,
  createAgentThroughForm,
  openCreateTab,
  useDefaultPreset,
} from "./console-agents-ui-test-support.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import type { APIResponse, Dialog, Page, Request } from "playwright";
import type { TSchema } from "typebox";

import { normalizePresetTemplate } from "../../packages/contracts/src/presets.ts";
import {
  WORKSPACE_DEFAULTS,
  WORKSPACE_DEFAULTS_ID,
  type HarnessAuthBinding,
  type Namespace,
  type PluginDriver,
  type Preset,
  type PresetTemplate,
  type PresetVariable,
  type SandboxDriver,
} from "../../packages/contracts/src/index.ts";
import {
  type AgentWire,
  type ConfigurationWire,
  AgentResponse,
  CredentialSourceResponse,
  PresetResponse,
  PresetListResponse,
} from "../../packages/contracts/src/api/resources.ts";

import type { PlatformUnitOfWork } from "../../packages/occ/src/ports/platform-unit-of-work.ts";
import type {
  NamespaceLifecycleBinding,
  PlatformStateStore,
} from "../../packages/occ/src/index.ts";

import {
  CodexPluginDriver,
  OCCPluginDriver,
} from "../../apps/controller/src/drivers/plugin/index.ts";
import {
  createConsoleAppFixture as createBaseConsoleAppFixture,
  backendFixtures,
  fileConsoleApp,
} from "../helpers/console-app.mjs";
import { authenticatedHeaders } from "../helpers/auth-session.ts";
import { consoleStorage } from "../helpers/console-storage.ts";
import { importedPluginPackage } from "../helpers/imported-plugin-package.mjs";
import { installDeviceTokenService } from "../helpers/device-token-service.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { installationControllerOptions } from "../../apps/controller/src/composition/installation-config.ts";
import { gatewayStartupSourceDelivery } from "../../apps/controller/src/composition/token-service.ts";
import { sandboxNamespaceLifecycleBinding } from "../../apps/controller/src/composition/namespace-lifecycle.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { FakeSecretCoreV1Api } from "../helpers/kubernetes-secret-core.ts";
import { completeOpenShellGatewayClient } from "../helpers/openshell-gateway-client.ts";
import {
  openShellNamespaceObjects,
  openShellWorkspaceProtocol,
} from "../helpers/openshell-workspace-protocol.ts";
import {
  buildSandboxInstallation,
  loadSelectedOpenShellAgentInstallation,
} from "../integration/sandbox-driver-installation-fixture.ts";
import { DEDICATED_OPENCLAW_SUPPORT } from "../helpers/sandbox-driver.ts";
import {
  AGENT_READ,
  accessibleDescription,
  accessBindingPostRequests,
  apiRequests,
  consoleViewports,
  detailUrl,
  hasFocus,
  holdRequests,
  inViewport,
  isRecord,
  login,
  nativeValues,
  newPage,
  nonAuthWriteRequests,
  pathRequests,
  publishPluginRelease,
  revokeMemberGrant,
  settlePageRequests,
  waitForEnabled,
  waitForInputValue,
} from "./console-agents-browser-helpers.ts";
import { responseTo } from "./console-action-helpers.ts";
import {
  startedFetches,
  trackSettledFetches,
  waitForIdleFetches,
  waitForSettledFetches,
} from "./console-fetch-accounting.ts";
import { createNativeConsoleFixture, nativeBrowserSupported } from "./console-native-ingress.ts";
import { normalizeProvisioningConfiguration } from "../../packages/occ/src/agent-provisioning.ts";
import { resolveConfiguredHarnessId } from "../../packages/occ/src/index.ts";
import { createRuntimeAuthFixture } from "./console-agents-runtime-auth-fixture.ts";
import { createProxyModelFixture } from "./console-proxy-model-fixture.ts";
import {
  configurationPostRequests,
  createModelConsoleAppFixture,
  routeInstallationWithoutProvisioning,
  agentPostRequests,
  raceAgentName,
} from "./console-agents-test-support.ts";
import {
  AGENT_NAME_CONFLICT,
  callerDenied,
  READ_UNAVAILABLE,
  namespaceListDenied,
  PLUGIN_CREDENTIALS_REJECTED,
  KUBERNETES_ALLOW_USERS_REFUSAL,
} from "../helpers/refusal-text.mjs";
import {
  createHarnessConfiguration,
  nativeAdminGatewayAuth,
} from "../helpers/harness-configuration.ts";
import { liftRestriction, restrict } from "../helpers/iam-grants.ts";
import { within } from "../helpers/wait-for.ts";

type ConsoleFixture = Awaited<ReturnType<typeof createBaseConsoleAppFixture>>;
type FixtureResponse<Data> = Omit<Awaited<ReturnType<ConsoleFixture["request"]>>, "data"> & {
  data: Data;
};
type ModelConfiguration = ConfigurationWire & { values: ReturnType<typeof nativeValues> };

async function createdReply<T extends TSchema>(
  fixture: ConsoleFixture,
  reply: Pick<APIResponse, "status" | "json" | "url">,
  schema: T,
) {
  const status = reply.status();
  const operation = `POST ${new URL(reply.url()).pathname}`;
  assert.equal(status, 201, operation);
  return fixture.fixtureResponse({ status, body: await reply.json() }, 201, schema, operation);
}

async function createPreset(fixture: ConsoleFixture, namespaceId: string, body: unknown) {
  const response = await fixture.request("POST", `/namespaces/${namespaceId}/presets`, { body });
  return fixture.fixtureResponse(response, 201, PresetResponse, "create Preset").data;
}

async function readPreset(fixture: ConsoleFixture, namespaceId: string, presetId: string) {
  const response = await fixture.request("GET", `/namespaces/${namespaceId}/presets/${presetId}`);
  return fixture.fixtureResponse(response, 200, PresetResponse, "read Preset").data;
}

async function defaultPresetSummary(fixture: ConsoleFixture, namespaceId: string) {
  const presets = fixture.fixtureResponse(
    await fixture.request("GET", `/namespaces/${namespaceId}/presets`),
    200,
    PresetListResponse,
    "list Presets",
  ).data;

  const starter = presets.find((preset) => preset.name === "default-codex");
  assert.ok(starter, "the installed default Preset must be listed");
  return starter;
}

// The Preset list returns summaries; the template comes from the exact Preset (finding 1323).
async function presetTemplate(fixture: ConsoleFixture, namespaceId: string, presetId: string) {
  const preset = await readPreset(fixture, namespaceId, presetId);
  return preset.template;
}

const defaultCodexPreset: Pick<Preset, "name" | "template"> = JSON.parse(
  await readFile(new URL("../../deploy/presets/default-codex.json", import.meta.url), "utf8"),
);
// The shipped standard template is the input. Each case can edit only its own copy.
const standardCodexPreset: {
  name: string;
  template: {
    variables: Record<string, PresetVariable>;
    agent: {
      harnessAuth:
        | Extract<HarnessAuthBinding, { method: "credential_source" }>
        | { method: "api_key" | "codex_pat" };
      initialWorkspaceFiles?: Record<string, string>;
    };
  };
} = JSON.parse(
  await readFile(new URL("../../deploy/presets/standard-codex.json", import.meta.url), "utf8"),
);

// Default Presets also select the filesystem Configuration Driver (native value validation).
const createConsoleAppFixture = (
  t: TestContext,
  options: {
    defaultPresets?: (typeof defaultCodexPreset)[];
    filesystemConfiguration?: boolean;
    modelProvider?: import("../../apps/controller/src/drivers/compute/model-provider.ts").ModelProviderConfiguration;
  } = {},
) =>
  createBaseConsoleAppFixture(t, {
    defaultPresets: [defaultCodexPreset],
    dedicatedModelDelivery: () => "direct" as const,
    ...options,
  });

async function presetNamespace(t: TestContext, label: string) {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace(label, { ready: true });
  return { fixture, namespace };
}

async function createTokenServiceConsoleFixture(t: TestContext) {
  const secretDriver = createTestSecretDriver({ id: "console-preset-token-storage" });
  const core = new FakeSecretCoreV1Api();
  const installation = buildSandboxInstallation();
  const runtime = await loadSelectedOpenShellAgentInstallation(t, {
    installation,
    computeId: "console-preset-compute",
    tokenServiceId: "occ",
    core,
    gatewayClient: completeOpenShellGatewayClient(openShellWorkspaceProtocol()),
  });
  const sandbox = runtime.sandboxDriver;
  const delivery = runtime.credentialDeliveryRegistration;
  assert.ok(sandbox);
  assert.ok(delivery);
  const composition = installationControllerOptions(runtime);
  const computeDriver = Object.assign(
    createTestKubernetesComputeDriver("console-preset-compute", {
      gatewayRuntime: true,
      sandboxDriver: sandbox,
    }),
    {
      async ensureNamespace(namespace: Namespace) {
        return { namespaceId: namespace.id, namespaceReady: true };
      },
    },
  );
  // These Source enrollment scenarios exercise ordinary draft creation.
  Object.assign(computeDriver, { agentProvisioning: undefined });
  const placements = new Map<string, string>();
  computeDriver.resolveSandboxNamespace = async (namespace) => {
    let name = placements.get(namespace.id);
    if (name === undefined) {
      name = core.addNamespace(namespace.id);
      placements.set(namespace.id, name);
    }
    return { ...namespace, name };
  };
  computeDriver.resolveSandboxNamespaceContext = async (namespace, signal) => ({
    namespace: await computeDriver.resolveSandboxNamespace(namespace),
    kubernetes: openShellNamespaceObjects(),
    signal,
  });
  const namespaceLifecycleBindings: NamespaceLifecycleBinding[] = [];
  let state: PlatformStateStore | undefined;
  const fixture = await createBaseConsoleAppFixture(t, {
    defaultPresets: [defaultCodexPreset],
    computeDriver,
    secretDriver,
    modelCredentialSourcePresets: composition.modelCredentialSourcePresets,
    modelCredentialPreset: composition.modelCredentialPreset,
    dedicatedModelDelivery: composition.dedicatedModelDelivery,
    driverConfigurations: composition.driverConfigurations,
    namespaceLifecycleBindings,
    wrapState(current: PlatformStateStore) {
      state = current;
      return current;
    },
  });
  await fixture.bootstrap();
  assert.ok(state);
  await installDeviceTokenService(fixture.controller, state, secretDriver, "occ");
  namespaceLifecycleBindings.push(
    sandboxNamespaceLifecycleBinding(computeDriver, sandbox, delivery),
  );
  fixture.controller.installDriver(delivery, ["sandbox", "credential_proxy"]);
  return fixture;
}

test("Preset string variables preserve multiline defaults, edits and restored drafts", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Multiline Preset strings");
  const lf = "# Notes\n- First instruction\n- Second instruction\n";
  const crlf = lf.replaceAll("\n", "\r\n");
  const scenarios = [
    { name: "LF default", value: lf, expected: lf },
    { name: "CRLF default", value: crlf, expected: crlf },
    {
      name: "LF edit",
      value: lf,
      edit: "Edited first\nEdited second\n",
      expected: "Edited first\nEdited second\n",
    },
    {
      name: "CRLF edit",
      value: crlf,
      edit: "Edited first\r\nEdited second\r\n",
      expected: "Edited first\nEdited second\n",
    },
    { name: "Empty override", value: lf, edit: "", expected: "" },
    { name: "Single-line default", value: "One ordinary line", expected: "One ordinary line" },
    { name: "Unedited restored default", value: crlf, restore: true, expected: crlf },
    {
      name: "Edited restored string",
      value: lf,
      edit: "Retained first\nRetained second\n",
      restore: true,
      expected: "Retained first\nRetained second\n",
    },
  ];
  for (const scenario of scenarios) {
    const template = {
      variables: {
        notes: { type: "string", default: scenario.value },
        debounce: { type: "number", default: 0 },
        controlUi: { type: "boolean", default: false },
      },
      agent: { initialWorkspaceFiles: { "USER.md": "{{ vars.notes }}" } },
      configuration: {
        values: {
          messages: { responsePrefix: "{{ vars.notes }}" },
          gateway: {
            reload: { debounceMs: "{{ vars.debounce }}" },
            controlUi: { enabled: "{{ vars.controlUi }}" },
          },
        },
      },
    };
    const preset = await createPreset(fixture, namespace.id, { name: scenario.name, template });

    const { page } = await newPage(t, fixture);
    await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
    const requests = apiRequests(page, fixture.origin);
    await page.getByRole("button", { name: "Create Agent", exact: true }).click();
    await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
    const notes = page.getByLabel("Notes", { exact: true });
    await notes.waitFor();
    if (scenario.edit !== undefined) {
      await notes.fill(scenario.edit);
      await notes.press("Tab");
    }
    if (scenario.restore) {
      await page.goBack();
      await page.getByRole("button", { name: "Create Agent", exact: true }).waitFor();
      await page.goForward();
      await notes.waitFor();
    }
    await page.getByRole("button", { name: "Use Preset", exact: true }).click();
    await openAdvancedSettings(page);
    const values = JSON.parse(
      await page.getByLabel("Configuration JSON", { exact: true }).inputValue(),
    );
    assert.equal(values.messages.responsePrefix, scenario.expected, scenario.name);
    assert.equal(values.gateway.reload.debounceMs, 0, scenario.name);
    assert.equal(values.gateway.controlUi.enabled, false, scenario.name);
    // Workspace textarea edits follow the existing browser LF contract.
    assert.equal(
      await page.getByLabel("USER.md", { exact: true }).inputValue(),
      scenario.expected.replaceAll("\r\n", "\n").replaceAll("\r", "\n"),
      scenario.name,
    );
    assert.deepEqual(nonAuthWriteRequests(requests), [], scenario.name);
    const stored = await readPreset(fixture, namespace.id, preset.id);
    const notesVariable = stored.template.variables?.notes;
    assert.equal(notesVariable?.type, "string");
    assert.equal(notesVariable.default, scenario.value, scenario.name);
  }
});

test("Selecting an existing fallback keeps the referenced model catalog deployable", async (t) => {
  for (const fullReferenceIds of [false, true]) {
    const fixture = await createConsoleAppFixture(t);
    await fixture.bootstrap("Model selection");
    const namespace = await fixture.createNamespace("Fallback choices", { ready: true });
    const ids = ["primary-model", "fallback-one", "fallback-two"] as const;
    const reference = (id: string) => `openai/${id}`;
    const values = {
      agents: {
        defaults: {
          model: { primary: reference(ids[0]), fallbacks: ids.slice(1).map(reference) },
          models: Object.fromEntries(
            ids.map((id) => [
              reference(id),
              {
                agentRuntime: { id: "openclaw" },
                alias: `Saved ${id}`,
                params: { temperature: 0.3 },
              },
            ]),
          ),
        },
      },
      models: {
        providers: {
          openai: {
            baseUrl: "https://models.example.test/v1",
            api: "openai-responses",
            models: ids.map((id) => ({
              id: fullReferenceIds ? reference(id) : id,
              name: id,
              contextWindow: 128000,
              maxTokens: 8192,
              reasoning: true,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            })),
          },
        },
      },
    };
    const preset = await createPreset(fixture, namespace.id, {
      name: "Fallback models",
      template: { configuration: { values }, agent: { executionMode: "embedded" } },
    });

    const { page } = await newPage(t, fixture);
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
    await page.getByRole("button", { name: "Use Preset", exact: true }).click();
    const editor = page.locator("#configuration-json");
    const model = page.getByLabel("Model ID", { exact: true });
    const checkSelection = async (id: string, retained: string[]) => {
      await openCreateTab(page, "basics");
      await model.fill(id);
      await model.press("Tab");
      const selected: typeof values = JSON.parse(await editor.inputValue());
      assert.equal(resolveConfiguredHarnessId(selected), "openclaw");
      assert.equal(selected.agents.defaults.model.primary, reference(id));
      assert.deepEqual(selected.agents.defaults.model.fallbacks, ids.slice(1).map(reference));
      assert.deepEqual(
        selected.models.providers.openai.models.map((entry) =>
          entry.id.includes("/") ? entry.id.split("/").slice(1).join("/") : entry.id,
        ),
        retained,
      );
      for (const fallback of ids.slice(1)) {
        assert.deepEqual(
          selected.agents.defaults.models[reference(fallback)],
          values.agents.defaults.models[reference(fallback)],
        );
        assert.deepEqual(
          selected.models.providers.openai.models.find(
            (entry) => entry.id === fallback || entry.id === reference(fallback),
          ),
          values.models.providers.openai.models.find(
            (entry) => entry.id === fallback || entry.id === reference(fallback),
          ),
        );
      }
      const configuration = await fixture.createConfiguration(namespace.id, selected);
      const reread: FixtureResponse<ConfigurationWire> = await fixture.request(
        "GET",
        `/namespaces/${namespace.id}/configurations/${configuration.id}`,
      );
      assert.equal(reread.status, 200);
      assert.deepEqual(reread.data.values, selected);
      assert.equal(resolveConfiguredHarnessId(reread.data.values), "openclaw");
      return selected;
    };
    const selected = await checkSelection(ids[1], ids.slice(1));
    assert.equal(selected.agents.defaults.models[reference(ids[0])], undefined);
    await checkSelection(ids[2], ids.slice(1));
    // Clearing a text input is a temporary editor state, not permission to drop a fallback.
    await model.fill("");
    await model.press("Tab");
    await checkSelection("another-model", [...ids.slice(1), "another-model"]);
    // An unrelated JSON edit during a temporary clear must not orphan the previous primary.
    await model.fill("");
    await model.press("Tab");
    await openAdvancedSettings(page);
    const pending: typeof values = JSON.parse(await editor.inputValue());
    pending.models.providers.openai.baseUrl = "https://edited-models.example.test/v1";
    await editor.fill(JSON.stringify(pending));
    const edited = await checkSelection("json-replacement", [...ids.slice(1), "json-replacement"]);
    assert.equal(edited.models.providers.openai.baseUrl, "https://edited-models.example.test/v1");
  }
});

test("Changing a Preset model keeps explicit and inherited roster selections deployable", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap("Roster model selection");
  const namespace = await fixture.createNamespace("Roster model choices", { ready: true });
  const reference = (id: string) => `openai/${id}`;
  const original = "primary-model";
  const fallback = "fallback-model";
  const replacement = "replacement-model";
  const policy = (alias: string, temperature: number) => ({
    agentRuntime: { id: "openclaw" },
    alias,
    params: { temperature },
  });
  const initialValues = {
    agents: {
      ownership: "explicit",
      defaults: {
        model: { primary: reference(original), fallbacks: [reference(fallback)] },
        models: {
          [reference(original)]: policy("Default primary", 0.2),
          [reference(fallback)]: policy("Default fallback", 0.3),
        },
      },
      entries: {
        main: {
          model: reference(original),
          models: {
            [reference(original)]: policy("Main primary", 0.4),
            [reference(replacement)]: policy("Main replacement", 0.7),
          },
        },
        assistant: {
          model: { primary: reference(original), fallbacks: [reference(fallback)] },
          models: {
            [reference(original)]: policy("Assistant primary", 0.5),
            [reference(fallback)]: policy("Assistant fallback", 0.6),
            [reference(replacement)]: policy("Assistant replacement", 0.8),
          },
          workspace: "/workspace/synthetic-assistant",
        },
        inherited: {
          models: {
            [reference(original)]: policy("Inherited primary", 0.9),
            [reference(fallback)]: policy("Inherited fallback", 1),
          },
        },
      },
    },
    models: {
      providers: {
        openai: {
          baseUrl: "https://models.example.test/v1",
          api: "openai-responses",
          models: [original, fallback].map((id) => ({
            id,
            name: id,
            contextWindow: 128000,
            maxTokens: 8192,
            reasoning: true,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          })),
        },
      },
    },
  };
  const { model: originalModel, ...defaultSettings } = initialValues.agents.defaults;
  for (const shape of ["default-object", "default-string", "no-default"] as const) {
    const values = {
      ...initialValues,
      agents: {
        ...initialValues.agents,
        defaults: {
          ...defaultSettings,
          ...(shape === "no-default"
            ? {}
            : { model: shape === "default-object" ? originalModel : reference(original) }),
        },
        entries: {
          main: initialValues.agents.entries.main,
          assistant: initialValues.agents.entries.assistant,
          // Without a default model, every entry must explicitly select its primary.
          ...(shape === "no-default"
            ? {}
            : {
                inherited: initialValues.agents.entries.inherited,
                inheritedEmpty: { models: {} },
              }),
        },
      },
    };
    // All explicit entries share the primary; an entry without a model inherits it.
    const baseline = await fixture.createConfiguration(namespace.id, values);
    assert.equal(
      resolveConfiguredHarnessId(normalizeProvisioningConfiguration(baseline).values),
      "openclaw",
    );
    const preset = await createPreset(fixture, namespace.id, {
      name: `Roster models ${shape}`,
      template: { configuration: { values }, agent: { executionMode: "embedded" } },
    });

    const { page } = await newPage(t, fixture);
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
    await page.getByRole("button", { name: "Use Preset", exact: true }).click();
    const model = page.getByLabel("Model ID", { exact: true });
    const editor = page.locator("#configuration-json");
    for (const id of [replacement, "another-model"]) {
      t.diagnostic(`Selecting ${shape} roster primary ${id}`);
      if (id !== replacement) {
        // Clearing is a temporary edit: it must not discard explicit or inherited local policy.
        await model.fill("");
        await model.press("Tab");
        const cleared: typeof values = JSON.parse(await editor.inputValue());
        assert.equal(cleared.agents.entries.main.model, reference(replacement));
        // An edit that leaves every selection unchanged keeps the clear pending: the control must
        // not refill from a roster entry while the defaults select no primary (finding 2342).
        await openAdvancedSettings(page);
        await editor.fill(JSON.stringify(cleared));
        assert.equal(await model.inputValue(), "");
        // The kept draft keeps the clear pending: after navigation, the same edit leaves the
        // control empty too. The marker proves the form was rebuilt from the draft.
        await page.locator("#create-agent-form").evaluate((form: HTMLElement) => {
          form.dataset.kept = "";
        });
        // A read that answers differently on return makes the console rebuild the form from the
        // kept draft instead of mounting the retained view again. Repository discovery's fixed
        // composition 503 is one such answer.
        await page.route(`**/namespaces/${namespace.id}/agents/repository-options`, (route) =>
          route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({
              error: {
                code: "REPOSITORY_OPTIONS_UNAVAILABLE",
                message: "Repository options are unavailable.",
              },
            }),
          }),
        );
        await page.getByRole("link", { name: "← Agents" }).click();
        await page.waitForURL(/\/console\/agents(\?|$)/);
        await page.getByRole("button", { name: "Create Agent", exact: true }).click();
        await page.getByLabel("Agent name", { exact: true }).waitFor();
        assert.equal(await page.locator("#create-agent-form[data-kept]").count(), 0);
        await openAdvancedSettings(page);
        await editor.fill(JSON.stringify(cleared));
        assert.equal(await model.inputValue(), "");
        if (values.agents.entries.inherited) {
          assert.deepEqual(cleared.agents.entries.inherited?.models, {
            [reference(replacement)]: values.agents.entries.inherited.models[reference(original)],
            [reference(fallback)]: values.agents.entries.inherited.models[reference(fallback)],
          });
        }
      }
      await openCreateTab(page, "basics");
      await model.fill(id);
      await model.press("Tab");
      const selected: typeof values = JSON.parse(await editor.inputValue());
      const configuration = await fixture.createConfiguration(namespace.id, selected);
      const reread: FixtureResponse<ConfigurationWire> = await fixture.request(
        "GET",
        `/namespaces/${namespace.id}/configurations/${configuration.id}`,
      );
      assert.equal(reread.status, 200);
      assert.deepEqual(reread.data.values, selected);
      // Saving the form's output must retain the common primary required by deployment admission.
      assert.equal(resolveConfiguredHarnessId(reread.data.values), "openclaw");
      assert.deepEqual(
        selected.agents.defaults.model,
        shape === "default-object"
          ? { primary: reference(id), fallbacks: [reference(fallback)] }
          : reference(id),
      );
      assert.equal(selected.agents.entries.main.model, reference(id));
      assert.deepEqual(selected.agents.entries.main.models, {
        [reference(id)]: values.agents.entries.main.models[reference(replacement)],
      });
      assert.deepEqual(selected.agents.entries.assistant, {
        ...values.agents.entries.assistant,
        model: { primary: reference(id), fallbacks: [reference(fallback)] },
        models: {
          [reference(id)]: values.agents.entries.assistant.models[reference(replacement)],
          [reference(fallback)]: values.agents.entries.assistant.models[reference(fallback)],
        },
      });
      assert.deepEqual(
        selected.agents.entries.inherited,
        values.agents.entries.inherited
          ? {
              models: {
                [reference(id)]: values.agents.entries.inherited.models[reference(original)],
                [reference(fallback)]: values.agents.entries.inherited.models[reference(fallback)],
              },
            }
          : undefined,
      );
      assert.deepEqual(
        selected.agents.entries.inheritedEmpty,
        shape === "no-default" ? undefined : { models: {} },
      );
      assert.deepEqual(selected.agents.defaults.models, {
        [reference(id)]: values.agents.defaults.models[reference(original)],
        [reference(fallback)]: values.agents.defaults.models[reference(fallback)],
      });
      const provider = selected.models.providers.openai;
      assert.deepEqual(
        provider.models.map((entry) => entry.id),
        [id, fallback],
      );
      assert.deepEqual(provider.models[1], values.models.providers.openai.models[1]);
      assert.equal(provider.baseUrl, values.models.providers.openai.baseUrl);
      assert.equal(provider.api, values.models.providers.openai.api);
    }
  }
});

test("Main-only Preset models create drafts through the regular Agent APIs", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap("Main-only roster creation");
  const namespace = await fixture.createNamespace("Main-only roster", { ready: true });
  const original = "openai/primary-model";
  const replacement = "openai/replacement-model";
  const base = nativeValues("main-only-model", { providerModel: "primary-model" });
  const localPolicy = {
    agentRuntime: { id: "openclaw" },
    alias: "Main model",
    params: { temperature: 0.4 },
  };
  const modelSource = await fixture.createStaticSource(
    namespace.id,
    "Main model key",
    "synthetic-main-only-model-key",
  );
  for (const scenario of ["edited-default", "unchanged-entry", "advanced-entry"] as const) {
    const expected = scenario === "unchanged-entry" ? original : replacement;
    t.diagnostic(`Creating ${scenario} main-only draft`);
    const values = {
      ...base,
      agents: {
        ...base.agents,
        defaults:
          scenario !== "edited-default"
            ? { models: base.agents.defaults.models }
            : base.agents.defaults,
        entries: { main: { model: original, models: { [original]: localPolicy } } },
      },
    };
    assert.equal(resolveConfiguredHarnessId(values), "openclaw");
    const template = {
      agent: { name: `Main-only ${scenario}`, executionMode: "embedded" },
      configuration: { values },
    };
    const preset = await createPreset(fixture, namespace.id, {
      name: `Main-only ${scenario}`,
      template,
    });

    const { page } = await newPage(t, fixture);
    const requests = apiRequests(page, fixture.origin);
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
    await page.getByRole("button", { name: "Use Preset", exact: true }).click();
    const model = page.getByLabel("Model ID", { exact: true });
    assert.equal(await model.inputValue(), "primary-model");
    if (scenario === "edited-default") {
      await model.fill("replacement-model");
      await model.press("Tab");
    }
    if (scenario === "advanced-entry") {
      await openAdvancedSettings(page);
      // This is a valid entry-only edit: change both the primary and its catalog references.
      await page
        .getByLabel("Configuration JSON", { exact: true })
        .fill(JSON.stringify(values).replaceAll("primary-model", "replacement-model"));
    }
    await openCreateTab(page, "basics");
    await page.getByLabel("Model credential", { exact: true }).selectOption(modelSource.id);
    await waitForCreateFormReads(page);
    const preflight = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/validate`,
      { timeout: 15_000 },
    );
    const createdResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents`,
      { timeout: 15_000 },
    );
    const outcomes = Promise.all([preflight, createdResponse]);
    await page.getByRole("button", { name: "Create Agent", exact: true }).click();
    const [validation, agentResponse] = await outcomes.catch(async (error) => {
      t.diagnostic(
        `${scenario} visible alerts: ${await page.getByRole("alert").allTextContents()}`,
      );
      t.diagnostic(
        `${scenario} create requests: preflight=${pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/validate`).length}, configuration=${configurationPostRequests(requests, namespace.id).length}, agent=${agentPostRequests(requests, namespace.id).length}`,
      );
      throw error;
    });
    assert.equal(validation.status(), 204);
    assert.equal(agentResponse.status(), 201);
    const created: AgentWire = (await agentResponse.json()).data;
    assert.equal(created.executionMode, "embedded");
    assert.equal(created.activeRevisionId ?? null, null);
    const saved: FixtureResponse<ConfigurationWire> = await fixture.request(
      "GET",
      `/namespaces/${namespace.id}/configurations/${created.configurationId}`,
    );
    assert.equal(saved.status, 200);
    const persisted = saved.data.values as typeof values;
    assert.equal(
      "model" in persisted.agents.defaults ? persisted.agents.defaults.model : undefined,
      scenario === "edited-default" ? expected : undefined,
    );
    assert.equal(persisted.agents.entries.main.model, expected);
    assert.deepEqual(persisted.agents.entries.main.models, { [expected]: localPolicy });
    assert.equal(resolveConfiguredHarnessId(persisted), "openclaw");
    assert.equal(
      pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/validate`).length,
      1,
    );
    assert.equal(configurationPostRequests(requests, namespace.id).length, 1);
    assert.equal(agentPostRequests(requests, namespace.id).length, 1);
    // This workflow saves a draft; it does not dispatch a deployment or provisioning job.
    assert.equal(
      pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/provision`).length,
      0,
    );
    assert.equal(
      pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/${created.id}/deploy`)
        .length,
      0,
    );
    const unchanged = await presetTemplate(fixture, namespace.id, preset.id);
    assert.deepEqual(unchanged, template);
  }
});

test("Model clearing preserves enumerable draft content", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Draft merge contents");
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  const requests = apiRequests(page, fixture.origin);
  await useDefaultPreset(page);
  await page.getByLabel("Model", { exact: true }).selectOption("gpt-6-sol");
  await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  await openAdvancedSettings(page);
  const editor = page.getByLabel("Configuration JSON", { exact: true });
  const draft: unknown = JSON.parse(await editor.inputValue());
  assert.ok(isRecord(draft) && isRecord(draft.models));
  const retained = { models: [{ id: "draft-local" }] };
  // This malformed parent has no selected provider catalog. Clearing the model must keep
  // its enumerable contents, leaving admission to reject the unsupported shape on save.
  draft.models.providers = [retained];
  await editor.fill(JSON.stringify(draft));
  const model = page.getByLabel("Model ID", { exact: true });
  await openCreateTab(page, "basics");
  await model.fill("");
  await model.press("Tab");
  const edited: unknown = JSON.parse(await editor.inputValue());
  assert.ok(isRecord(edited) && isRecord(edited.models));
  assert.deepEqual(edited.models.providers, { "0": retained });
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

test("Model edits preserve refusals for invalid Advanced JSON rosters", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap("Invalid roster editing");
  const namespace = await fixture.createNamespace("Invalid roster drafts", { ready: true });
  const original = "openai/primary-model";
  const replacement = "openai/replacement-model";
  const base = nativeValues("invalid-roster", { providerModel: "primary-model" });
  const values = {
    ...base,
    agents: {
      ...base.agents,
      ownership: "explicit",
      entries: { writer: { model: original }, editor: { model: original } },
    },
  };
  assert.equal(resolveConfiguredHarnessId(values), "openclaw");
  const preset = await createPreset(fixture, namespace.id, {
    name: "Invalid roster editing control",
    template: { agent: { executionMode: "embedded" }, configuration: { values } },
  });

  // Each roster is one the resolver refuses, and the control must leave it that way: divergent
  // primaries, an unqualified primary, one with an empty provider or model, a default that names
  // fallbacks but no primary, and an entry that inherits while no default selects a model.
  const scenarios = [
    "divergent",
    "unqualified",
    "empty provider",
    "empty model",
    "fallbacks without a primary",
    "inherited without a default",
  ] as const;
  // One signed-in tab serves every case. Each case loads Create Agent again, which starts a fresh
  // form: the form keeps no draft across a page load.
  const { page } = await newPage(t, fixture);
  const createUrl = `/console/agents/new?namespace=${namespace.id}`;
  await login(page, fixture, createUrl);
  let loaded = true;
  for (const scenario of scenarios) {
    for (const clearFirst of [false, true]) {
      await t.test(
        `${scenario}: ${clearFirst ? "clear then select" : "direct select"}`,
        async () => {
          if (!loaded) {
            await page.goto(new URL(createUrl, fixture.origin).href);
          }
          loaded = false;
          await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
          await page.getByRole("button", { name: "Use Preset", exact: true }).click();
          await openAdvancedSettings(page);
          const invalid = structuredClone(values);
          if (scenario === "divergent") {
            invalid.agents.entries.editor.model = replacement;
            const provider = invalid.models.providers.openai;
            assert.ok(provider);
            const first = provider.models[0];
            assert.ok(first);
            provider.models.push({ ...first, id: "replacement-model", name: "replacement-model" });
          } else if (scenario === "fallbacks without a primary") {
            (invalid.agents.defaults as { model: unknown }).model = { fallbacks: [original] };
          } else if (scenario === "inherited without a default") {
            delete (invalid.agents.defaults as { model?: unknown }).model;
            delete (invalid.agents.entries.editor as { model?: string }).model;
          } else {
            const primary = {
              unqualified: "bare",
              "empty provider": "/bare",
              "empty model": "bare/",
            }[scenario];
            invalid.agents.defaults.model = primary;
            invalid.agents.entries.writer.model = primary;
            invalid.agents.entries.editor.model = primary;
          }
          const refusal = /same primary model|must name each model as|is required when/;
          assert.throws(() => resolveConfiguredHarnessId(invalid), refusal);
          const editor = page.getByLabel("Configuration JSON", { exact: true });
          await editor.fill(JSON.stringify(invalid));
          const model = page.getByLabel("Model ID", { exact: true });
          if (clearFirst) {
            await openCreateTab(page, "basics");
            await model.fill("");
            await model.press("Tab");
          }
          await openCreateTab(page, "basics");
          await model.fill("replacement-model");
          await model.press("Tab");
          // A convenience control must not silently repair an invalid roster's explicit selections.
          const edited = JSON.parse(await editor.inputValue());
          assert.throws(() => resolveConfiguredHarnessId(edited), refusal);
        },
      );
    }
  }
});

test("Runtime-auth Presets retain OpenClaw when changing from Anthropic to OpenAI", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Runtime Preset providers", {
    defaultPresets: [defaultCodexPreset],
  });
  const primary = "anthropic/claude-runtime-model";
  const base = nativeValues("runtime-preset");
  base.agents.defaults.model = primary;
  base.agents.defaults.models = { [primary]: { agentRuntime: { id: "openclaw" } } };
  const providers = {
    anthropic: {
      baseUrl: "https://api.anthropic.com",
      api: "anthropic-messages",
      models: [{ id: "claude-runtime-model", name: "claude-runtime-model" }],
    },
  };
  const values = { ...base, models: { ...base.models, providers } };
  const preset = await createPreset(fixture, namespace.id, {
    name: "Operator-managed credentials",
    template: {
      agent: {
        name: "Runtime provider Agent",
        executionMode: "embedded",
        harnessAuth: { method: "runtime" },
      },
      configuration: { values },
    },
  });

  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
  await page.getByRole("button", { name: "Use Preset" }).click();
  assert.equal(await page.getByLabel("Provider", { exact: true }).inputValue(), "anthropic");
  await page.getByLabel("Provider", { exact: true }).selectOption("openai");
  // SSH's fixed runtime credential binding requires embedded OpenClaw for either provider.
  assert.equal(await page.getByLabel("Harness", { exact: true }).isDisabled(), true);
  assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "openclaw");
  assert.equal(await page.getByLabel("Execution mode").inputValue(), "embedded");
  await page.getByLabel("Model ID", { exact: true }).fill("gpt-4.1");
  await page.getByLabel("Model ID", { exact: true }).press("Tab");
  const created = await createAgentThroughForm(page, fixture, namespace.id);
  assert.equal(created.executionMode, "embedded");
  assert.deepEqual(created.harnessAuth, { method: "runtime" });
  const saved: FixtureResponse<ModelConfiguration> = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${created.configurationId}`,
  );
  assert.equal(saved.data.values.agents.defaults.model, "openai/gpt-4.1");
  assert.deepEqual(saved.data.values.agents.defaults.models["openai/gpt-4.1"]?.agentRuntime, {
    id: "openclaw",
  });
  assert.equal(pathRequests(requests, "POST", `/namespaces/${namespace.id}/secrets`).length, 0);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/models`).length,
    0,
  );
});

// The same operator-managed binding on Kubernetes Compute, which takes an API key or a Credential
// Source for embedded OpenClaw. The Installation's capabilities do not say so, so Create Agent asks Agent
// save's preflight with the Preset's runtime binding once they are read, and refuses the Preset
// up front, naming what an operator changes: the form can change neither the binding nor the
// execution mode the refusal names (finding 2427). Without the binding in the preflight, the form
// saved a Configuration that Agent create then refused, and could no longer edit it.
test("Runtime-auth Presets are refused before anything is saved where Compute refuses them", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Runtime Preset refused");
  const preset = await createPreset(fixture, namespace.id, {
    name: "Operator-managed credentials",
    template: {
      agent: {
        name: "Runtime Agent",
        executionMode: "embedded",
        harnessAuth: { method: "runtime" },
      },
      configuration: { values: nativeValues("runtime-refused") },
    },
  });

  const refusal =
    "This Preset's operator-managed credentials need a Compute Driver that supplies them. Agent setting harnessAuth.method must be credential_source for embedded OpenClaw on Kubernetes Compute. Ask an Installation administrator to change the Preset's harnessAuth or the Compute Driver, or start without a Preset.";
  const validatePath = `/namespaces/${namespace.id}/agents/validate`;
  const createButton = (page: Page) =>
    page.getByRole("button", { name: "Create Agent", exact: true });
  await t.test("up front", async (t) => {
    const { page } = await newPage(t, fixture);
    const requests = apiRequests(page, fixture.origin);
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
    await page.getByRole("button", { name: "Use Preset" }).click();
    const alert = page.getByRole("alert").filter({ hasText: "operator-managed credentials" });
    await alert.waitFor();
    assert.equal(await alert.textContent(), refusal);
    assert.equal(await createButton(page).isDisabled(), true);
    // The only request is the preflight with the Preset's binding; nothing was saved.
    const checks = pathRequests(requests, "POST", validatePath);
    assert.equal(checks.length, 1);
    assert.deepEqual((checks[0]?.body as { harnessAuth?: unknown }).harnessAuth, {
      method: "runtime",
    });
    assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
    assert.equal(agentPostRequests(requests, namespace.id).length, 0);
  });
  // Create Agent pressed before that answer arrives: its own preflight refuses with the same copy,
  // before any write.
  await t.test("at Create Agent", async (t) => {
    const { page } = await newPage(t, fixture);
    const requests = apiRequests(page, fixture.origin);
    const early = await holdRequests(t, page, `${fixture.origin}${validatePath}`, {
      once: true,
      method: "POST",
    });
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
    await page.getByRole("button", { name: "Use Preset" }).click();
    await early.requested;
    const preflight = page.waitForResponse(
      (response) =>
        response.url() === `${fixture.origin}${validatePath}` &&
        response.request().method() === "POST",
    );
    await createButton(page).click();
    const response = await preflight;
    assert.equal(response.status(), 400);
    assert.deepEqual(response.request().postDataJSON().harnessAuth, { method: "runtime" });
    const { meta } = await response.json();
    const feedback = page.getByRole("alert").filter({ hasText: meta.requestId });
    await feedback.waitFor();
    assert.equal(await feedback.textContent(), `${refusal} Request ID: ${meta.requestId}`);
    assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
    assert.equal(agentPostRequests(requests, namespace.id).length, 0);
    early.release();
    await page.getByRole("button", { name: "Create Agent", disabled: true }).waitFor();
  });
});

async function createCodexPluginFixture(t: TestContext, pluginDrivers: readonly PluginDriver[]) {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  fixture.controller.installPluginDrivers(pluginDrivers);
  const namespace = await fixture.createNamespace("Codex Namespace plugins", { ready: true });
  const compute = createTestKubernetesComputeDriver("compute-codex-plugins");
  fixture.controller.registerDriver(compute);
  fixture.controller.selectDriver("compute", compute.id);
  return { fixture, namespace };
}

async function fixedCodexApiKeyPreset(
  fixture: ConsoleFixture,
  namespaceId: string,
  sourceId: string,
) {
  return createPreset(fixture, namespaceId, {
    name: "Dedicated Codex API-key Preset",
    template: {
      agent: {
        name: "Fixed API-key Codex Agent",
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId },
      },
      configuration: { values: nativeValues("fixed-api-key-preset", { harnessId: "codex" }) },
    },
  });
}

function assertCodexCatalog(
  requests: ReturnType<typeof apiRequests>,
  path: string,
  combined = false,
) {
  // Initial form and Preset loads can each prefetch. Neither may send model credentials to OCC.
  const calls = pathRequests(requests, "POST", path);
  assert.ok(calls.length);
  for (const { body } of calls) {
    assert.deepEqual(body, { harnessId: "codex", ...(combined && { catalog: "combined" }) });
  }
}

test("Create Agent selects a published skill on Codex with only the OCC Plugin Driver", async (t) => {
  const { fixture, namespace } = await createCodexPluginFixture(t, [new OCCPluginDriver()]);
  const archiveBase64 = await importedPluginPackage(t, "published marker", { executable: false });
  const digest = await publishPluginRelease(fixture, namespace.id, archiveBase64);

  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "codex");
  assert.equal(await page.getByLabel("Authentication method").inputValue(), "api_key");
  await openCreateTab(page, "plugins");
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  const title = "import-probe";
  await dialog.getByRole("button", { name: title, exact: true }).click();
  await dialog.getByRole("button", { name: "Add " + title, exact: true }).click();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  assert.deepEqual(JSON.parse(await page.locator("#agent-plugins").inputValue()), {
    "occ-plugin:import-probe@1.0.0": { enabled: true, releaseSha256: digest },
  });
  const catalogPath = `/namespaces/${namespace.id}/agents/plugins`;
  assertCodexCatalog(requests, catalogPath);
  assert.deepEqual(pathRequests(requests, "POST", catalogPath + "/details"), []);
});

async function createOpenClawPickerFixture(t: TestContext, pluginDrivers: readonly PluginDriver[]) {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  fixture.controller.installPluginDrivers(pluginDrivers);
  const namespace = await fixture.createNamespace("OpenClaw plugin browsing", { ready: true });
  const sandbox: SandboxDriver = {
    id: "sandbox-plugin-presets",
    capability: "sandbox",
    implementation: "openshell",
    supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
    facets: ["networking", "filesystem", "process"],
    validateWorkspaceSetup() {},
    async provisionHarness() {
      throw new Error("The catalog fixture does not deploy a Harness.");
    },
    async cleanup() {},
  };
  const compute = createTestKubernetesComputeDriver("compute-plugin-presets", {
    sandboxDriver: sandbox,
  });
  for (const selected of [sandbox, compute]) {
    fixture.controller.registerDriver(selected);
    fixture.controller.selectDriver(selected.capability, selected.id);
  }
  return { fixture, namespace };
}

test("Create Agent discovers public MCP tools on OpenClaw and saves per-tool approval", async (t) => {
  const { fixture, namespace } = await createOpenClawPickerFixture(t, [new OCCPluginDriver()]);
  const model = await fixture.createStaticSource(namespace.id, "Model key", randomUUID(), "openai");
  const archive = await importedPluginPackage(t, "reports", {
    executable: false,
    mcpUrl: "https://reports.example.com/mcp",
    publicMcp: true,
    skillName: null,
  });
  const digest = await publishPluginRelease(fixture, namespace.id, archive);
  const pluginId = "occ-plugin:import-probe@1.0.0";
  const title = "import-probe";
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const detailsPath = `/namespaces/${namespace.id}/agents/plugins/details`;
  await page.route(fixture.origin + detailsPath, (route) =>
    route.fulfill({
      json: {
        data: { id: pluginId, name: title, tools: [{ id: "list_reports", name: "list_reports" }] },
      },
    }),
  );
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await page.getByLabel("Harness", { exact: true }).selectOption("openclaw");
  await page.getByLabel("Agent name", { exact: true }).fill("Public reports");
  await page.getByLabel("Model credential", { exact: true }).selectOption(model.id);
  await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  await page.getByLabel("Model ID", { exact: true }).fill("gpt-4.1");
  await page.getByLabel("Model ID", { exact: true }).press("Tab");
  await openCreateTab(page, "plugins");
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  await dialog.getByRole("button", { name: title, exact: true }).click();
  await dialog.getByRole("button", { name: "Add " + title, exact: true }).click();
  const account = dialog.getByRole("combobox", { name: "probe", exact: true });
  assert.equal(await account.inputValue(), "");
  await account.selectOption({ label: "Public (no credentials)" });
  assert.deepEqual(pathRequests(requests, "POST", detailsPath), []);
  await dialog.getByRole("button", { name: "Load tools for " + title, exact: true }).click();
  const tool = dialog.getByRole("checkbox", { name: "list_reports enabled override", exact: true });
  assert.equal(await tool.isChecked(), false);
  await tool.check();
  const row = dialog.locator('details.plugin-tool-row[data-tool="list_reports"]');
  await row.locator("summary").click();
  await row.getByRole("combobox", { name: /approval/i }).selectOption("all_actions");
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  assert.deepEqual(
    pathRequests(requests, "POST", detailsPath).map(({ body }) => body),
    [{ harnessId: "openclaw", pluginId, managedConnection: { slot: "probe", sourceId: null } }],
  );
  const reply = await submitCreateAgent(page, fixture, namespace.id, { status: 201 });
  const created = (await createdReply(fixture, reply, AgentResponse)).data;
  assert.deepEqual(created.plugins, {
    [pluginId]: {
      enabled: true,
      releaseSha256: digest,
      driverPolicy: {
        servers: {
          probe: {
            sourceId: null,
            tools: { list_reports: { approval: "all_actions" } },
          },
        },
      },
    },
  });
});

for (const [kind, fixedPreset] of [
  ["Remote MCP", false],
  ["Skills and remote MCP", true],
] as const) {
  test(`Create Agent configures ${kind} with a Codex API key${fixedPreset ? " from a Preset" : ""}`, async (t) => {
    const { fixture, namespace } = await createCodexPluginFixture(t, [
      new OCCPluginDriver(),
      ...(fixedPreset ? [new CodexPluginDriver()] : []),
    ]);
    const model = await fixture.createStaticSource(
      namespace.id,
      "OpenAI API key",
      randomUUID(),
      "openai",
    );
    const preset = fixedPreset
      ? await fixedCodexApiKeyPreset(fixture, namespace.id, model.id)
      : undefined;
    const archive = await importedPluginPackage(t, "reports marker", {
      mcpUrl: "https://reports.example.com/mcp",
      skillName: fixedPreset ? "reports" : null,
      publicMcp: !fixedPreset,
      executable: false,
    });
    const digest = await publishPluginRelease(fixture, namespace.id, archive);
    const pluginId = "occ-plugin:import-probe@1.0.0";
    const title = "import-probe";
    const template = await fixture.request("POST", "/connection-templates", {
      body: {
        namespaceId: namespace.id,
        displayName: "Reports API",
        mode: "static",
        destinations: [{ methods: ["POST"], host: "reports.example.com", port: 443, path: "/mcp" }],
      },
    });
    assert.equal(template.status, 201);
    const source = fixture.fixtureResponse(
      await fixture.request("POST", `/namespaces/${namespace.id}/credential-sources`, {
        body: {
          name: "Reports account",
          type: "static",
          secret: randomUUID(),
          connectionTemplateId: template.data.id,
        },
      }),
      201,
      CredentialSourceResponse,
      "create Reports account",
    ).data;
    const { page } = await newPage(t, fixture);
    const requests = apiRequests(page, fixture.origin);
    const catalogPath = `/namespaces/${namespace.id}/agents/plugins`;
    const detailsUrl = fixture.origin + catalogPath + "/details";
    // Only the tool list is synthetic. Publication, compatible Sources and Agent save use OCC.
    await page.route(detailsUrl, (route) =>
      route.fulfill({
        json: {
          data: {
            id: pluginId,
            name: title,
            tools:
              route.request().postDataJSON().managedConnection.sourceId === null
                ? [{ id: "get_status", name: "get_status" }]
                : [{ id: "list_reports", name: "list_reports" }],
          },
        },
      }),
    );
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    if (preset) {
      await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
      await page.getByRole("button", { name: "Use Preset" }).click();
    } else {
      await useDefaultPreset(page);
      assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "codex");
      assert.equal(await page.getByLabel("Authentication method").inputValue(), "api_key");
      await page.getByLabel("Agent name", { exact: true }).fill("Reports Agent");
      await page.getByLabel("Model credential", { exact: true }).selectOption(model.id);
      await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
      await page.getByLabel("Model ID", { exact: true }).fill("gpt-5.1");
      await page.getByLabel("Model ID", { exact: true }).press("Tab");
    }
    await openCreateTab(page, "plugins");
    await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
    await dialog.getByRole("button", { name: title, exact: true }).click();
    await dialog.getByRole("heading", { name: kind, exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Add " + title, exact: true }).click();
    const account = dialog.getByRole("combobox", { name: "probe", exact: true });
    const load = dialog.getByRole("button", { name: "Load tools for " + title, exact: true });
    await account.selectOption(source.id);
    await load.click();
    const tool = dialog.getByRole("checkbox", {
      name: "list_reports enabled override",
      exact: true,
    });
    assert.equal(await tool.isChecked(), false);
    await tool.check();
    const row = dialog.locator('details.plugin-tool-row[data-tool="list_reports"]');
    await row.locator("summary").click();
    assert.equal(await row.getByRole("combobox", { name: /approval/i }).isDisabled(), true);
    if (fixedPreset) {
      assert.equal(await account.locator('option[value="public"]').count(), 0);
    } else {
      await account.selectOption({ label: "Public (no credentials)" });
      assert.equal(await tool.count(), 0);
      await load.click();
      const publicTool = dialog.getByRole("checkbox", {
        name: "get_status enabled override",
        exact: true,
      });
      assert.equal(await publicTool.isChecked(), false);
      await publicTool.check();
    }
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    assertCodexCatalog(requests, catalogPath, fixedPreset);
    const credentialed = {
      harnessId: "codex",
      pluginId,
      managedConnection: { slot: "probe", sourceId: source.id },
    };
    const anonymous = {
      harnessId: "codex",
      pluginId,
      managedConnection: { slot: "probe", sourceId: null },
    };
    assert.deepEqual(
      pathRequests(requests, "POST", catalogPath + "/details").map(({ body }) => body),
      fixedPreset ? [credentialed] : [credentialed, anonymous],
    );
    const expected = {
      [pluginId]: {
        enabled: true,
        releaseSha256: digest,
        driverPolicy: {
          servers: {
            probe: fixedPreset
              ? { sourceId: source.id, tools: { list_reports: {} } }
              : { sourceId: null, tools: { get_status: {} } },
          },
        },
      },
    };
    const reply = await submitCreateAgent(page, fixture, namespace.id, { status: 201 });
    const submitted = reply.request().postDataJSON();
    assert.deepEqual(submitted.plugins, expected);
    assert.equal(submitted.pluginApprovers, undefined);
    const created = (await createdReply(fixture, reply, AgentResponse)).data;
    assert.deepEqual(created.plugins, expected);
    assert.deepEqual(created.harnessAuth, { method: "credential_source", sourceId: model.id });
  });
}

test("Create Agent switches catalogs without a model credential and clears selections on Harness change", async (t) => {
  const { fixture, namespace } = await createOpenClawPickerFixture(t, [
    new OCCPluginDriver(),
    new CodexPluginDriver(),
  ]);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);

  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "codex");
  assert.equal(await page.getByLabel("Authentication method").inputValue(), "api_key");
  await openCreateTab(page, "plugins");
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  const catalog = dialog.getByRole("combobox", { name: "Plugin catalog", exact: true });
  await dialog.getByRole("button", { name: "Slack", exact: true }).waitFor();
  assert.equal(await catalog.inputValue(), "combined");
  await catalog.selectOption("default");
  await dialog
    .getByText("Choose a compatible account Credential Source to browse plugins.")
    .waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Load plugins" }).isDisabled(), true);
  assertCodexCatalog(requests, `/namespaces/${namespace.id}/agents/plugins`, true);
  await catalog.selectOption("combined");
  await dialog.getByRole("button", { name: "Slack", exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  // An unprefixed native selection uses the default catalog even when it cannot be browsed.
  await page.locator("summary").filter({ hasText: "Plugin selections JSON" }).click();
  await page.locator("#agent-plugins").fill(
    JSON.stringify({
      "linear@openai-curated-remote": { enabled: true },
    }),
  );
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  assert.equal(await catalog.inputValue(), "default");
  assert.equal(await catalog.isDisabled(), true);
  await dialog.getByRole("button", { name: "Available plugins", exact: true }).click();
  assert.equal(await dialog.getByRole("button", { name: "Load plugins" }).isDisabled(), true);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await openCreateTab(page, "basics");
  await page.getByLabel("Harness", { exact: true }).selectOption("openclaw");
  assert.equal(await page.getByLabel("Execution mode", { exact: true }).inputValue(), "dedicated");
  await openCreateTab(page, "plugins");
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  assert.deepEqual(JSON.parse(await page.locator("#agent-plugins").inputValue()), {});
  await dialog.getByRole("button", { name: "Google Workspace", exact: true }).click();
  await dialog.getByRole("button", { name: "Add Google Workspace", exact: true }).click();
  assert.deepEqual(JSON.parse(await page.locator("#agent-plugins").inputValue()), {
    "occ-plugin:google@2.0.0": {
      enabled: true,
      releaseSha256: managedRelease("occ-plugin:google@2.0.0")?.digest,
    },
  });
});

test("Create Agent clears approvers when the selected Harness has no plugin catalog", async (t) => {
  const fixture = await createConsoleAppFixture(t, {
    defaultPresets: [],
    filesystemConfiguration: true,
  });
  await fixture.bootstrap();
  fixture.controller.installPluginDrivers([new CodexPluginDriver()]);
  const namespace = await fixture.createNamespace("Single catalog", { ready: true });
  const source = await fixture.createStaticSource(
    namespace.id,
    "Catalog key",
    "single-catalog-model-key",
  );
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.locator("#create-agent-form").waitFor();
  await page.getByLabel("Agent name", { exact: true }).fill("OpenClaw without plugins");
  const harness = page.getByLabel("Harness", { exact: true });
  await harness.selectOption("codex");
  await openAdvancedSettings(page);
  const approvers = page.getByLabel("Default plugin approvers mode");
  await openCreateTab(page, "plugins");
  await approvers.selectOption("chosen");
  const people = page.getByRole("combobox", { name: "Default plugin approvers people" });
  await people.fill("UOTHER123");
  await people.press("Enter");
  await page.locator('.channel-directory-chip[data-value="UOTHER123"]').waitFor();
  await openCreateTab(page, "basics");
  await harness.selectOption("openclaw");
  await approvers.waitFor({ state: "hidden" });
  await page.getByLabel("Model credential", { exact: true }).selectOption(source.id);
  await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  await page.getByLabel("Model ID", { exact: true }).fill("gpt-4.1");
  await page.getByLabel("Model ID", { exact: true }).press("Tab");
  const response = await submitCreateAgent(page, fixture, namespace.id, { status: 201 });
  assert.equal(Object.hasOwn(response.request().postDataJSON(), "pluginApprovers"), false);
});

async function waitForCodexPatSource(page: Page, fixture: ConsoleFixture, namespaceId: string) {
  const url = `${fixture.origin}/namespaces/${namespaceId}/credential-sources`;
  const reply = await responseTo(page, "POST", url);
  const { data: source } = await createdReply(fixture, reply, CredentialSourceResponse);
  assert.equal(source.namespaceId, namespaceId);
  assert.equal(source.type, "static");
  assert.deepEqual(source.config, { provider_preset: "codex-pat" });
  assert.equal(source.ref.id, source.id);
  return source;
}

test("Create Agent discovers hosted plugins through a saved TokenService Source", async (t) => {
  const fixture = await createTokenServiceConsoleFixture(t);
  const driver = new CodexPluginDriver();
  fixture.controller.registerDriver(driver);
  fixture.controller.selectDriver("plugin", driver.id);
  const namespace = await fixture.createNamespace("Hosted plugin discovery", { ready: true });
  const { page } = await newPage(t, fixture);
  const originalFetch = globalThis.fetch;
  const logoUrl = "https://plugin-images.example.test/calendar.png";
  const brokenLogoUrl = "https://plugin-images.example.test/missing.png";
  const imageRequests: { url: string; headers: Record<string, string> }[] = [];
  // The public image host is the only browser request substituted; the real CSP and image loader run.
  await page.route("https://plugin-images.example.test/**", async (route) => {
    imageRequests.push({ url: route.request().url(), headers: await route.request().allHeaders() });
    await route.fulfill(
      route.request().url() === logoUrl
        ? {
            contentType: "image/png",
            body: Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9foAAAAASUVORK5CYII=",
              "base64",
            ),
          }
        : { status: 404, body: "Image unavailable" },
    );
  });
  let failTools = true;
  let holdPrefetch = true;
  const prefetchRelease = Promise.withResolvers<void>();
  const detailStarted = Promise.withResolvers<void>();
  const detailRelease = Promise.withResolvers<void>();
  const searchStarted = Promise.withResolvers<void>();
  const searchRelease = Promise.withResolvers<void>();
  const hosted = (name: string, overrides: { status?: string; disabled_reason?: string } = {}) => ({
    id: `remote-${name}`,
    name,
    scope: "GLOBAL",
    status: "ENABLED",
    installation_policy: "AVAILABLE",
    release: {
      display_name: name === "calendar" ? "Calendar" : name,
      description: "Hosted plugin",
      interface: {
        short_description: "Hosted tools",
        ...(name === "calendar"
          ? {
              logo_url: logoUrl,
              website_url: "https://calendar.example/",
              privacy_policy_url: "https://calendar.example/privacy",
              terms_of_service_url: "https://calendar.example/terms",
            }
          : {}),
        ...(name === "plugin-0" ? { composer_icon_url: brokenLogoUrl } : {}),
      },
      requires_local_executor: false,
      app_ids: ["app_calendar", "app_shared"],
      skills: [],
      mcp_servers: [],
    },
    ...overrides,
  });
  const upstreamCalls: { path: string; token: string | null }[] = [];
  // Only external HTTP is simulated. Browser, OCC auth/routes, and the selected Driver are real.
  t.mock.method(globalThis, "fetch", async (...[input, options]: Parameters<typeof fetch>) => {
    const url = new URL(input instanceof globalThis.Request ? input.url : input);
    if (!["auth.openai.com", "chatgpt.com"].includes(url.hostname)) {
      return originalFetch(input, options);
    }
    const headers = new Headers(options?.headers);
    const token = headers.get("authorization");
    upstreamCalls.push({ path: url.pathname, token });
    if (url.hostname === "auth.openai.com") {
      return Response.json({
        chatgpt_account_id: "account-plugin-test",
        chatgpt_account_is_fedramp: false,
      });
    }
    assert.equal(headers.get("ChatGPT-Account-ID"), "account-plugin-test");
    assert.equal(headers.get("OAI-Product-Sku"), "codex");
    if (url.pathname.endsWith("/plugins/search")) {
      assert.equal(url.searchParams.get("scope"), "GLOBAL");
      assert.equal(url.searchParams.get("limit"), "20");
      const q = url.searchParams.get("q");
      if (q === "slow") {
        searchStarted.resolve();
        await searchRelease.promise;
        return Response.json({
          plugins: [hosted("Stale-result")],
          pagination: { next_page_token: null },
        });
      }
      assert.equal(q, "linear");
      const cursor = url.searchParams.get("pageToken");
      assert.ok(cursor === null || cursor === "linear-page-two");
      return Response.json({
        plugins: [hosted(cursor ? "Linear-tools" : "Linear")],
        pagination: { next_page_token: cursor ? null : "linear-page-two" },
      });
    }
    if (url.pathname.endsWith("/plugins/list")) {
      assert.equal(url.searchParams.get("scope"), "GLOBAL");
      if (holdPrefetch) {
        holdPrefetch = false;
        await prefetchRelease.promise;
      }
      return Response.json({
        plugins: url.searchParams.has("pageToken")
          ? [hosted("Documents")]
          : [
              hosted("Admin-disabled", {
                status: "DISABLED_BY_ADMIN",
                disabled_reason: "disabled_by_admin",
              }),
              hosted("calendar"),
              ...Array.from({ length: 18 }, (_, index) => hosted(`plugin-${index}`)),
            ],
        pagination: { next_page_token: url.searchParams.has("pageToken") ? null : "page-two" },
      });
    }
    if (url.pathname.endsWith("/plugins/remote-Admin-disabled")) {
      return Response.json(
        hosted("Admin-disabled", {
          status: "DISABLED_BY_ADMIN",
          disabled_reason: "disabled_by_admin",
        }),
      );
    }
    if (url.pathname.endsWith("/plugins/remote-calendar")) {
      if (failTools) {
        detailStarted.resolve();
        await detailRelease.promise;
      }
      return Response.json(hosted("calendar"));
    }
    assert.equal(url.pathname, "/backend-api/ps/apps/batch");
    assert.ok(
      typeof options?.body === "string",
      "the batch body must contain the requested app IDs",
    );
    assert.deepEqual(JSON.parse(options.body), {
      app_ids: ["app_calendar", "app_shared"],
      include_tools: true,
    });
    if (failTools) {
      return new Response("private upstream response and token must not reach browser", {
        status: 403,
      });
    }
    return Response.json({
      apps: ["app_calendar", "app_shared"].map((id) => ({
        id,
        status: "ENABLED",
        tools: [
          {
            name: "events/list",
            title: "List events",
            description: "Read events",
            is_enabled: true,
            is_read_only: true,
          },
        ],
      })),
    });
  });
  t.after(() => prefetchRelease.resolve());
  t.after(() => detailRelease.resolve());
  t.after(() => searchRelease.resolve());
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await page.getByLabel("Authentication method", { exact: true }).selectOption("codex_pat");
  await page.getByLabel("Agent name", { exact: true }).fill("Hosted catalog Agent");
  const [{ ref: sourceRef }] = await Promise.all([
    waitForCodexPatSource(page, fixture, namespace.id),
    enterModelCredential(page, "at-browser-plugin-one"),
  ]);
  assert.match(sourceRef.id, /^cs_/);
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  assert.equal(await dialog.isVisible(), false);
  const brokenImageRequest = page.waitForRequest(brokenLogoUrl);
  await openCreateTab(page, "plugins");
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  await dialog.getByRole("status").filter({ hasText: "Loading available plugins…" }).waitFor();
  prefetchRelease.resolve();
  async function closePluginDialog() {
    // The close handler restores focus; wait for it before using another credential control.
    const closed = dialog.evaluate(
      (node) => new Promise((resolve) => node.addEventListener("close", resolve, { once: true })),
    );
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    await closed;
  }
  const calendar = dialog.getByRole("button", { name: "Calendar", exact: true });
  await calendar.waitFor();
  // Opening during prefetch shares its request instead of starting another first-page read.
  assert.deepEqual(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/plugins`).map(
      ({ body }) => body,
    ),
    [{ harnessId: "codex", credentialSource: sourceRef }],
  );
  const setup = dialog.locator(".plugin-access-help");
  const setupDisclosure = setup.locator("summary");
  const nextPage = dialog.getByRole("button", { name: "Next page", exact: true });
  // Short windows must leave an entire catalog choice readable, not a thin strip of its border.
  // The browser region can scroll, with setup guidance either collapsed or expanded.
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1440, height: 480 },
    { width: 390, height: 844 },
    { width: 390, height: 640 },
  ]) {
    await page.setViewportSize(viewport);
    for (const expanded of [false, true]) {
      if (expanded) {
        await setupDisclosure.press("Enter");
      }
      await calendar.scrollIntoViewIfNeeded();
      assert.equal(
        await calendar.evaluate((node) => {
          const list = node.closest(".plugin-list");
          const browser = node.closest(".plugin-browser");
          if (!list || !browser) {
            return false;
          }
          const bounds = node.getBoundingClientRect();
          const listBounds = list.getBoundingClientRect();
          const browserBounds = browser.getBoundingClientRect();
          const target = node.ownerDocument.elementFromPoint(
            bounds.x + bounds.width / 2,
            bounds.y + bounds.height / 2,
          );
          // Native scrolling rounds its offsets to CSS pixels.
          return (
            bounds.top >= Math.max(listBounds.top, browserBounds.top) - 1 &&
            bounds.bottom <= Math.min(listBounds.bottom, browserBounds.bottom) + 1 &&
            node.contains(target)
          );
        }),
        true,
        `A complete catalog choice must remain readable at ${viewport.width}x${viewport.height} with setup ${expanded ? "expanded" : "collapsed"}`,
      );
      if (expanded) {
        await setupDisclosure.press("Enter");
      }
    }
    await nextPage.scrollIntoViewIfNeeded();
    assert.equal(
      await nextPage.evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        const target = node.ownerDocument.elementFromPoint(
          bounds.x + bounds.width / 2,
          bounds.y + bounds.height / 2,
        );
        return node.contains(target);
      }),
      true,
      "Catalog pagination must be reachable without scrolling the whole dialog",
    );
  }
  const boundary = setup.getByText(
    "Catalog availability does not verify app connections or grant access. Configure credentials and app access before deployment.",
    { exact: true },
  );
  await boundary.waitFor();
  assert.equal(await setup.getByText(/Service accounts/).isVisible(), false);
  await setupDisclosure.focus();
  await setupDisclosure.press("Enter");
  await setup.getByText(/Service accounts/).waitFor();
  assert.match(await setup.innerText(), /App connection status is not verified/);
  for (const [name, href] of [
    ["Manage workspace plugins", "https://chatgpt.com/admin/plugins?catalog=GLOBAL"],
    ["Service account credentials", "https://admin.openai.com/"],
    [
      "OCE plugin setup",
      "https://github.com/openclaw/openclaw-enterprise/blob/main/docs/reference/drivers/plugin-bundled.md#selection-and-catalogs",
    ],
  ] as const) {
    const link = setup.getByRole("link", { name, exact: true });
    assert.equal(await link.getAttribute("href"), href);
    assert.equal(await link.getAttribute("target"), "_blank");
    assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
  }
  // Expanded instructions leave a short browser region; wheel scrolling still reaches its actions.
  const pluginBrowser = dialog.locator(".plugin-browser");
  // Wheel over the browser's tabs so the catalog's own scroller does not consume the gesture.
  await pluginBrowser.locator(".plugin-tabs").hover();
  const beforeScroll = await pluginBrowser.evaluate((node) => node.scrollTop);
  await page.mouse.wheel(0, 320);
  await page.waitForFunction(({ node, before }) => node !== null && node.scrollTop > before, {
    node: await pluginBrowser.elementHandle(),
    before: beforeScroll,
  });
  assert.equal(
    await nextPage.evaluate((node) => {
      const bounds = node.getBoundingClientRect();
      const target = node.ownerDocument.elementFromPoint(
        bounds.x + bounds.width / 2,
        bounds.y + bounds.height / 2,
      );
      return node.contains(target);
    }),
    true,
    "Catalog pagination must remain reachable with setup instructions expanded",
  );
  await setupDisclosure.press("Enter");
  await setup.getByRole("link", { name: "Service account credentials", exact: true }).waitFor({
    state: "hidden",
  });
  await boundary.waitFor();
  await page.setViewportSize({ width: 1280, height: 720 });
  // Unavailable guidance stays out of the row layout and is reachable without opening details.
  const unavailableRow = dialog.locator(".plugin-list-row").filter({
    has: page.getByRole("button", {
      name: "Admin-disabled",
      description:
        /^Unavailable Disabled by a ChatGPT workspace administrator.*Manage workspace plugins$/,
      exact: true,
    }),
  });
  assert.equal(await unavailableRow.count(), 1);
  const rowReason = unavailableRow.locator(".plugin-unavailable");
  assert.equal(await rowReason.isVisible(), false);
  const rowPopover = unavailableRow.locator(".plugin-unavailable-popover");
  const unavailableHelp = unavailableRow.getByRole("button", {
    name: "Why Admin-disabled is unavailable",
    exact: true,
  });
  const rowHeight = await unavailableRow.evaluate((node) => node.getBoundingClientRect().height);
  await unavailableHelp.focus();
  await unavailableHelp.press("Enter");
  await rowPopover.waitFor({ state: "visible" });
  assert.equal(
    await unavailableRow.evaluate((node) => node.getBoundingClientRect().height),
    rowHeight,
  );
  assert.match(await rowReason.innerText(), /Disabled by a ChatGPT workspace administrator/);
  const rowHelp = unavailableRow.getByRole("link", {
    name: "Manage workspace plugins",
    exact: true,
  });
  assert.equal(
    await rowHelp.getAttribute("href"),
    "https://chatgpt.com/admin/plugins?catalog=GLOBAL",
  );
  assert.equal(await rowHelp.getAttribute("target"), "_blank");
  assert.equal(await rowHelp.getAttribute("rel"), "noopener noreferrer");
  assert.equal(await rowHelp.evaluate((node) => node.closest("button") === null), true);
  await page.keyboard.press("Tab");
  assert.equal(await rowHelp.evaluate((node) => node === node.ownerDocument.activeElement), true);
  await page.keyboard.press("Escape");
  await rowPopover.waitFor({ state: "hidden" });
  assert.equal(await dialog.isVisible(), true);
  assert.equal(
    await unavailableHelp.evaluate((node) => node === node.ownerDocument.activeElement),
    true,
  );
  await unavailableHelp.click();
  await rowPopover.waitFor({ state: "visible" });
  await dialog.getByRole("heading", { name: "Configure plugins", exact: true }).click();
  await rowPopover.waitFor({ state: "hidden" });
  assert.equal(await dialog.isVisible(), true);
  const listLogo = calendar.locator(".plugin-logo img");
  await listLogo.evaluate((image: HTMLImageElement) => image.decode());
  assert.ok(await listLogo.evaluate((image: HTMLImageElement) => image.naturalWidth > 0));
  assert.equal(await listLogo.getAttribute("alt"), "");
  assert.equal(await listLogo.getAttribute("referrerpolicy"), "no-referrer");
  const missingLogo = dialog
    .getByRole("button", { name: "plugin-1", exact: true })
    .locator(".plugin-logo");
  assert.equal(await missingLogo.locator("img").count(), 0);
  assert.equal(await missingLogo.textContent(), "P");
  const brokenLogo = dialog
    .getByRole("button", { name: "plugin-0", exact: true })
    .locator(".plugin-logo");
  await brokenLogo.scrollIntoViewIfNeeded();
  await brokenImageRequest;
  await brokenLogo.locator("img").waitFor({ state: "detached" });
  assert.equal(await brokenLogo.textContent(), "P");
  assert.equal(
    await calendar.evaluate(
      (node, unavailable) =>
        Boolean(
          node.compareDocumentPosition(unavailable) & globalThis.Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      await dialog.getByRole("button", { name: "Admin-disabled", exact: true }).elementHandle(),
    ),
    true,
  );

  const unavailableDetails = page.waitForResponse((response) =>
    response.url().endsWith("/agents/plugins/details"),
  );
  await unavailableRow.getByRole("button", { name: "Admin-disabled", exact: true }).click();
  await unavailableDetails;
  const disabledDetail = dialog.locator(".plugin-detail");
  assert.match(
    await disabledDetail.locator(".plugin-unavailable").innerText(),
    /Disabled by a ChatGPT workspace administrator/,
  );
  assert.equal(
    await disabledDetail
      .getByRole("link", { name: "Manage workspace plugins", exact: true })
      .getAttribute("href"),
    "https://chatgpt.com/admin/plugins?catalog=GLOBAL",
  );

  // Each navigation fetches a server page and replaces the available list.
  await dialog.getByRole("button", { name: "Next page", exact: true }).click();
  await dialog.getByRole("button", { name: "Documents", exact: true }).waitFor();
  assert.equal(await calendar.count(), 0);
  const search = dialog.getByLabel("Search plugins", { exact: true });
  await page.clock.install({ time: new Date("2026-09-27T12:00:00Z") });
  await page.clock.pauseAt(new Date("2026-09-27T12:00:01Z"));
  const catalogRequests = () =>
    requests.filter((request) => request.path.endsWith("/agents/plugins"));
  const beforeTyping = catalogRequests().length;
  // Typing coalesces into one catalog search 300 ms after the last edit, without the old cursor.
  await search.fill("lin");
  await dialog.getByRole("status").filter({ hasText: "Searching plugins…" }).waitFor();
  assert.equal(
    await dialog
      .getByText(
        /^(No plugins were returned\.|Load plugins to browse available choices\.|To add a plugin by ID, choose Done and edit Plugin selections JSON\.)$/,
      )
      .count(),
    0,
  );
  await page.clock.runFor(200);
  await search.fill("linear");
  await page.clock.runFor(299);
  assert.equal(catalogRequests().length, beforeTyping);
  await page.clock.runFor(1);
  await dialog.getByRole("button", { name: "Linear", exact: true }).waitFor();
  assert.deepEqual(
    catalogRequests()
      .slice(beforeTyping)
      .map((request) => request.body),
    [{ harnessId: "codex", credentialSource: sourceRef, q: "linear" }],
  );
  assert.equal(
    await dialog.getByRole("button", { name: "Previous page", exact: true }).isDisabled(),
    true,
  );
  await dialog.getByRole("button", { name: "Next page", exact: true }).click();
  await dialog.getByRole("button", { name: "Linear-tools", exact: true }).waitFor();
  assert.equal(await search.inputValue(), "linear");
  await dialog.getByRole("button", { name: "Previous page", exact: true }).click();
  await dialog.getByRole("button", { name: "Linear", exact: true }).waitFor();
  // An older request is canceled as soon as input changes, including during the debounce window.
  const staleSearchCanceled = page.waitForEvent("requestfailed", {
    predicate: (request) =>
      request.url().endsWith("/agents/plugins") && request.postDataJSON()?.q === "slow",
  });
  await search.fill("slow");
  await page.clock.runFor(300);
  await within(searchStarted.promise, "the held upstream plugin search");
  await dialog.getByRole("status").filter({ hasText: "Searching plugins…" }).waitFor();
  assert.equal(
    await dialog
      .getByText(
        /^(No plugins were returned\.|Load plugins to browse available choices\.|To add a plugin by ID, choose Done and edit Plugin selections JSON\.)$/,
      )
      .count(),
    0,
  );
  await search.fill("linear");
  await staleSearchCanceled;
  searchRelease.resolve();
  const beforeReplacement = catalogRequests().length;
  await page.clock.runFor(299);
  assert.equal(catalogRequests().length, beforeReplacement);
  assert.equal(await dialog.getByRole("button", { name: "Stale-result", exact: true }).count(), 0);
  await page.clock.runFor(1);
  await dialog.getByRole("button", { name: "Linear", exact: true }).waitFor();
  // Enter bypasses the delay; it also cancels the scheduled request instead of duplicating it.
  await search.fill("");
  await search.press("Enter");
  await calendar.waitFor();
  const afterEnter = catalogRequests().length;
  await page.clock.runFor(300);
  assert.equal(catalogRequests().length, afterEnter);
  assert.equal(
    await dialog.getByRole("button", { name: "Previous page", exact: true }).isDisabled(),
    true,
  );

  // Selecting a plugin loads its tools; a rejected upstream body stays private and is retryable.
  await calendar.click();
  await within(detailStarted.promise, "the held upstream plugin detail read");
  await dialog.getByRole("status").filter({ hasText: "Loading tools…" }).waitFor();
  assert.equal(await dialog.getByText(/^Tool list unavailable\./).count(), 0);
  assert.equal(
    await dialog.getByText("Load tools to check this plugin before selecting it.").count(),
    0,
  );
  const heading = dialog.getByRole("heading", { name: "Calendar", exact: true });
  // Loading and completion replace the detail pane without losing the keyboard entry point.
  try {
    assert.equal(await heading.evaluate((node) => node === node.ownerDocument.activeElement), true);
  } finally {
    detailRelease.resolve();
  }
  // The request ID uses the one label every console failure uses (finding 2538).
  await dialog.getByText(`${PLUGIN_CREDENTIALS_REJECTED} Request ID: req_`).waitFor();
  assert.equal(await heading.evaluate((node) => node === node.ownerDocument.activeElement), true);
  assert.equal((await dialog.textContent())?.includes("private upstream response"), false);
  failTools = false;
  await dialog.getByRole("button", { name: "Retry tools for Calendar", exact: true }).click();
  await dialog.locator('details.plugin-tool-row[data-tool="app_calendar/events%2Flist"]').waitFor();
  assert.equal(
    await dialog.locator('details.plugin-tool-row[data-tool="app_shared/events%2Flist"]').count(),
    1,
  );
  assert.equal(await dialog.getByText(PLUGIN_CREDENTIALS_REJECTED).count(), 0);
  const detailLogo = dialog.locator(".plugin-detail-header .plugin-logo img");
  await detailLogo.evaluate((image: HTMLImageElement) => image.decode());
  assert.ok(await detailLogo.evaluate((image: HTMLImageElement) => image.naturalWidth > 0));
  assert.equal(await detailLogo.getAttribute("alt"), "");
  assert.equal(await detailLogo.getAttribute("referrerpolicy"), "no-referrer");
  for (const [name, href] of [
    ["Website", "https://calendar.example/"],
    ["Privacy policy", "https://calendar.example/privacy"],
    ["Terms of service", "https://calendar.example/terms"],
  ] as const) {
    const link = dialog.getByRole("link", { name, exact: true });
    assert.equal(await link.getAttribute("href"), href);
    assert.equal(await link.getAttribute("target"), "_blank");
    assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
  }
  await dialog.getByRole("button", { name: "Add Calendar", exact: true }).click();
  const selected = { "codex-plugin:calendar@openai-curated-remote": { enabled: true } };
  assert.deepEqual(JSON.parse(await page.locator("#agent-plugins").inputValue()), selected);
  await dialog.getByRole("button", { name: "Configured plugins", exact: true }).click();
  await dialog.getByRole("button", { name: "Calendar", exact: true }).waitFor();
  const beforeLocalFilter = catalogRequests().length;
  const configuredSearch = dialog.getByLabel("Filter configured plugins", { exact: true });
  await configuredSearch.fill("missing");
  assert.equal(await calendar.count(), 0);
  await configuredSearch.fill("cal");
  await calendar.waitFor();
  await page.clock.runFor(300);
  assert.equal(catalogRequests().length, beforeLocalFilter);
  await dialog.getByRole("button", { name: "Available plugins", exact: true }).click();
  // Closing the picker drops a scheduled search; reopening explicitly loads the retained query.
  await search.fill("linear");
  await closePluginDialog();
  await page.clock.runFor(300);
  assert.equal(catalogRequests().length, beforeLocalFilter);
  const reminder = page.locator(".plugin-setup-reminder");
  assert.equal(await reminder.isVisible(), true);
  await reminder
    .getByText("Check plugin access and credentials before deployment", { exact: true })
    .click();
  await reminder.getByText(/App connection status is not verified/).waitFor();
  assert.equal(
    await reminder
      .getByRole("link", { name: "Service account credentials", exact: true })
      .getAttribute("href"),
    "https://admin.openai.com/",
  );
  assert.deepEqual(JSON.parse(await page.locator("#agent-plugins").inputValue()), selected);
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  await dialog.getByRole("button", { name: "Linear", exact: true }).waitFor();
  await search.fill("");
  await search.press("Enter");
  await calendar.waitFor();

  await closePluginDialog();
  assert.ok(upstreamCalls.some(({ token }) => token === "Bearer at-browser-plugin-one"));
  const discoveryRequests = requests.filter(({ path }) =>
    /\/agents\/plugins(?:\/details)?$/.test(path),
  );
  assert.ok(discoveryRequests.length > 0);
  for (const { body } of discoveryRequests) {
    assert.ok(isRecord(body));
    assert.deepEqual(body.credentialSource, sourceRef);
    assert.doesNotMatch(JSON.stringify(body), /at-browser-plugin/);
  }
  assert.ok(imageRequests.some((request) => request.url === logoUrl));
  assert.ok(imageRequests.some((request) => request.url === brokenLogoUrl));
  for (const { headers } of imageRequests) {
    for (const name of ["authorization", "referer", "chatgpt-account-id", "oai-product-sku"]) {
      assert.equal(headers[name], undefined);
    }
  }
  assert.doesNotMatch(JSON.stringify(imageRequests), /at-browser-plugin|account-plugin-test/);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    1,
  );
  assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
  assert.equal(agentPostRequests(requests, namespace.id).length, 0);
  assert.equal(
    await page.evaluate(() =>
      JSON.stringify({ ...localStorage, ...sessionStorage }).includes("at-browser-plugin"),
    ),
    false,
  );
});

test("Agent creation edits Preset plugin policies through the modal and persists inherited fields independently", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  fixture.controller.installPluginDrivers([new OCCPluginDriver(), new CodexPluginDriver()]);
  const namespace = await fixture.createNamespace("Plugin policy authoring", { ready: true });
  const source = await fixture.createStaticSource(
    namespace.id,
    "Model key",
    "preset-plugin-model-key",
  );
  const pluginId = "codex-plugin:knowledge@openai-curated-remote";
  const removedPluginId = "codex-plugin:diffs@openai-curated-remote";
  const plugins = {
    [pluginId]: {
      enabled: false,
      toolDefaults: { enabled: true, approval: "provider_default", reviewer: "human" },
      tools: {
        "app_knowledge/search": { enabled: false, approval: "provider_default" },
        "app_knowledge/summarize": { enabled: true, approval: "none" },
        "app_knowledge/unknown-tool": { approval: "provider_default" },
      },
    },
    [removedPluginId]: { enabled: true },
  };
  const preset = await createPreset(fixture, namespace.id, {
    name: "Plugin policies",
    template: {
      agent: {
        name: "Plugin policy Agent",
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: source.id },
        plugins,
      },
      configuration: { values: nativeValues("plugin-policies", { harnessId: "codex" }) },
    },
  });

  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
  await page.getByRole("button", { name: "Use Preset" }).click();
  await openCreateTab(page, "plugins");
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  const catalogPicker = dialog.getByRole("combobox", { name: "Plugin catalog", exact: true });
  assert.equal(await catalogPicker.inputValue(), "default");
  assert.equal(await catalogPicker.isDisabled(), true);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await page.locator("summary").filter({ hasText: "Plugin selections JSON" }).click();
  const json = page.getByLabel("Plugin selections JSON", { exact: true });
  assert.deepEqual(JSON.parse(await json.inputValue()), plugins);

  // Invalid manual input remains recoverable and cannot submit a different policy.
  requests.length = 0;
  await json.fill("{");
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  assert.equal(await json.inputValue(), "{");
  const message = "Invalid JSON at line 1, column 2. Enter a valid JSON object.";
  assert.equal(await page.getByText(message, { exact: true }).isVisible(), true);
  assert.equal(await accessibleDescription(json), message);
  assert.equal(await json.getAttribute("aria-invalid"), "true");
  // The Preset can prefetch the plugin catalog while the operator edits the JSON.
  const catalog = `/namespaces/${namespace.id}/agents/plugins`;
  assert.deepEqual(
    nonAuthWriteRequests(requests).filter(
      (request) => request.method !== "POST" || request.path !== catalog,
    ),
    [],
  );
  await json.fill(JSON.stringify(plugins));
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  await dialog.getByRole("button", { name: "Configured plugins", exact: true }).click();
  await dialog.getByRole("button", { name: pluginId, exact: true }).click();
  const searchTool = dialog.locator('details.plugin-tool-row[data-tool="app_knowledge/search"]');
  await searchTool.locator("summary").click();
  const pluginEnabled = dialog.getByLabel(`Enable ${pluginId}`, { exact: true });
  const toolEnabled = dialog.getByLabel("Enable app_knowledge/search", { exact: true });
  const toolApproval = dialog.getByLabel("app_knowledge/search require approval for", {
    exact: true,
  });
  const toolToggle = dialog.getByLabel("app_knowledge/search enabled override", { exact: true });
  assert.equal(await toolToggle.isDisabled(), true);
  assert.equal(await toolEnabled.isDisabled(), true);
  assert.equal(await toolApproval.isDisabled(), true);
  await pluginEnabled.check();
  await dialog.getByLabel(`${pluginId} tools enabled by default`, { exact: true }).selectOption("");
  assert.deepEqual(JSON.parse(await json.inputValue())[pluginId].toolDefaults, {
    approval: "provider_default",
    reviewer: "human",
  });
  const reviewer = dialog.getByLabel(`${pluginId} default reviewer`, { exact: true });
  assert.deepEqual(
    (await optionValues(reviewer)).map(({ value }) => value),
    ["", "human", "auto"],
  );
  await reviewer.selectOption("");
  assert.deepEqual(JSON.parse(await json.inputValue())[pluginId].toolDefaults, {
    approval: "provider_default",
  });
  await reviewer.selectOption("auto");
  const defaultApproval = dialog.getByLabel(`${pluginId} require approval for`, { exact: true });
  assert.deepEqual(
    (await optionValues(defaultApproval)).map(({ value }) => value),
    ["", "provider_default", "all_actions", "write_actions", "none"],
  );
  await defaultApproval.selectOption("write_actions");

  // Codex advertises plugin-wide reviewers only; tool approval still inherits independently.
  const toolReviewer = dialog.getByLabel("app_knowledge/search reviewer", { exact: true });
  assert.equal(await toolReviewer.isDisabled(), true);
  await searchTool.getByRole("button", { name: "Set reviewer for all tools" }).click();
  assert.equal(await reviewer.evaluate((node) => node === node.ownerDocument.activeElement), true);
  await toolApproval.selectOption("none");
  await toolEnabled.selectOption("");
  assert.deepEqual(JSON.parse(await json.inputValue())[pluginId].tools["app_knowledge/search"], {
    approval: "none",
  });
  // The summary toggle edits only enablement; an omitted override remains visibly inherited.
  await searchTool.locator("summary").click();
  assert.equal(await toolToggle.evaluate((node: HTMLInputElement) => node.indeterminate), true);
  await toolToggle.click();
  assert.deepEqual(JSON.parse(await json.inputValue())[pluginId].tools["app_knowledge/search"], {
    approval: "none",
    enabled: true,
  });
  assert.equal(await searchTool.evaluate((node: HTMLDetailsElement) => node.open), false);
  await toolToggle.click();
  assert.deepEqual(JSON.parse(await json.inputValue())[pluginId].tools["app_knowledge/search"], {
    approval: "none",
    enabled: false,
  });
  await searchTool.locator("summary").click();
  await toolEnabled.selectOption("");
  assert.equal(await toolToggle.evaluate((node: HTMLInputElement) => node.indeterminate), true);
  await toolToggle.click();
  await toolApproval.selectOption("");
  await dialog
    .locator('details.plugin-tool-row[data-tool="app_knowledge/summarize"] > summary')
    .click();
  await dialog.getByLabel("Enable app_knowledge/summarize", { exact: true }).selectOption("");
  await dialog
    .getByLabel("app_knowledge/summarize require approval for", { exact: true })
    .selectOption("");
  const expected = {
    [pluginId]: {
      enabled: true,
      toolDefaults: { approval: "write_actions", reviewer: "auto" },
      tools: {
        "app_knowledge/search": { enabled: true },
        "app_knowledge/unknown-tool": { approval: "provider_default" },
      },
    },
  };
  await pluginEnabled.uncheck();
  assert.equal(await toolToggle.isDisabled(), true);
  assert.equal(await toolEnabled.isDisabled(), true);
  assert.equal(await toolApproval.isDisabled(), true);
  assert.deepEqual(JSON.parse(await json.inputValue())[pluginId], {
    ...expected[pluginId],
    enabled: false,
  });
  await pluginEnabled.check();
  await dialog.getByRole("button", { name: removedPluginId, exact: true }).click();
  await dialog.getByRole("button", { name: "More actions", exact: true }).click();
  await dialog.getByRole("button", { name: `Remove ${removedPluginId}`, exact: true }).click();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  assert.equal(await dialog.isVisible(), false);
  assert.deepEqual(JSON.parse(await json.inputValue()), expected);

  const created = await createAgentThroughForm(page, fixture, namespace.id);
  const saved: FixtureResponse<AgentWire> = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${created.id}`,
  );
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.plugins, expected);
});

test("Plugin approval choices explain unsupported provider modes and preserve the draft until corrected", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const driver = new OCCPluginDriver();
  fixture.controller.registerDriver(driver);
  fixture.controller.selectDriver("plugin", driver.id);
  const namespace = await fixture.createNamespace("Unsupported plugin approvals", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Native plugin Agent",
    nativeValues("policy"),
  );
  const { page } = await newPage(t, fixture);
  const url = detailUrl(fixture, namespace.id, agent.id, "draft", "plugins");
  await login(page, fixture, url);
  const json = page.locator("#agent-plugins");
  await page.locator("summary").filter({ hasText: "Plugin selections JSON" }).click();
  // A copied policy from another provider remains visible so the operator can correct it.
  const plugins = {
    "occ-plugin:diffs": { enabled: true, toolDefaults: { approval: "write_actions" } },
  };
  await json.fill(JSON.stringify(plugins));
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  await dialog.getByRole("button", { name: "Configured plugins", exact: true }).click();
  await dialog.getByRole("button", { name: "occ-plugin:diffs", exact: true }).click();
  const approval = dialog.getByLabel("occ-plugin:diffs require approval for", { exact: true });
  // Every mode stays disabled until the provider's capabilities load; the hint shows they have.
  await dialog
    .getByText("This plugin provider does not support: Every action, Write actions.", {
      exact: true,
    })
    .waitFor();
  assert.equal(await approval.inputValue(), "write_actions");
  assert.deepEqual(
    await approval
      .locator("option")
      .evaluateAll((options: HTMLOptionElement[]) =>
        options.map(({ value, disabled }) => [value, disabled]),
      ),
    [
      ["", false],
      ["provider_default", false],
      ["all_actions", true],
      ["write_actions", true],
      ["none", false],
    ],
  );
  assert.equal(
    await approval.locator("option:checked").textContent(),
    "Write actions (unsupported)",
  );
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  assert.deepEqual(JSON.parse(await json.inputValue()), plugins);
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  await approval.selectOption("provider_default");
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  const savedResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" && response.url().endsWith(`/agents/${agent.id}`),
  );
  await page.getByRole("button", { name: "Save plugin selections", exact: true }).click();
  assert.equal((await savedResponse).status(), 200);
  const saved: FixtureResponse<AgentWire> = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${agent.id}`,
  );
  assert.deepEqual(saved.data.plugins, {
    "occ-plugin:diffs": { enabled: true, toolDefaults: { approval: "provider_default" } },
  });
});

test("API-key Presets keep their credential provider fixed while allowing model and runtime changes", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Bound provider Preset");
  const source = await fixture.createStaticSource(
    namespace.id,
    "OpenAI model key",
    "preset-model-key",
  );
  const harnessAuth = { method: "credential_source", sourceId: source.id };
  const preset = await createPreset(fixture, namespace.id, {
    name: "Saved OpenAI credential",
    template: {
      agent: { name: "Bound provider Agent", executionMode: "embedded", harnessAuth },
      configuration: { values: nativeValues("bound-provider") },
    },
  });

  const { page } = await newPage(t, fixture);
  // Exercise the supported draft path; dedicated provisioning has separate workflow coverage.
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
  await page.getByRole("button", { name: "Use Preset" }).click();
  await openAdvancedSettings(page);
  const configuration = page.getByLabel("Configuration JSON", { exact: true });
  const original = JSON.parse(await configuration.inputValue());
  assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "openclaw");
  await openCreateTab(page, "basics");
  assert.equal(await page.getByLabel("Harness", { exact: true }).isEnabled(), true);
  // Editing JSON must not silently retarget the saved OpenAI Source to Anthropic.
  const changed = structuredClone(original);
  changed.agents.defaults.model = "anthropic/claude-account-model";
  await openCreateTab(page, "configuration");
  await configuration.fill(JSON.stringify(changed));
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: "Configuration must use the selected provider" })
    .waitFor();
  // The JSON is what to fix, so it takes focus (finding 1903).
  assert.equal(
    await page.evaluate(() => globalThis.document.activeElement?.id),
    "configuration-json",
  );
  assert.deepEqual(nonAuthWriteRequests(requests), []);
  const provider = page.getByLabel("Provider", { exact: true });
  assert.equal(await provider.inputValue(), "openai");
  assert.equal(await provider.isDisabled(), true);

  // Same-provider model and embedded-to-dedicated edits retain the original credential binding.
  await configuration.fill(JSON.stringify(original));
  await openCreateTab(page, "basics");
  await page.getByLabel("Model ID", { exact: true }).fill("gpt-5.1");
  await page.getByLabel("Model ID", { exact: true }).press("Tab");
  await page.getByLabel("Harness", { exact: true }).selectOption("codex");
  const dedicated = JSON.parse(await configuration.inputValue());
  assert.equal(dedicated.agents.defaults.model, "codex/gpt-5.1");
  // Existing dedicated Presets may also use the supported OpenAI model prefix.
  dedicated.agents.defaults.model = "openai/gpt-5.1";
  // Its Codex runtime policy follows the primary: a policy left on codex/ names another provider,
  // and a codex catalog row names no selected model, which save refuses as deployment does
  // (findings 3019 and 3020).
  dedicated.agents.defaults.models = {
    "openai/gpt-5.1": dedicated.agents.defaults.models["codex/gpt-5.1"],
  };
  delete dedicated.models.providers.codex.models;
  await openCreateTab(page, "configuration");
  await configuration.fill(JSON.stringify(dedicated));
  const created = await createAgentThroughForm(page, fixture, namespace.id);
  assert.deepEqual(created.harnessAuth, harnessAuth);
  assert.equal(created.executionMode, "dedicated");
  const saved: FixtureResponse<ModelConfiguration> = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${created.configurationId}`,
  );
  assert.equal(saved.data.values.agents.defaults.model, "openai/gpt-5.1");
  assert.equal(pathRequests(requests, "POST", `/namespaces/${namespace.id}/secrets`).length, 0);
});

test("Harness switches preserve unrestricted and explicit native plugin allowlists through Agent creation", async (t) => {
  for (const allow of [undefined, [], ["knowledge"], ["knowledge", "codex"], ["codex"]]) {
    const { fixture, namespace } = await presetNamespace(t, "Native plugin settings");
    const source = await fixture.createStaticSource(
      namespace.id,
      "OpenAI model key",
      "preset-model-key",
    );
    const harnessAuth = { method: "credential_source", sourceId: source.id };
    const base = nativeValues("preserved-native-plugin");
    const values = {
      ...base,
      plugins: {
        ...base.plugins,
        deny: ["blocked-plugin"],
        ...(allow === undefined ? {} : { allow }),
      },
    };
    const preset = await createPreset(fixture, namespace.id, {
      name: "Native plugins",
      template: {
        agent: { name: "Native plugin Agent", executionMode: "embedded", harnessAuth },
        configuration: { values },
      },
    });
    const { page } = await newPage(t, fixture);
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
    await page.getByRole("button", { name: "Use Preset", exact: true }).click();
    await openAdvancedSettings(page);
    const configuration = page.getByLabel("Configuration JSON", { exact: true });
    const harness = page.getByLabel("Harness", { exact: true });

    // Harness wiring changes must neither grant plugins nor erase an authored restriction.
    await openCreateTab(page, "basics");
    await harness.selectOption("codex");
    const dedicated = JSON.parse(await configuration.inputValue());
    assert.deepEqual(dedicated.plugins.allow, allow);
    assert.deepEqual(dedicated.plugins.deny, values.plugins.deny);
    assert.deepEqual(dedicated.plugins.entries.knowledge, values.plugins.entries.knowledge);
    assert.equal(dedicated.plugins.entries.codex.enabled, true);
    await harness.selectOption("openclaw");
    assert.deepEqual(JSON.parse(await configuration.inputValue()).plugins, values.plugins);

    // Save through the ordinary Agent form and read its owned Configuration back from the API.
    const created = await createAgentThroughForm(page, fixture, namespace.id);
    assert.equal(created.executionMode, "embedded");
    assert.deepEqual(created.harnessAuth, harnessAuth);
    const saved = await fixture.request(
      "GET",
      `/namespaces/${namespace.id}/configurations/${created.configurationId}`,
    );
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.data.values.plugins, values.plugins);
  }
});

test("Default Codex policy survives Harness switches, explicit edits and restored drafts", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Codex policy round-trip");
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await useDefaultPreset(page);
  await openAdvancedSettings(page);
  const configuration = page.getByLabel("Configuration JSON", { exact: true });
  const harness = page.getByLabel("Harness", { exact: true });
  assert.deepEqual(JSON.parse(await configuration.inputValue()).plugins.allow, ["codex"]);
  await openCreateTab(page, "basics");
  await harness.selectOption("openclaw");
  assert.deepEqual(JSON.parse(await configuration.inputValue()).plugins.allow, ["codex"]);
  await harness.selectOption("codex");
  assert.deepEqual(JSON.parse(await configuration.inputValue()).plugins.allow, ["codex"]);

  // An operator's explicit unrestricted policy replaces the preset restriction, even after navigation.
  const edited = JSON.parse(await configuration.inputValue());
  edited.plugins.allow = [];
  await openAdvancedSettings(page);
  await configuration.fill(JSON.stringify(edited));
  await page.goBack();
  await page.goForward();
  await openAdvancedSettings(page);
  await openCreateTab(page, "basics");
  await harness.selectOption("openclaw");
  await harness.selectOption("codex");
  assert.deepEqual(JSON.parse(await configuration.inputValue()).plugins.allow, []);
});

for (const finalHarness of ["openclaw", "codex"] as const) {
  test(`A disabled Codex entry survives Harness switches and saves on ${finalHarness}`, async (t) => {
    if (!nativeBrowserSupported(t)) {
      return;
    }
    const { fixture, browserOptions } = await createNativeConsoleFixture(t, {
      agentProvisioning: false,
      filesystemConfiguration: true,
      nativeAdminGatewayApiKey: async () => "synthetic-native-admin-gateway-key",
      agentGatewayManagedMode: false,
    });
    await fixture.bootstrap();
    const namespace = await fixture.createNamespace("Disabled Codex entry", { ready: true });
    const source = await fixture.createStaticSource(
      namespace.id,
      "Model key",
      "synthetic-model-key",
    );
    const base = nativeValues("disabled-codex-entry");
    const entry =
      finalHarness === "openclaw"
        ? { enabled: false }
        : { enabled: false, config: { appServer: { sandbox: "workspace-write" } } };
    const plugins = {
      ...base.plugins,
      allow: ["codex"],
      entries: { ...base.plugins.entries, codex: entry },
    };
    const preset = await createPreset(fixture, namespace.id, {
      name: "Disabled Codex entry",
      template: {
        agent: {
          name: "Disabled entry Agent",
          executionMode: "embedded",
          harnessAuth: { method: "credential_source", sourceId: source.id },
        },
        configuration: { values: { ...base, plugins } },
      },
    });
    const { page } = await newPage(t, fixture, browserOptions);
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
    await page.getByRole("button", { name: "Use Preset", exact: true }).click();
    await openAdvancedSettings(page);
    const configuration = page.getByLabel("Configuration JSON", { exact: true });
    const harness = page.getByLabel("Harness", { exact: true });
    await openCreateTab(page, "basics");
    await harness.selectOption("codex");
    if (finalHarness === "openclaw") {
      // Settle the initial model catalog before editing an unfinished Configuration.
      await settlePageRequests(page);
      const dedicated = JSON.parse(await configuration.inputValue());
      assert.deepEqual(dedicated.plugins.entries.codex, {
        enabled: false,
        config: {
          appServer: {
            mode: "guardian",
            approvalPolicy: "on-request",
            transport: "websocket",
            sandbox: "read-only",
            url: "${APP_SERVER_URL}",
            authToken: "${APP_SERVER_TOKEN}",
          },
        },
      });
      const native = JSON.stringify({ ...dedicated, agents: base.agents, models: base.models });
      const replaceEditorText = (value: string) =>
        configuration.evaluate((input, text) => {
          (input as HTMLTextAreaElement).value = text;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }, value);
      const incomplete = JSON.stringify(dedicated).slice(0, -1);
      await replaceEditorText(incomplete);
      assert.equal(await configuration.inputValue(), incomplete);
      await openCreateTab(page, "basics");
      await harness.selectOption("openclaw");
      assert.equal(await configuration.inputValue(), incomplete);
      await replaceEditorText(native);
      assert.deepEqual(JSON.parse(await configuration.inputValue()).plugins, plugins);
      assert.equal(await harness.inputValue(), "openclaw");
      await harness.selectOption("codex");
      const edited = JSON.parse(await configuration.inputValue());
      delete edited.plugins.entries.codex;
      await replaceEditorText(JSON.stringify(edited));
      await harness.selectOption("openclaw");
      assert.equal(JSON.parse(await configuration.inputValue()).plugins.entries.codex, undefined);
    } else {
      await openCreateTab(page, "basics");
      await harness.selectOption("openclaw");
      assert.deepEqual(JSON.parse(await configuration.inputValue()).plugins, plugins);
      await harness.selectOption("codex");
    }
    const configurationBeforeSave = await configuration.inputValue();
    const created = await createAgentThroughForm(page, fixture, namespace.id);
    assert.equal(created.executionMode, finalHarness === "openclaw" ? "embedded" : "dedicated");
    const saved = await fixture.request(
      "GET",
      `/namespaces/${namespace.id}/configurations/${created.configurationId}`,
    );
    assert.equal(saved.status, 200);
    const expected =
      finalHarness === "openclaw"
        ? undefined
        : {
            enabled: false,
            config: {
              appServer: {
                mode: "guardian",
                approvalPolicy: "on-request",
                transport: "websocket",
                url: "${APP_SERVER_URL}",
                authToken: "${APP_SERVER_TOKEN}",
                sandbox: "workspace-write",
              },
            },
          };
    const expectedEntries: Record<string, unknown> = { ...plugins.entries };
    if (expected === undefined) {
      delete expectedEntries.codex;
    } else {
      expectedEntries.codex = expected;
    }
    assert.deepEqual(saved.data.values.plugins, { ...plugins, entries: expectedEntries });
    assert.deepEqual(JSON.parse(configurationBeforeSave).plugins, saved.data.values.plugins);
  });
}

test("Dedicated OpenClaw Presets preserve custom provider transport across execution mode changes", async (t) => {
  const fixture = await createConsoleAppFixture(t, {
    modelProvider: { protocol: "openai-completions", baseUrl: "https://models.example.test/v1" },
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Dedicated OpenClaw Preset", { ready: true });
  const source = await fixture.createStaticSource(
    namespace.id,
    "OpenAI model key",
    "dedicated-key",
  );
  const harnessAuth = { method: "credential_source", sourceId: source.id };
  const base = nativeValues("dedicated-openclaw");
  const provider = base.models.providers.openai;
  assert.ok(provider, "the native fixture must supply the OpenAI provider");
  const openai = {
    ...provider,
    baseUrl: "https://models.example.test/v1",
    api: "openai-completions",
    headers: { "X-Model-Route": "enterprise" },
  };
  const [model] = openai.models;
  assert.ok(model);
  model.id = "openai/gpt-4.1";
  const values = { ...base, models: { ...base.models, providers: { openai } } };
  const preset = await createPreset(fixture, namespace.id, {
    name: "Dedicated OpenClaw",
    template: {
      agent: { name: "Dedicated OpenClaw Agent", executionMode: "dedicated", harnessAuth },
      configuration: { values },
    },
  });

  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
  await page.getByRole("button", { name: "Use Preset" }).click();
  // This Installation has no Sandbox Driver, so the saved Dedicated topology is
  // unavailable. Correcting it to Embedded must preserve the Preset's transport.
  await page
    .getByRole("alert")
    .filter({ hasText: /Dedicated OpenClaw is unavailable/ })
    .waitFor();
  assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "openclaw");
  assert.equal(await page.getByLabel("Execution mode").inputValue(), "dedicated");
  await openAdvancedSettings(page);
  const configuration = page.getByLabel("Configuration JSON", { exact: true });
  assert.deepEqual(JSON.parse(await configuration.inputValue()), values);
  await openCreateTab(page, "basics");
  await page.locator(".launch-runtime:not([open]) > summary").click();
  // Changing only topology must not redirect inference or discard provider settings.
  await page.getByLabel("Execution mode").selectOption("embedded");
  assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "openclaw");
  assert.deepEqual(JSON.parse(await configuration.inputValue()), values);
  // Dedicated OpenClaw needs the native model catalog's endpoint, which Agent save checks, so
  // this custom transport is created embedded.
  const created = await createAgentThroughForm(page, fixture, namespace.id);
  assert.equal(created.executionMode, "embedded");
  assert.deepEqual(created.harnessAuth, harnessAuth);
  const saved: FixtureResponse<ModelConfiguration> = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${created.configurationId}`,
  );
  assert.equal(saved.data.values.agents.defaults.model, "openai/gpt-4.1");
  assert.deepEqual(saved.data.values.agents.defaults.models["openai/gpt-4.1"]?.agentRuntime, {
    id: "openclaw",
  });
  assert.deepEqual(saved.data.values.models.providers, values.models.providers);
});

test("Partial Presets without a model policy retain the default Codex harness", async (t) => {
  const partialGateway = {
    mode: "local",
    bind: "lan",
    auth: { password: { source: "env", provider: "default", id: "OPENCLAW_GATEWAY_PASSWORD" } },
  };
  const { fixture, namespace } = await presetNamespace(t, "Partial model Preset");
  const preset = await createPreset(fixture, namespace.id, {
    name: "Gateway settings only",
    template: {
      agent: { name: "Partial Preset Agent" },
      // The generated gateway password a Dedicated Codex workspace node needs (finding 3132).
      configuration: { values: { gateway: partialGateway } },
    },
  });

  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
  await page.getByRole("button", { name: "Use Preset" }).click();
  assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "codex");
  assert.equal(await page.getByLabel("Execution mode").inputValue(), "dedicated");
  assert.equal(await page.getByLabel("Execution mode").isDisabled(), true);
  await page.getByLabel("Model", { exact: true }).selectOption("gpt-6-astra");
  const modelSource = await fixture.createStaticSource(
    namespace.id,
    "Partial model key",
    "partial-preset-model-key",
  );
  await page.getByRole("button", { name: "Refresh Source list", exact: true }).click();
  await page.getByLabel("Model credential", { exact: true }).selectOption(modelSource.id);
  const created = await createAgentThroughForm(page, fixture, namespace.id);
  assert.equal(created.executionMode, "dedicated");
  const saved: FixtureResponse<ModelConfiguration> = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${created.configurationId}`,
  );
  assert.equal(saved.data.values.agents.defaults.model, "codex/gpt-6-astra");
  assert.deepEqual(saved.data.values.agents.defaults.models["codex/gpt-6-astra"]?.agentRuntime, {
    id: "codex",
  });
  assert.deepEqual(saved.data.values.gateway, partialGateway);
});

test("Presets render variables into independent Agent drafts and keep partial-save retries fixed", async (t) => {
  const secretDriver = createTestSecretDriver({ id: "preset-configuration-source-storage" });
  let state: PlatformStateStore | undefined;
  const fixture = await createBaseConsoleAppFixture(t, {
    defaultPresets: [defaultCodexPreset],
    dedicatedModelDelivery: () => "direct" as const,
    secretDriver,
    wrapState(current: PlatformStateStore) {
      state = current;
      return current;
    },
  });
  await fixture.bootstrap();
  assert.ok(state);
  await installDeviceTokenService(fixture.controller, state, secretDriver);
  const pluginDriver = new CodexPluginDriver();
  fixture.controller.registerDriver(pluginDriver);
  fixture.controller.selectDriver("plugin", pluginDriver.id);
  const namespace = await fixture.createNamespace("Preset authoring", { ready: true });
  const enroll = async (name: string, value: string) =>
    fixture.fixtureResponse(
      await fixture.request("POST", `/namespaces/${namespace.id}/credential-sources`, {
        body: { name, type: "static", secret: value },
      }),
      201,
      CredentialSourceResponse,
      "create fixture Source",
    ).data;
  const source = fixture.fixtureResponse(
    await fixture.request("POST", `/namespaces/${namespace.id}/credential-sources`, {
      body: { name: "Preset Gateway token", type: "static", secret: "test-channel-token" },
    }),
    201,
    CredentialSourceResponse,
    "create Preset Configuration Source",
  ).data;
  const modelSource = fixture.fixtureResponse(
    await fixture.request("POST", `/namespaces/${namespace.id}/credential-sources`, {
      body: { name: "Preset model key", type: "static", secret: "fixture-model-key" },
    }),
    201,
    CredentialSourceResponse,
    "create Preset model Source",
  ).data;
  const createDuplicate = (name: string) =>
    fixture.createAgent(namespace.id, name, nativeValues(name), {
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
    });
  await createDuplicate("Existing Agent");
  const values = nativeValues("{{ vars.marker }}", {
    harnessId: "codex",
    providerModel: "gpt-5.1",
  });
  values.plugins.entries.knowledge.config.enabled = "{{ vars.enabled }}";
  values.plugins.entries.knowledge.config.count = "{{ vars.count }}";
  const plugins = {
    "codex-plugin:linear@openai-curated-remote": {
      enabled: true,
      toolDefaults: { approval: "none" },
    },
  };
  const secretBindings = { CHANNEL_TOKEN: { source: source.ref, delivery: { type: "env" } } };
  const preset = await createPreset(fixture, namespace.id, {
    name: "Reusable Agent",
    template: {
      variables: {
        name: { type: "string" },
        execution: { type: "string", default: "dedicated" },
        marker: { type: "string", default: "initial" },
        enabled: { type: "boolean", default: false },
        count: { type: "number", default: 0 },
      },
      agent: {
        name: "{{ vars.name }}",
        executionMode: "{{ vars.execution }}",
        backendId: backendFixtures[0]!.id,
        harnessAuth: { method: "credential_source", sourceId: modelSource.id },
        plugins,
        initialWorkspaceFiles: {
          "AGENTS.md": "# {{ vars.name }} workspace\n",
          "IDENTITY.md": "",
          "USER.md": "marker {{ vars.marker }}",
        },
      },
      configuration: { values, secretBindings },
    },
  });

  const { page } = await newPage(t, fixture);
  // Exercise the supported draft path; dedicated provisioning has separate workflow coverage.
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
  await page.getByLabel("Name", { exact: true }).waitFor();
  // The form waits for Use Preset: choosing the Preset does not fill it.
  assert.equal(await page.getByText("From Preset · Reusable Agent").count(), 0);
  const save = page.getByRole("button", { name: "Create Agent", exact: true });
  const apply = page.getByRole("button", { name: "Use Preset" });
  await apply.click();
  assert.equal(
    await page
      .getByLabel("Name", { exact: true })
      .evaluate((input: HTMLInputElement) => input.validity.valueMissing),
    true,
  );
  assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
  await page.getByLabel("Name", { exact: true }).fill("Existing Agent");
  await page.getByLabel("Execution", { exact: true }).fill("invalid");
  await apply.click();
  await page
    .getByText(
      'Rendered Preset contains invalid Agent fields or credential bindings: agent.executionMode must be "embedded" or "dedicated". Check the variables you entered, or ask a Preset editor to fix the template.',
    )
    .waitFor();
  assert.equal(await page.getByText("From Preset · Reusable Agent").count(), 0);
  assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
  await page.getByLabel("Execution", { exact: true }).fill("dedicated");
  await page.getByLabel("Marker", { exact: true }).fill("changed");
  await apply.click();
  await page.getByText("From Preset · Reusable Agent", { exact: true }).waitFor();
  // The form holds the Preset's values: its variables and Use Preset no longer show.
  assert.equal(await page.getByLabel("Marker", { exact: true }).count(), 0);
  assert.equal(await apply.isVisible(), false);
  await page
    .getByText(`Preset authentication: Credential Source · ${modelSource.id}`, { exact: true })
    .waitFor();
  assert.equal(await page.getByLabel("API key", { exact: true }).count(), 0);
  assert.equal(await page.getByLabel("Execution mode").isDisabled(), true);
  assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "codex");
  assert.equal(
    (await page.getByLabel("Configuration JSON", { exact: true }).inputValue()).includes(
      "test-channel-token",
    ),
    false,
  );
  await waitForCreateFormReads(page);
  await waitForEnabled(save);
  assert.equal(
    await page.getByLabel("AGENTS.md", { exact: true }).inputValue(),
    "# Existing Agent workspace\n",
  );
  assert.equal(await page.getByLabel("IDENTITY.md", { exact: true }).inputValue(), "");
  assert.equal(await page.getByLabel("USER.md", { exact: true }).inputValue(), "marker changed");
  const rendered = JSON.parse(
    await page.getByLabel("Configuration JSON", { exact: true }).inputValue(),
  );
  assert.deepEqual(rendered.plugins.entries.knowledge.config, {
    marker: "changed",
    thresholds: [1, 2, 3],
    enabled: false,
    count: 0,
  });
  assert.deepEqual(rendered.gateway.controlUi, { enabled: false });
  assert.deepEqual(
    JSON.parse(await page.getByLabel("Plugin selections JSON").inputValue()),
    plugins,
  );
  // Deletion after selection must not invalidate this independent local copy.
  assert.equal(
    (
      await fixture.rawRequest("DELETE", `/namespaces/${namespace.id}/presets/${preset.id}`, {
        headers: authenticatedHeaders(await fixture.signIn()),
      })
    ).response.status,
    204,
  );
  await page.getByLabel("Agent name", { exact: true }).fill("Edited name");
  const edited = JSON.parse(
    await page.getByLabel("Configuration JSON", { exact: true }).inputValue(),
  );
  edited.plugins.entries.knowledge.config.thresholds = [5, 6];
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON", { exact: true }).fill(JSON.stringify(edited));
  await openCreateTab(page, "workspace");
  await page.getByLabel("AGENTS.md", { exact: true }).fill("# Edited workspace\n");
  // Route reconstruction must retain the rendered copy even after its source Preset was deleted.
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("heading", { name: "Namespaces", exact: true }).waitFor();
  await page.goBack();
  await page.getByLabel("Agent name", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "Edited name");
  assert.deepEqual(
    JSON.parse(await page.getByLabel("Configuration JSON", { exact: true }).inputValue()),
    edited,
  );
  assert.equal(
    await page.getByLabel("AGENTS.md", { exact: true }).inputValue(),
    "# Edited workspace\n",
  );
  assert.equal(await page.getByLabel("IDENTITY.md", { exact: true }).inputValue(), "");
  assert.deepEqual(
    JSON.parse(await page.getByLabel("Plugin selections JSON").inputValue()),
    plugins,
  );
  await page.goForward();
  await page.getByRole("heading", { name: "Namespaces", exact: true }).waitFor();
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.getByLabel("Agent name", { exact: true }).waitFor();
  // Returning to the draft restores or remounts it; wait for the live form's reads.
  await waitForCreateFormReads(page);
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "Edited name");
  // Restoring the draft can repeat Plugin discovery, a read that sends its filters by POST.
  const discovery = `/namespaces/${namespace.id}/agents/plugins`;
  assert.deepEqual(
    nonAuthWriteRequests(requests).filter(
      ({ method, path }) => method !== "POST" || path !== discovery,
    ),
    [],
    "navigation must not save the local draft",
  );
  // A retained draft revalidates the Preset read on return; saving never reads it again.
  const presetPath = `/namespaces/${namespace.id}/presets/${preset.id}`;
  const presetReads = pathRequests(requests, "GET", presetPath).length;
  assert.ok(presetReads >= 1);
  // Canceling Start over keeps the ordinary draft and its ability to save.
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("button", { name: "Start over" }).click();
  assert.equal(await save.isEnabled(), true);
  assert.deepEqual(
    JSON.parse(await page.getByLabel("Configuration JSON", { exact: true }).inputValue()),
    edited,
  );
  // Another create takes the name after the preflight, so the Configuration is saved first.
  await page.getByLabel("Agent name", { exact: true }).fill("Racing Agent");
  await raceAgentName(page, fixture, namespace.id, "Racing Agent");
  const conflict = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/namespaces/${namespace.id}/agents`) &&
      response.request().method() === "POST",
  );
  await save.click();
  assert.equal((await conflict).status(), 409);
  await page.getByText(AGENT_NAME_CONFLICT).waitFor();
  assert.equal(await page.getByRole("button", { name: "Start over" }).isDisabled(), true);
  assert.equal(configurationPostRequests(requests, namespace.id).length, 1);
  await page.getByLabel("Agent name", { exact: true }).fill("Preset Agent");
  const created = await createAgentThroughForm(page, fixture, namespace.id);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/models`).length,
    0,
  );
  assert.equal(created.name, "Preset Agent");
  const expectedWorkspaceFiles = {
    ...WORKSPACE_DEFAULTS,
    "AGENTS.md": "# Edited workspace\n",
    "IDENTITY.md": "",
    "USER.md": "marker changed",
  };
  const agentWrites = agentPostRequests(requests, namespace.id);
  assert.equal(agentWrites.length, 2);
  for (const { body } of agentWrites) {
    assert.ok(
      typeof body === "object" &&
        body !== null &&
        "initialWorkspaceFiles" in body &&
        "workspaceDefaultsId" in body,
    );
    assert.deepEqual(body.initialWorkspaceFiles, expectedWorkspaceFiles);
    assert.equal(body.workspaceDefaultsId, WORKSPACE_DEFAULTS_ID);
  }
  assert.deepEqual(created.plugins, plugins);
  assert.equal(created.backendId, backendFixtures[0]!.id);
  assert.deepEqual(created.harnessAuth, { method: "credential_source", sourceId: modelSource.id });
  assert.deepEqual(created.credentialSources, [{ sourceId: modelSource.id }]);
  const saved: FixtureResponse<ModelConfiguration> = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${created.configurationId}`,
  );
  assert.deepEqual(saved.data.secretBindings, secretBindings);
  assert.deepEqual(saved.data.values.gateway.controlUi, { enabled: false });
  assert.equal(saved.data.values.plugins.entries.knowledge.config.marker, "changed");
  assert.deepEqual(saved.data.values.plugins.entries.knowledge.config.thresholds, [5, 6]);
  assert.equal(configurationPostRequests(requests, namespace.id).length, 1);
  assert.equal(pathRequests(requests, "GET", presetPath).length, presetReads);

  await page.waitForURL((url) => url.pathname === `/console/agents/${created.id}`);
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  const picker = page.getByLabel("Model credential", { exact: true });
  await waitForInputValue(picker, modelSource.id);
  assert.equal(await page.getByLabel("Authentication source").inputValue(), "credential_source");
  const patched = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/agents/${created.id}`) && response.request().method() === "PATCH",
  );
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  assert.deepEqual((await (await patched).json()).data.harnessAuth, {
    method: "credential_source",
    sourceId: modelSource.id,
  });

  // A Preset can supply an explicit model while requiring the operator to select its model Source.
  await page.waitForURL((url) => url.pathname === `/console/agents/${created.id}`);
  const keyEntryPreset = await createPreset(fixture, namespace.id, {
    name: "Preset requiring an API key",
    template: {
      agent: { name: "Preset key entry", executionMode: "embedded" },
      configuration: { values: nativeValues("preset-key-entry") },
    },
  });

  const presetKeySources = await Promise.all(
    ["preset-openai-key", "preset-anthropic-key", "preset-dedicated-openai-key"].map((value) =>
      enroll(value, value),
    ),
  );
  await page.goto(`${fixture.origin}/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(keyEntryPreset.id);
  await page.getByRole("button", { name: "Use Preset" }).click();
  const presetKey = page.getByLabel("Model credential", { exact: true });
  assert.equal(await page.getByLabel("Model ID", { exact: true }).inputValue(), "gpt-4.1");
  await presetKey.selectOption(presetKeySources[0]!.id);
  await page.getByLabel("Provider", { exact: true }).selectOption("anthropic");
  assert.equal(await presetKey.inputValue(), "");
  await presetKey.selectOption(presetKeySources[1]!.id);
  await openAdvancedSettings(page);
  const native = page.getByLabel("Configuration JSON");
  const changedProvider = JSON.parse(await native.inputValue());
  changedProvider.agents.defaults.model = "openai/gpt-4.1";
  await native.fill(JSON.stringify(changedProvider));
  assert.equal(await page.getByLabel("Provider", { exact: true }).inputValue(), "openai");
  assert.equal(await presetKey.inputValue(), "");
  const mode = page.getByLabel("Execution mode");
  await openCreateTab(page, "basics");
  await page.getByLabel("Harness", { exact: true }).selectOption("codex");
  await presetKey.selectOption(presetKeySources[2]!.id);
  const anthropicConfiguration = JSON.parse(await native.inputValue());
  anthropicConfiguration.agents.defaults.model = "anthropic/claude-account-model";
  await openCreateTab(page, "configuration");
  await native.fill(JSON.stringify(anthropicConfiguration));
  assert.equal(await page.getByLabel("Provider", { exact: true }).inputValue(), "anthropic");
  assert.equal(await mode.inputValue(), "embedded");
  assert.equal(await mode.isDisabled(), true);
  assert.equal(await presetKey.inputValue(), "");
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/models`).length,
    0,
  );
});

// The standard Preset fills a form taller than the window. Its only primary, Create Agent, stays
// in view after Use Preset, and the form starts at its focused heading even when the chooser was
// scrolled (finding 2098).
test("Create Agent stays in view after Use Preset fills a long form", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Preset action");
  const preset = await createPreset(fixture, namespace.id, structuredClone(standardCodexPreset));

  for (const viewport of [{ width: 1280, height: 800 }, ...consoleViewports]) {
    const { page } = await newPage(t, fixture);
    await page.setViewportSize(viewport);
    await routeInstallationWithoutProvisioning(page, fixture);
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
    await page.getByLabel("Name", { exact: true }).fill("Preset action");
    await page.locator(".create-preset").getByLabel("Model", { exact: true }).fill("gpt-5.1");
    const use = page.getByRole("button", { name: "Use Preset" });
    await use.scrollIntoViewIfNeeded();
    await use.click();
    const create = page.getByRole("button", { name: "Create Agent", exact: true });
    await create.waitFor();
    const size = `${viewport.width}x${viewport.height}`;
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollHeight > window.innerHeight),
      `${size}: the filled form is taller than the window`,
    );
    assert.equal(await inViewport(create), true, `${size}: Create Agent is in view`);
    assert.deepEqual(
      await page.locator(".content .button--primary:visible").allTextContents(),
      ["Create Agent"],
      `${size}: one primary`,
    );
    const heading = page.getByRole("heading", { level: 1, name: "Create Agent" });
    assert.equal(
      await heading.evaluate((node) => node === document.activeElement),
      true,
      `${size}: focus is on the heading`,
    );
    assert.equal(await inViewport(heading), true, `${size}: the form starts at its heading`);
    // Tab down the form to the row: no focused control on the way is under it.
    let reachedRow = false;
    for (let step = 1; step <= 60 && !reachedRow; step += 1) {
      await page.keyboard.press("Tab");
      const focus = await page.evaluate(() => {
        const focused = document.activeElement!;
        const row = document.querySelector("#create-agent-form ~ .form-actions")!;
        if (row.contains(focused)) {
          return { inRow: true, hidden: null };
        }
        const { bottom } = focused.getBoundingClientRect();
        return {
          inRow: false,
          hidden:
            bottom > row.getBoundingClientRect().top + 1 ? focused.outerHTML.slice(0, 120) : null,
        };
      });
      assert.equal(focus.hidden, null, `${size}: Tab ${step} focused a control under the row`);
      reachedRow = focus.inRow;
    }
    assert.equal(reachedRow, true, `${size}: Tab reaches the action row`);
  }
});

async function selectModelPreset(page: Page, presetId: string, name: string, model = "gpt-5.1") {
  await page.getByLabel("Preset", { exact: true }).selectOption(presetId);
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.locator(".create-preset").getByLabel("Model", { exact: true }).fill(model);
}

test("standard Codex Preset selects API key enrollment in Create and persists only the Source reference", async (t) => {
  const fixture = await createTokenServiceConsoleFixture(t);
  const namespace = await fixture.createNamespace("API key Preset", { ready: true });
  const preset = await createPreset(fixture, namespace.id, standardCodexPreset);
  const member = await fixture.createNamespaceMember("preset-source-creator", namespace.id, [
    ...AGENT_READ,
    ["create", "agent"],
    ["create", "configuration"],
    ["read", "preset"],
    ["create", "credential_source"],
    ["read", "credential_source"],
    ["operate", "credential_source"],
  ]);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`, member.credentials);
  await selectModelPreset(page, preset.id, "Source Preset Agent");
  assert.equal(await page.getByLabel("Model Secret", { exact: true }).count(), 0);
  await usePreset(page);
  assert.equal(
    await page.getByLabel("Authentication method", { exact: true }).inputValue(),
    "api_key",
  );
  const key = "synthetic-preset-api-key";
  const sourcePath = `/namespaces/${namespace.id}/credential-sources`;
  const sourceReply = responseTo(page, "POST", fixture.origin + sourcePath);
  const selected = await enterModelCredential(page, key);
  const created = await createAgentThroughForm(page, fixture, namespace.id);
  const source = (await createdReply(fixture, await sourceReply, CredentialSourceResponse)).data;
  assert.equal(selected, source.id);
  const binding = { method: "credential_source", sourceId: source.id } as const;
  assert.deepEqual(created.harnessAuth, binding);
  assert.deepEqual(created.credentialSources, [{ sourceId: source.id }]);
  const saved = await fixture.request("GET", `/namespaces/${namespace.id}/agents/${created.id}`);
  assert.deepEqual(saved.data.harnessAuth, binding);
  assert.deepEqual(saved.data.credentialSources, [{ sourceId: source.id }]);
  const preflight = pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/validate`);
  assert.deepEqual(
    preflight.map(({ body }) => (body as { harnessAuth: unknown }).harnessAuth),
    [{ method: "api_key" }, binding],
  );
  assert.equal(pathRequests(requests, "POST", sourcePath).length, 1);
  assert.equal(
    JSON.stringify(requests.filter((request) => request.path !== sourcePath)).includes(key),
    false,
  );
  assert.equal(JSON.stringify(await consoleStorage(page)).includes(key), false);
  assert.deepEqual(
    (await readPreset(fixture, namespace.id, preset.id)).template,
    standardCodexPreset.template,
  );
});

test("Preset marks referenced variables without defaults as required before rendering", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Required Preset variables");
  const artifact = structuredClone(standardCodexPreset);
  // Defaulted and unreferenced variables cannot fail rendering, so they stay optional.
  artifact.template.variables.marker = { type: "string", default: "initial" };
  artifact.template.variables.unused = { type: "boolean" };
  artifact.template.agent.initialWorkspaceFiles = { "USER.md": "marker {{ vars.marker }}" };
  const preset = await createPreset(fixture, namespace.id, artifact);

  const { page } = await newPage(t, fixture);
  await routeInstallationWithoutProvisioning(page, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
  await page.getByLabel("Name", { exact: true }).fill("Required Agent");
  const model = page.locator(".create-preset").getByLabel("Model", { exact: true });
  const marker = page.getByLabel("Marker", { exact: true });
  const unused = page.getByLabel("Unused", { exact: true });
  await marker.fill("");
  await page.getByRole("button", { name: "Use Preset" }).click();
  // The browser points at the empty Model field instead of a raw template path.
  assert.equal(
    await model.evaluate((input: HTMLInputElement) => input.validity.valueMissing),
    true,
  );
  assert.equal(await marker.evaluate((input: HTMLTextAreaElement) => input.validity.valid), true);
  assert.equal(await unused.evaluate((input: HTMLSelectElement) => input.validity.valid), true);
  assert.equal(
    await page.getByRole("group", { name: "Preset" }).getByRole("alert").textContent(),
    "",
  );
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "");
  await model.fill("gpt-5.1");
  assert.equal(await (await usePreset(page)).inputValue(), "Required Agent");
});

test("composing a Preset variable does not use the Preset until Enter is pressed again", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Composed Preset variable");
  const preset = await createPreset(fixture, namespace.id, structuredClone(standardCodexPreset));

  const { page } = await newPage(t, fixture);
  await routeInstallationWithoutProvisioning(page, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
  const chooser = page.locator(".create-preset");
  await chooser.getByLabel("Model", { exact: true }).fill("gpt-5.1");
  const name = page.getByLabel("Name", { exact: true });
  await name.fill("Agent");
  await name.press("End");
  const applied = page.getByText(/^From Preset · /);

  // Let Chromium own the preedit so the chooser receives a real composing Enter. Every variable
  // is valid, so an Enter that used the Preset here would replace the Name being composed.
  const events = await chooser.evaluateHandle((section) => {
    const seen = { composingEnter: false };
    section.addEventListener("keydown", (event) => {
      if (event instanceof KeyboardEvent && event.key === "Enter") {
        seen.composingEnter = event.isTrusted && event.isComposing;
      }
    });
    return seen;
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "김", selectionStart: 1, selectionEnd: 1 });
  await page.keyboard.press("Enter");
  assert.deepEqual(await events.jsonValue(), { composingEnter: true });
  assert.equal(await name.inputValue(), "Agent김");
  assert.equal(await hasFocus(name), true, "the variable being composed stays editable");
  assert.equal(await applied.count(), 0);

  // Commit the full name, then use the Preset deliberately with ordinary Enter.
  await page.keyboard.insertText("김민서");
  await page.keyboard.press("Enter");
  await applied.waitFor();
  assert.deepEqual(await events.jsonValue(), { composingEnter: false });
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "Agent김민서");
});

type VariablePresetTemplate = (typeof standardCodexPreset)["template"] & {
  configuration: {
    values: {
      gateway: Record<string, unknown>;
      agents: { defaults: { models: Record<string, unknown> } };
    };
  };
};

// Open the shipped method-only Preset after binding a real stored model Source, so a restored
// form can exercise variable recovery without handling credential material in the renderer.
async function variablePresetForm(
  t: TestContext,
  label: string,
  viewport: { width: number; height: number },
  edit: (template: VariablePresetTemplate) => void,
) {
  const fixture = await createBaseConsoleAppFixture(t, {
    defaultPresets: [defaultCodexPreset],
    dedicatedModelDelivery: () => "direct" as const,
    stateOwnedIAM: true,
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace(label, { ready: true });
  const source = await fixture.createStaticSource(
    namespace.id,
    "Model token",
    "hidden-model-token",
  );
  const artifact = structuredClone(standardCodexPreset) as typeof standardCodexPreset & {
    template: VariablePresetTemplate;
  };
  artifact.template.agent.harnessAuth = { method: "credential_source", sourceId: source.id };
  edit(artifact.template);
  const preset = await createPreset(fixture, namespace.id, artifact);
  const { page } = await newPage(t, fixture, { context: { viewport } });
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
  await page.getByLabel("Name", { exact: true }).fill("Variable Agent");
  await page.locator(".create-preset").getByLabel("Model", { exact: true }).fill("gpt-5.1");
  return { fixture, namespace, preset, page };
}

// A string variable Human fills the trusted-proxy allowlist beside the machine identity, which
// Kubernetes Compute refuses with a case-duplicate of that identity. The allowlist waits on the
// variable, so the Preset itself saves (finding 3122). The rest is a gateway a Kubernetes install
// deploys with a human admitted (finding 3133): the Preset's generated gateway password, which a
// Dedicated Codex workspace node needs, and device auto-approval without operator.admin.
function humanAllowlistVariable(template: VariablePresetTemplate) {
  template.variables.human = {
    type: "string",
    description: "Identity of the person who runs this Agent",
  };
  const gateway = template.configuration.values.gateway;
  const auth = {
    ...nativeAdminGatewayAuth(),
    password: (gateway.auth as { password: unknown }).password,
  };
  auth.trustedProxy.allowUsers = ["occ-workspace-files", "{{ vars.human }}"];
  Object.assign(auth.trustedProxy, {
    deviceAutoApprove: { enabled: true, scopes: ["operator.read", "operator.write"] },
  });
  gateway.controlUi = { enabled: true, allowedOrigins: ["http://127.0.0.1:18789"] };
  gateway.auth = auth;
}

// Use Preset fills the Agent form; its Agent name field is returned once shown.
async function usePreset(page: Page) {
  await page.getByRole("button", { name: "Use Preset" }).click();
  const agentName = page.getByLabel("Agent name", { exact: true });
  await agentName.waitFor();
  return agentName;
}

// Create Agent's preflight refuses the form; the alert holding `refusal` shows it.
async function refusedPreflight(page: Page, namespaceId: string, refusal: string) {
  const preflight = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/namespaces/${namespaceId}/agents/validate`) &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  assert.equal((await preflight).status(), 400);
  const feedback = page.getByRole("alert").filter({ hasText: refusal });
  await feedback.waitFor();
  return feedback;
}

for (const viewport of consoleViewports) {
  // A Preset variable feeds the trusted-proxy allowlist with a case-duplicate of the machine
  // identity. The refusal names only the setting, so Create Agent names the variable that filled
  // it and reopens the Preset with that field marked and focused; a valid value then creates the
  // Agent (finding 3122).
  test(`A refused setting a Preset variable filled marks that variable at ${viewport.width}px`, async (t) => {
    const { fixture, namespace, page } = await variablePresetForm(
      t,
      "Preset variable refusal",
      viewport,
      (template) => {
        humanAllowlistVariable(template);
        // Human is the first variable: at 390 px its field then returns across the fold, where
        // focus alone scrolls only the field into view and leaves its refusal below it.
        const { human, ...others } = template.variables;
        assert.ok(human);
        template.variables = { human, ...others };
      },
    );
    const human = page.getByLabel("Human", { exact: true });
    // Identities compare case-insensitively, so this duplicates the machine identity.
    await human.fill("OCC-Workspace-Files");
    await usePreset(page);

    const feedback = await refusedPreflight(page, namespace.id, KUBERNETES_ALLOW_USERS_REFUSAL);
    // The API's sentence, then the variable the person typed into; never the value.
    const feedbackText = (await feedback.textContent()) ?? "";
    assert.match(
      feedbackText,
      /^Configuration setting gateway\.auth\.trustedProxy\.allowUsers .* names\. The Preset variable Human filled this setting\. Request ID: \S+ Change Human$/,
    );
    assert.equal(feedbackText.includes("OCC-Workspace-Files"), false);
    await feedback.getByRole("button", { name: "Change Human", exact: true }).click();

    // The Preset step keeps the entered variables. Human holds the refusal under it and has focus.
    await page.locator("#preset-variable-human[aria-invalid=true]").waitFor();
    const error = await human.evaluate((input) => {
      const doc = globalThis.document;
      const errorId = input
        .getAttribute("aria-describedby")
        ?.split(/\s+/)
        .find((id) => id.endsWith("-error"));
      const errorNode = errorId ? doc.getElementById(errorId) : null;
      const errorBottom = errorNode?.getBoundingClientRect().bottom ?? Infinity;
      return {
        focused: doc.activeElement === input,
        text: errorNode?.textContent,
        inView: input.getBoundingClientRect().top >= 0 && errorBottom <= globalThis.innerHeight,
      };
    });
    assert.deepEqual(error, {
      focused: true,
      text: KUBERNETES_ALLOW_USERS_REFUSAL,
      inView: true,
    });
    assert.equal(await human.inputValue(), "OCC-Workspace-Files");
    assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "Variable Agent");
    // Editing the variable clears its mark.
    await human.fill("oidc:member-01");
    assert.equal(await human.getAttribute("aria-invalid"), null);
    await usePreset(page);
    const created = await createAgentThroughForm(page, fixture, namespace.id);
    await page.waitForURL((url) => url.pathname === `/console/agents/${created.id}`);
    const configuration: FixtureResponse<ConfigurationWire> = await fixture.request(
      "GET",
      `/namespaces/${namespace.id}/configurations/${created.configurationId}`,
    );
    assert.deepEqual(responseAllowUsers(configuration.data.values), [
      "occ-workspace-files",
      "oidc:member-01",
    ]);
    // Real deploy admission validates the Configuration and owns exact Source delegation.
    assert.equal(created.harnessAuth?.method, "credential_source");
    await fixture.deployAgent(namespace.id, created.id);
    assert.equal(
      await page.evaluate(
        () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth,
      ),
      true,
    );
  });

  // The API quotes a key that is not a plain ID, here one a variable filled with a space in it:
  // agents.defaults.models["openai/gpt 5 mini"]. The refusal still names the variable (finding
  // 3122). The Storybook scenario createPresetQuotedSettingRefused shows this same sentence.
  test(`A refused quoted setting key names the Preset variable that filled it at ${viewport.width}px`, async (t) => {
    const refusal =
      'Configuration setting agents.defaults.models["openai/gpt 5 mini"] is not on the primary model\'s provider, "codex": remove it, or list a model of that provider.';
    const { namespace, page } = await variablePresetForm(
      t,
      "Quoted setting",
      viewport,
      (template) => {
        template.variables.fallback = { type: "string", description: "Another model ref" };
        template.configuration.values.agents.defaults.models["{{ vars.fallback }}"] = {
          agentRuntime: { id: "codex" },
        };
      },
    );
    const fallback = page.getByLabel("Fallback", { exact: true });
    await fallback.fill("openai/gpt 5 mini");
    await usePreset(page);
    const feedback = await refusedPreflight(page, namespace.id, refusal);
    const feedbackText = (await feedback.textContent()) ?? "";
    assert.ok(feedbackText.startsWith(`${refusal} `), feedbackText);
    assert.match(
      feedbackText,
      / The Preset variable Fallback filled this setting\. Request ID: \S+ Change Fallback$/,
    );
    await feedback.getByRole("button", { name: "Change Fallback", exact: true }).click();
    await page.locator("#preset-variable-fallback[aria-invalid=true]").waitFor();
    assert.equal(
      await fallback.evaluate((input) => globalThis.document.activeElement === input),
      true,
    );
    assert.equal(await fallback.inputValue(), "openai/gpt 5 mini");
  });

  // An Agent form edit survives navigating away and back (the restored draft keeps it as edited),
  // so Change <variable> still asks before it discards it. When the Preset then fails to load, the
  // pressed button is gone and focus goes to the chooser heading, not the document (findings
  // 1446, 3122).
  test(`Change Preset variables confirms restored form edits and keeps focus when the Preset fails to load at ${viewport.width}px`, async (t) => {
    const { namespace, preset, page } = await variablePresetForm(
      t,
      "Preset variable return",
      viewport,
      humanAllowlistVariable,
    );
    await page.getByLabel("Human", { exact: true }).fill("OCC-Workspace-Files");
    const agentName = await usePreset(page);
    await agentName.fill("Edited Variable Agent");
    await page.getByRole("link", { name: "← Agents" }).click();
    await page.getByRole("button", { name: "Create Agent", exact: true }).click();
    await agentName.waitFor();
    assert.equal(await agentName.inputValue(), "Edited Variable Agent");
    const feedback = await refusedPreflight(page, namespace.id, KUBERNETES_ALLOW_USERS_REFUSAL);

    await page.route(`**/namespaces/${namespace.id}/presets/${preset.id}`, (route) =>
      route.abort("failed"),
    );
    const dialogs: string[] = [];
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.message());
      void dialog.accept();
    });
    await feedback.getByRole("button", { name: "Change Human", exact: true }).click();
    await page.getByText(/^This Preset could not be loaded\./).waitFor();
    assert.deepEqual(dialogs, ["Discard the changes on this form and go back to the Preset?"]);
    // With no variable to mark, focus goes to the Preset chooser in Basics.
    await page.waitForFunction(() => globalThis.document.activeElement?.id === "agent-preset");
  });

  // The Preset variable filled a valid allowlist, and the reader then edited that setting in the
  // Configuration JSON. The refusal is of their edit, so it names no Preset variable and offers
  // no Change <variable>, which would discard the edit and render the variable's value again.
  test(`A refused setting the reader edited after the Preset names no Preset variable at ${viewport.width}px`, async (t) => {
    const { namespace, page } = await variablePresetForm(
      t,
      "Edited Preset setting",
      viewport,
      humanAllowlistVariable,
    );
    await page.getByLabel("Human", { exact: true }).fill("oidc:member-01");
    await usePreset(page);
    await openAdvancedSettings(page);
    const configuration = page.getByLabel("Configuration JSON", { exact: true });
    const values = JSON.parse(await configuration.inputValue());
    assert.deepEqual(responseAllowUsers(values), ["occ-workspace-files", "oidc:member-01"]);
    // Identities compare case-insensitively, so the added entry duplicates the machine identity.
    values.gateway.auth.trustedProxy.allowUsers.push("OCC-Workspace-Files");
    await configuration.fill(JSON.stringify(values, null, 2));
    const feedback = await refusedPreflight(page, namespace.id, KUBERNETES_ALLOW_USERS_REFUSAL);
    assert.equal(((await feedback.textContent()) ?? "").includes("Preset variable"), false);
    assert.equal(await feedback.getByRole("button").count(), 0);
  });
}

function responseAllowUsers(values: unknown) {
  const gateway = (values as { gateway?: { auth?: { trustedProxy?: { allowUsers?: unknown } } } })
    .gateway;
  return gateway?.auth?.trustedProxy?.allowUsers;
}

test("The Slack team Preset submits its bound Sources for guided provisioning", async (t) => {
  const fixture = await createBaseConsoleAppFixture(t, {
    agentProvisioning: true,
    channelRuntime: true,
    filesystemConfiguration: true,
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Slack team", { ready: true });
  const file = new URL("../../deploy/examples/slack-team-preset.json", import.meta.url);
  const preset = await createPreset(
    fixture,
    namespace.id,
    JSON.parse(await readFile(file, "utf8")),
  );
  const { page } = await newPage(t, fixture);
  const inputs = {
    Name: "Slack Agent",
    "Namespace Id": namespace.id,
    Model: "gpt-5",
    "Model Source Id": `cs_${crypto.randomUUID()}`,
    "Slack App Source Id": `cs_${crypto.randomUUID()}`,
    "Slack Bot Source Id": `cs_${crypto.randomUUID()}`,
    "Slack Owner Id": "U0123456789",
    "Slack Channel Id": "C0123456789",
  };
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
  const chooser = page.locator(".create-preset");
  for (const [label, value] of Object.entries(inputs)) {
    await chooser.getByLabel(label, { exact: true }).fill(value);
  }
  await page.getByRole("button", { name: "Use Preset" }).click();
  // Check the actual submission here. The PostgreSQL Worker suite covers admission and queueing.
  const submitted = page.waitForRequest(/\/agents\/(?:validate|provision)$/);
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  const request = await submitted;
  assert.equal(request.url(), `${fixture.origin}/namespaces/${namespace.id}/agents/provision`);
  assert.equal(request.postDataJSON().development, false, "a Preset cannot opt into development");
  const { harnessAuth, configuration } = request.postDataJSON();
  const { SLACK_APP_TOKEN, SLACK_BOT_TOKEN } = configuration.secretBindings;
  assert.deepEqual(harnessAuth, {
    method: "credential_source",
    sourceId: inputs["Model Source Id"],
  });
  assert.equal(SLACK_APP_TOKEN.source.id, inputs["Slack App Source Id"]);
  assert.equal(SLACK_BOT_TOKEN.source.id, inputs["Slack Bot Source Id"]);
});

test("Preset launch reuses a model Credential Source in the Agent draft", async (t) => {
  const fixture = await createTokenServiceConsoleFixture(t);
  const namespace = await fixture.createNamespace("Source Preset", { ready: true });
  const sources = `/namespaces/${namespace.id}/credential-sources`;
  const response = await fixture.request("POST", sources, {
    body: {
      name: "Preset model credential",
      type: "static",
      secret: "at-preset-source-fixture",
      config: { provider_preset: "codex-pat" },
    },
  });
  const source = fixture.fixtureResponse(
    response,
    201,
    CredentialSourceResponse,
    "create model Source",
  ).data;
  const harnessAuth = { method: "credential_source", sourceId: source.id } as const;
  const values = createHarnessConfiguration("codex", "{{ vars.model }}");
  // An explicit roster can choose its model on the main Agent without a default model.
  const preset = await createPreset(fixture, namespace.id, {
    name: "source-backed-model",
    template: {
      variables: { model: { type: "string" } },
      agent: { name: "Source Preset Agent", executionMode: "dedicated", harnessAuth },
      configuration: {
        values: {
          ...values,
          agents: { ownership: "explicit", entries: { main: values.agents.defaults } },
        },
      },
    },
  });

  const member = await fixture.createNamespaceMember("fixed-source-preset-editor", namespace.id, [
    ...AGENT_READ,
    ["create", "agent"],
    ["create", "configuration"],
    ["read", "preset"],
    ["read", "credential_source"],
    ["operate", "credential_source"],
  ]);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`, member.credentials);
  await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
  await page.locator(".create-preset").getByLabel("Model", { exact: true }).fill("gpt-6-astra");
  await page.getByRole("button", { name: "Use Preset" }).click();
  await page.getByText(`Preset authentication: Credential Source · ${source.id}`).waitFor();
  const created = await createAgentThroughForm(page, fixture, namespace.id);
  await page.waitForURL((url) => url.pathname === `/console/agents/${created.id}`);

  assert.deepEqual(created.harnessAuth, harnessAuth);
  assert.deepEqual(created.credentialSources, [{ sourceId: source.id }]);
  assert.equal(pathRequests(requests, "POST", sources).length, 0);
  assert.equal(accessBindingPostRequests(requests, namespace.id).length, 0);
  const saved = await fixture.request("GET", `/namespaces/${namespace.id}/agents/${created.id}`);
  assert.deepEqual(saved.data.harnessAuth, harnessAuth);
  assert.deepEqual(saved.data.credentialSources, [{ sourceId: source.id }]);
});

test("A fixed model Source Preset uses the draft path after selecting a Slack Plugin account", async (t) => {
  const { fixture, namespace } = await createProxyModelFixture(t, "Preset Plugin account", {
    agentProvisioning: true,
    filesystemConfiguration: true,
  });
  const driver = new OCCPluginDriver();
  fixture.controller.registerDriver(driver);
  fixture.controller.selectDriver("plugin", driver.id);
  const sourcesPath = `/namespaces/${namespace.id}/credential-sources`;
  const model = fixture.fixtureResponse(
    await fixture.request("POST", sourcesPath, {
      body: {
        name: "Preset model",
        type: "static",
        secret: randomUUID(),
        config: { provider_preset: "openai" },
      },
    }),
    201,
    CredentialSourceResponse,
    "create model Source",
  ).data;
  const template = await fixture.request("POST", "/connection-templates", {
    body: {
      namespaceId: namespace.id,
      displayName: "Slack account",
      mode: "static",
      destinations: [{ methods: ["POST"], host: "mcp.slack.com", port: 443, path: "/mcp" }],
    },
  });
  assert.equal(template.status, 201);
  const account = fixture.fixtureResponse(
    await fixture.request("POST", sourcesPath, {
      body: {
        name: "Saved Slack account",
        type: "static",
        secret: randomUUID(),
        connectionTemplateId: template.data.id,
      },
    }),
    201,
    CredentialSourceResponse,
    "create Slack account Source",
  ).data;
  const harnessAuth = { method: "credential_source", sourceId: model.id } as const;
  const preset = await createPreset(fixture, namespace.id, {
    name: "fixed-model-plugin-account",
    template: {
      variables: {},
      agent: { name: "Preset Plugin Agent", executionMode: "dedicated", harnessAuth },
      configuration: { values: createHarnessConfiguration("openclaw", "gpt-4.1") },
    },
  });
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
  await page.getByRole("button", { name: "Use Preset", exact: true }).click();

  // Model-only plans can use the guided caller. In-memory state cannot admit its durable job.
  const guided = await submitCreateAgent(page, fixture, namespace.id, {
    path: "agents/provision",
    status: 503,
  });
  assert.deepEqual(guided.request().postDataJSON().harnessAuth, harnessAuth);
  assert.equal(agentPostRequests(requests, namespace.id).length, 0);

  // Start a fresh variation rather than relying on the guided caller's 503 recovery state.
  await page.goto(`${fixture.origin}/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
  await page.getByRole("button", { name: "Use Preset", exact: true }).click();
  // A managed Plugin account belongs to the full Agent draft, which preserves its exact Source.
  await openCreateTab(page, "plugins");
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  await dialog.getByRole("button", { name: "Slack", exact: true }).click();
  await dialog.getByRole("button", { name: "Add Slack", exact: true }).click();
  await dialog.getByLabel("Slack user account", { exact: true }).selectOption(account.id);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  const agentPath = `/namespaces/${namespace.id}/agents`;
  const preflight = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      [`${agentPath}/validate`, `${agentPath}/provision`].includes(
        new URL(response.url()).pathname,
      ),
  );
  const configuration = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      [`/namespaces/${namespace.id}/configurations`, `${agentPath}/provision`].includes(
        new URL(response.url()).pathname,
      ),
  );
  const submitted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      [agentPath, `${agentPath}/provision`].includes(new URL(response.url()).pathname),
  );
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  const validated = await preflight;
  assert.equal(new URL(validated.url()).pathname, `${agentPath}/validate`);
  assert.equal(validated.status(), 204);
  const configured = await configuration;
  assert.equal(configured.status(), 201, await configured.text());
  const reply = await submitted;
  assert.equal(
    new URL(reply.url()).pathname,
    agentPath,
    `Plugin account submission: ${reply.status()}`,
  );
  const created = (await createdReply(fixture, reply, AgentResponse)).data;
  assert.deepEqual(created.harnessAuth, harnessAuth);
  assert.equal(
    pathRequests(requests, "POST", sourcesPath).length,
    0,
    "both selections reuse saved Sources",
  );
  assert.ok(isRecord(created.plugins));
  const plugin = created.plugins["occ-plugin:slack@1.0.1"];
  assert.ok(isRecord(plugin));
  assert.ok(isRecord(plugin.driverPolicy));
  assert.deepEqual(plugin.driverPolicy.servers, {
    account: { sourceId: account.id, tools: {} },
  });
  assert.match(String(plugin.releaseSha256), /^[a-f0-9]{64}$/u);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/provision`).length,
    1,
  );
  const saved = await fixture.request("GET", `/namespaces/${namespace.id}/agents/${created.id}`);
  assert.deepEqual(saved.data.plugins, created.plugins);
});

test("embedded OpenClaw enrolls and replaces its model Credential Source without a Namespace Secret", async (t) => {
  const secretDriver = createTestSecretDriver({ id: "embedded-model-custody" });
  const computeDriver = Object.assign(
    createTestKubernetesComputeDriver("console-embedded-compute", { gatewayRuntime: true }),
    {
      async ensureNamespace(namespace: Namespace) {
        return { namespaceId: namespace.id, namespaceReady: true };
      },
    },
  );
  const installation = createInstallationDriverConfiguration();
  installation.drivers.compute.id = computeDriver.id;
  Object.assign(installation.drivers, { token_service: { id: "occ", configuration: {} } });
  const runtime = await loadInstallationFile(t, installation);
  assert.ok(runtime);
  let state: PlatformStateStore | undefined;
  const fixture = await createBaseConsoleAppFixture(t, {
    defaultPresets: [defaultCodexPreset],
    secretDriver,
    computeDriver,
    gatewayStartupSourceDelivery: gatewayStartupSourceDelivery({ ...runtime, computeDriver }),
    wrapState(current: PlatformStateStore) {
      state = current;
      return current;
    },
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Embedded model Source", { ready: true });
  assert.ok(state);
  const { owner } = await installDeviceTokenService(fixture.controller, state, secretDriver, "occ");
  const root = `/namespaces/${namespace.id}`;
  const sourcePath = `${root}/credential-sources`;

  // Embedded startup uses the static value directly, even when its Source has a Template.
  const template = await fixture.request("POST", "/connection-templates", {
    body: {
      namespaceId: namespace.id,
      displayName: "Model requests",
      mode: "static",
      destinations: [
        { methods: ["POST"], host: "api.openai.com", port: 443, path: "/v1/responses" },
      ],
    },
  });
  assert.equal(template.status, 201);
  const replacement = fixture.fixtureResponse(
    await fixture.request("POST", sourcePath, {
      body: {
        name: "Replacement key",
        type: "static",
        connectionTemplateId: template.data.id,
        secret: randomUUID(),
      },
    }),
    201,
    CredentialSourceResponse,
    "create replacement model Source",
  ).data;
  // Seed the selected owner at the trusted post-exchange boundary; embedded must not offer
  // this renewable credential. Separate OAuth browser coverage exercises the exchange itself.
  const oauth = await owner.createSource(
    {
      type: "oauth2-refresh-token",
      namespaceId: namespace.id,
      name: "Codex OAuth",
      consent: {
        kind: "builtin_codex",
        ownerPrincipalId: fixture.principal.id,
        account: { accountId: "replacement-account", planType: "plus", isFedramp: false },
      },
      grant: {
        accessToken: randomUUID(),
        refreshToken: randomUUID(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        requestedScopes: ["openid"],
        grantedScopes: ["openid"],
      },
    },
    t.signal,
  );
  const listed = await fixture.request("GET", sourcePath);
  assert.equal(listed.status, 200);
  assert.ok(listed.data.some((item: { id: string }) => item.id === oauth.id));
  const embeddedWarning =
    "Embedded OpenClaw is a testing mode. The Gateway and its tools can read and use the model key directly. Updating the Credential Source requires a managed redeploy.";
  const preset = await createPreset(fixture, namespace.id, {
    name: "embedded-model-source",
    template: {
      variables: { name: { type: "string" }, model: { type: "string" } },
      agent: {
        name: "{{ vars.name }}",
        executionMode: "embedded",
        harnessAuth: { method: "api_key" },
      },
      configuration: { values: createHarnessConfiguration("openclaw", "{{ vars.model }}") },
    },
  });

  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
  await page.locator(".create-preset").getByLabel("Name", { exact: true }).fill("Embedded model");
  await page.locator(".create-preset").getByLabel("Model", { exact: true }).fill("gpt-5");
  assert.equal(await page.getByLabel("Model Secret", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "Use Preset" }).click();
  const picker = page.getByLabel("Model credential", { exact: true });
  await picker.selectOption(replacement.id);
  assert.equal(
    (await optionValues(picker)).some(({ value }) => value === oauth.id),
    false,
  );
  await picker.focus();
  await picker.selectOption("new");
  const dialog = page.getByRole("dialog", { name: "Create Credential Source" });
  const key = dialog.locator("#credential-source-value");
  assert.equal(
    await key.evaluate((node) => getComputedStyle(node).getPropertyValue("-webkit-text-security")),
    "disc",
  );
  assert.equal(await dialog.locator("#credential-source-choice").inputValue(), "plain");
  await key.fill("discarded-key");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.locator("#credential-source-form").waitFor({ state: "detached" });
  assert.equal(await picker.inputValue(), replacement.id);
  assert.ok(await hasFocus(picker));
  const credential = randomUUID();
  const enrollment = responseTo(page, "POST", fixture.origin + sourcePath);
  await enterModelCredential(page, credential);
  // A non-Channel Gateway binding belongs to the same Embedded Pod as the model.
  await openCreateTab(page, "configuration");
  const json = page.getByLabel("Configuration JSON", { exact: true });
  await json.fill(
    JSON.stringify({
      ...JSON.parse(await json.inputValue()),
      cron: { webhookToken: "${GW_HOOK_TOKEN}" },
    }),
  );
  await page.getByLabel("Environment variable", { exact: true }).fill("GW_HOOK_TOKEN");
  await page.getByRole("button", { name: "Add binding", exact: true }).click();
  const hook = page.getByLabel("Credential Source for GW_HOOK_TOKEN", { exact: true });
  await hook.selectOption(replacement.id);
  const created = await createAgentThroughForm(page, fixture, namespace.id);
  const source = (await createdReply(fixture, await enrollment, CredentialSourceResponse)).data;
  assert.equal(source.type, "static");
  assert.equal(source.config?.provider_preset, undefined);
  assert.equal(JSON.stringify(source).includes(credential), false);
  assert.equal(created.executionMode, "embedded");
  assert.deepEqual(created.harnessAuth, { method: "credential_source", sourceId: source.id });
  assert.deepEqual(created.credentialSources, [{ sourceId: source.id }]);

  await page.waitForURL((url) => url.pathname === `/console/agents/${created.id}`);
  await page.getByText("Harness destination", { exact: true }).click();
  await page
    .getByText(
      "Embedded OpenClaw uses its saved Configuration. Model provider overrides are unavailable.",
      { exact: true },
    )
    .waitFor();
  assert.equal(await page.getByLabel("Harness settings", { exact: true }).isVisible(), false);
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await waitForInputValue(hook, replacement.id);
  await hook.focus();
  await hook.selectOption(source.id);
  const configurationPath = `${root}/configurations/${created.configurationId}`;
  const replaceHook = responseTo(page, "PATCH", `${fixture.origin}${configurationPath}`);
  await page.getByRole("button", { name: "Save Configuration", exact: true }).click();
  assert.equal((await replaceHook).status(), 200);
  assert.deepEqual((await fixture.request("GET", configurationPath)).data.secretBindings, {
    GW_HOOK_TOKEN: { source: source.ref, delivery: { type: "env" } },
  });
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  await page
    .getByText(`${embeddedWarning} Saving changes the draft; deployment checks Source delivery.`, {
      exact: true,
    })
    .waitFor();
  await page.getByLabel("Model credential", { exact: true }).selectOption(replacement.id);
  const patched = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}${root}/agents/${created.id}` &&
      response.request().method() === "PATCH",
  );
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  assert.equal((await patched).status(), 200);
  await page.getByText("Authentication source saved.", { exact: true }).waitFor();
  const saved = await fixture.request("GET", `${root}/agents/${created.id}`);
  assert.deepEqual(saved.data.harnessAuth, {
    method: "credential_source",
    sourceId: replacement.id,
  });
  assert.deepEqual(saved.data.credentialSources, [{ sourceId: replacement.id }]);
  assert.equal(pathRequests(requests, "POST", `${root}/iam/access-bindings`).length, 0);
  assert.equal(pathRequests(requests, "POST", sourcePath).length, 1);
  assert.equal(
    JSON.stringify(agentPostRequests(requests, namespace.id)).includes(credential),
    false,
  );
  assert.equal(JSON.stringify(await consoleStorage(page)).includes(credential), false);

  // Converting a draft without authentication, then replacing an admitted Source, needs Agent
  // update and exact Source operate, not Agent create. Discovery read lets the editor choose;
  // it is not needed to retain or save the current known ID after discovery access is removed.
  const editorAgent = await fixture.createAgent(
    namespace.id,
    "Editor embedded model",
    createHarnessConfiguration("openclaw", "gpt-5"),
    { executionMode: "embedded", harnessAuth: null },
  );
  const editorAgentPath = `${root}/agents/${editorAgent.id}`;
  const editorLabel = "embedded-source-editor";
  const editor = await fixture.createNamespaceMember(editorLabel, namespace.id, [
    ...AGENT_READ,
    ["update", "agent"],
    ["read", "credential_source"],
    ["operate", "credential_source"],
  ]);
  const { page: editorPage } = await newPage(t, fixture);
  const editorRequests = apiRequests(editorPage, fixture.origin);
  await login(
    editorPage,
    fixture,
    detailUrl(fixture, namespace.id, editorAgent.id, "draft", "credentials"),
    editor.credentials,
  );
  await editorPage
    .getByLabel("Authentication source", { exact: true })
    .selectOption("credential_source");
  await editorPage.getByLabel("Model credential", { exact: true }).selectOption(replacement.id);
  const firstSource = responseTo(editorPage, "PATCH", `${fixture.origin}${editorAgentPath}`);
  await editorPage.getByRole("button", { name: "Save authentication source", exact: true }).click();
  const converted = await firstSource;
  assert.equal(converted.status(), 200);
  const convertedAgent = (await converted.json()).data;
  assert.deepEqual(convertedAgent.harnessAuth, {
    method: "credential_source",
    sourceId: replacement.id,
  });
  assert.deepEqual(convertedAgent.credentialSources, [{ sourceId: replacement.id }]);
  await editorPage.getByText("Authentication source saved.", { exact: true }).waitFor();

  await editorPage.getByLabel("Model credential", { exact: true }).selectOption(source.id);
  const editorPatched = responseTo(editorPage, "PATCH", `${fixture.origin}${editorAgentPath}`);
  await editorPage.getByRole("button", { name: "Save authentication source", exact: true }).click();
  assert.equal((await editorPatched).status(), 200);
  await editorPage.getByText("Authentication source saved.", { exact: true }).waitFor();
  await settlePageRequests(editorPage);

  revokeMemberGrant(fixture, editorLabel, ["read", "credential_source"]);
  const undiscoverable = responseTo(editorPage, "GET", `${fixture.origin}${sourcePath}`);
  await editorPage.reload();
  const emptyList = await undiscoverable;
  assert.equal(emptyList.status(), 200);
  assert.deepEqual((await emptyList.json()).data, []);
  await waitForInputValue(editorPage.getByLabel("Model credential", { exact: true }), source.id);
  const knownIdPatched = responseTo(editorPage, "PATCH", `${fixture.origin}${editorAgentPath}`);
  await editorPage.getByRole("button", { name: "Save authentication source", exact: true }).click();
  assert.equal((await knownIdPatched).status(), 200);
  assert.equal(pathRequests(editorRequests, "GET", `${root}/agent-capabilities`).length, 0);
  assert.equal(pathRequests(editorRequests, "POST", `${root}/iam/access-bindings`).length, 0);

  // Selecting an existing Source must submit that exact canonical binding without enrolling
  // another credential or writing Agent IAM policy from the browser.
  await page.goto(`${fixture.origin}/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
  await page
    .locator(".create-preset")
    .getByLabel("Name", { exact: true })
    .fill("Reused embedded model");
  await page.locator(".create-preset").getByLabel("Model", { exact: true }).fill("gpt-5");
  await page.getByRole("button", { name: "Use Preset" }).click();
  await page.getByLabel("Model credential", { exact: true }).selectOption(replacement.id);
  const reused = await createAgentThroughForm(page, fixture, namespace.id);
  assert.deepEqual(reused.harnessAuth, { method: "credential_source", sourceId: replacement.id });
  assert.deepEqual(reused.credentialSources, [{ sourceId: replacement.id }]);
  await page.waitForURL((url) => url.pathname === `/console/agents/${reused.id}`);
  assert.equal(pathRequests(requests, "POST", sourcePath).length, 1);
  assert.equal(pathRequests(requests, "POST", `${root}/iam/access-bindings`).length, 0);

  // A fixed Preset has no picker; it still needs the direct-access and redeploy warning.
  const fixed = await createPreset(fixture, namespace.id, {
    name: "Embedded with a saved model key",
    template: {
      agent: {
        name: "Fixed embedded model",
        executionMode: "embedded",
        harnessAuth: { method: "credential_source", sourceId: replacement.id },
      },
      configuration: { values: createHarnessConfiguration("openclaw", "gpt-5") },
    },
  });
  await page.goto(`${fixture.origin}/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(fixed.id);
  await page.getByRole("button", { name: "Use Preset" }).click();
  await page.getByText(embeddedWarning, { exact: true }).waitFor();
});

async function openSourcePresetDraft(t: TestContext, label: string) {
  const fixture = await createTokenServiceConsoleFixture(t);
  const namespace = await fixture.createNamespace(label, { ready: true });
  const preset = await createPreset(fixture, namespace.id, standardCodexPreset);
  const member = await fixture.createNamespaceMember("source-preset-editor", namespace.id, [
    ...AGENT_READ,
    ["create", "agent"],
    ["create", "configuration"],
    ["read", "preset"],
    ["create", "credential_source"],
    ["read", "credential_source"],
    ["operate", "credential_source"],
  ]);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`, member.credentials);
  await selectModelPreset(page, preset.id, "Requested model");
  await usePreset(page);
  await page.getByLabel("Model credential", { exact: true }).selectOption("new");
  await page.locator("#credential-source-value").fill("synthetic-source-receipt-key");
  return { fixture, namespace, page, requests };
}

async function resubmitLockedForm(page: Page, selector: string) {
  await page.locator(selector).evaluate((form: HTMLFormElement) => form.requestSubmit());
  await settlePageRequests(page);
}

async function checkUnconfirmedSource(page: Page) {
  await page.getByText("Source not confirmed", { exact: true }).waitFor();
  assert.equal(await page.locator("#credential-source-value").inputValue(), "");
  assert.ok(await page.getByRole("button", { name: "Create Source", exact: true }).isDisabled());
  await resubmitLockedForm(page, "#credential-source-form");
  await page.keyboard.press("Escape");
  await page.locator("#credential-source-form").waitFor({ state: "detached" });
  const picker = page.getByLabel("Model credential", { exact: true });
  assert.equal(await picker.inputValue(), "");
  assert.ok(await picker.locator('option[value="new"]').isDisabled());
  await page.getByText("Credential Source creation has an unknown outcome.").waitFor();
}

for (const collection of ["credential-sources", "configurations"] as const) {
  test(`Create does not adopt a different ${collection} creation receipt`, async (t) => {
    const { fixture, namespace, page, requests } = await openSourcePresetDraft(
      t,
      "Create receipts",
    );
    const sourcePath = `/namespaces/${namespace.id}/credential-sources`;
    const other =
      collection === "credential-sources"
        ? fixture.fixtureResponse(
            await fixture.request("POST", sourcePath, {
              body: {
                name: "Other model credential",
                type: "static",
                secret: "synthetic-other-key",
                config: { provider_preset: "openai" },
              },
            }),
            201,
            CredentialSourceResponse,
            "create other Source",
          ).data
        : await fixture.createConfiguration(namespace.id, nativeValues("other"));
    const path = `/namespaces/${namespace.id}/${collection}`;
    await page.route(fixture.origin + path, async (route) => {
      if (route.request().method() !== "POST") {
        return route.fallback();
      }
      // The requested write commits, but its answer is replaced by a different genuine record.
      const actual = await route.fetch();
      assert.equal(actual.status(), 201);
      const reply = await actual.json();
      assert.notEqual(reply.data.id, other.id);
      await route.fulfill({ status: 201, json: { data: other, meta: reply.meta } });
    });
    const save = page.getByRole("button", { name: "Create Source", exact: true });
    await save.click();
    if (collection === "credential-sources") {
      await checkUnconfirmedSource(page);
    } else {
      await page.locator("#credential-source-form").waitFor({ state: "detached" });
      const reply = await submitCreateAgent(page, fixture, namespace.id, { path: collection });
      assert.equal(reply.status(), 201);
      await page
        .getByRole("alert")
        .filter({ hasText: /unknown outcome|Outcome unknown/i })
        .waitFor();
      assert.ok(await page.getByRole("button", { name: "Create Agent", exact: true }).isDisabled());
      await resubmitLockedForm(page, "#create-agent-form");
    }
    assert.equal(pathRequests(requests, "POST", sourcePath).length, 1);
    assert.equal(
      configurationPostRequests(requests, namespace.id).length,
      collection === "configurations" ? 1 : 0,
    );
    assert.equal(agentPostRequests(requests, namespace.id).length, 0);
    assert.equal(accessBindingPostRequests(requests, namespace.id).length, 0);
  });
}

test("Create locks an uncertain Source enrollment instead of submitting it twice", async (t) => {
  const { fixture, namespace, page, requests } = await openSourcePresetDraft(t, "Unknown Source");
  const sourcePath = `/namespaces/${namespace.id}/credential-sources`;
  let committed = false;
  await page.route(fixture.origin + sourcePath, async (route) => {
    if (route.request().method() !== "POST") {
      return route.fallback();
    }
    const actual = await route.fetch();
    assert.equal(actual.status(), 201);
    committed = true;
    await route.abort("failed");
  });
  const save = page.getByRole("button", { name: "Create Source", exact: true });
  await save.click();
  await checkUnconfirmedSource(page);
  assert.equal(committed, true);
  assert.equal(pathRequests(requests, "POST", sourcePath).length, 1);
  assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
  assert.equal(agentPostRequests(requests, namespace.id).length, 0);
});

test("SWE Preset selects PAT enrollment in the normal Create form", async (t) => {
  const fixture = await createTokenServiceConsoleFixture(t);
  const namespace = await fixture.createNamespace("Method-only preset", { ready: true });
  const artifact: unknown = JSON.parse(
    await readFile(new URL("../../deploy/presets/swe-preset.json", import.meta.url), "utf8"),
  );
  const preset = await createPreset(fixture, namespace.id, artifact);
  const member = await fixture.createNamespaceMember("swe-preset-source-creator", namespace.id, [
    ...AGENT_READ,
    ["create", "agent"],
    ["create", "configuration"],
    ["read", "preset"],
    ["create", "credential_source"],
    ["read", "credential_source"],
    ["operate", "credential_source"],
  ]);

  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`, member.credentials);
  await selectModelPreset(page, preset.id, "Method-only Codex Agent", "gpt-6-astra");
  assert.equal(await page.getByLabel("Model Secret", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "Use Preset" }).click();
  await page.getByLabel("Model credential", { exact: true }).selectOption("new");
  const credential = page.locator("#credential-source-value");
  await credential.waitFor();
  assert.equal(await page.locator("#credential-source-choice").inputValue(), "model:codex-pat");
  assert.equal(await credential.inputValue(), "");
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "← Agents" }).click();
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.getByLabel("Agent name", { exact: true }).waitFor();
  await page.waitForFunction(
    () =>
      globalThis.document.querySelector<HTMLSelectElement>("#agent-auth-method")?.disabled ===
      false,
  );
  assert.equal(
    await page.getByLabel("Agent name", { exact: true }).inputValue(),
    "Method-only Codex Agent",
  );
  assert.equal(
    await page.getByLabel("Authentication method", { exact: true }).inputValue(),
    "codex_pat",
  );
  assert.equal(await page.getByLabel("Model Secret", { exact: true }).count(), 0);
  await page.getByLabel("Model credential", { exact: true }).selectOption("new");
  assert.equal(await credential.inputValue(), "");
  await page.getByRole("button", { name: "Create Source", exact: true }).click();
  assert.equal(await credential.getAttribute("aria-invalid"), "true");
  assert.equal(nonAuthWriteRequests(requests).length, 0);

  const modelToken = "at-method-only-preset-fixture";
  await credential.fill(modelToken);
  const [source] = await Promise.all([
    waitForCodexPatSource(page, fixture, namespace.id),
    page.getByRole("button", { name: "Create Source", exact: true }).click(),
  ]);
  // The shipped SWE Preset also prepares Slack references. Remove that optional Channel via the
  // ordinary Configuration editor so this scenario isolates the model credential workflow.
  await openAdvancedSettings(page);
  const configuration = page.getByLabel("Configuration JSON", { exact: true });
  const values = JSON.parse(await configuration.inputValue());
  delete values.channels;
  await configuration.fill(JSON.stringify(values, null, 2));
  const created = await createAgentThroughForm(page, fixture, namespace.id);
  await page.waitForURL((url) => url.pathname === `/console/agents/${created.id}`);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    1,
  );
  const agentWrites = agentPostRequests(requests, namespace.id);
  assert.equal(agentWrites.length, 1);
  const body = agentWrites[0]?.body;
  assert.ok(isRecord(body));
  const harnessAuth = { method: "credential_source", sourceId: source.id } as const;
  assert.deepEqual(body.harnessAuth, harnessAuth);
  assert.deepEqual(created.harnessAuth, harnessAuth);
  assert.deepEqual(created.credentialSources, [{ sourceId: source.id }]);
  const saved = await fixture.request("GET", `/namespaces/${namespace.id}/agents/${created.id}`);
  assert.deepEqual(saved.data.harnessAuth, harnessAuth);
  assert.deepEqual(saved.data.credentialSources, [{ sourceId: source.id }]);
  const preflight = pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/validate`);
  assert.deepEqual(
    preflight.map(({ body }) => (body as { harnessAuth: unknown }).harnessAuth),
    [{ method: "codex_pat" }, harnessAuth],
  );
  assert.equal(JSON.stringify(body).includes(modelToken), false);
  assert.equal(JSON.stringify(await consoleStorage(page)).includes(modelToken), false);
});

test("Create Agent reuses its PAT Source and resumes plugin prefetch after an Agent conflict", async (t) => {
  const fixture = await createTokenServiceConsoleFixture(t);
  const driver = new CodexPluginDriver();
  const sourceValue = "at-picker-created-model-token";
  // The resumed request must reach the Driver with the same saved PAT.
  driver.discoverCatalog = async ({ accessToken }) => {
    assert.equal(accessToken, sourceValue);
    return { plugins: [], nextCursor: null };
  };
  fixture.controller.registerDriver(driver);
  fixture.controller.selectDriver("plugin", driver.id);
  const namespace = await fixture.createNamespace("Create credential picker", { ready: true });
  const member = await fixture.createNamespaceMember("pat-plugin-editor", namespace.id, [
    ...AGENT_READ,
    ["create", "agent"],
    ["create", "configuration"],
    ["read", "preset"],
    ["create", "credential_source"],
    ["read", "credential_source"],
    ["operate", "credential_source"],
  ]);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  // Install before the form can schedule a catalog read on the real clock.
  await page.clock.install({ time: new Date("2026-09-27T12:00:00Z") });
  await page.clock.pauseAt(new Date("2026-09-27T12:00:01Z"));
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`, member.credentials);
  await useDefaultPreset(page);
  await page.getByLabel("Agent name", { exact: true }).fill("Existing picker Agent");
  await page.getByLabel("Authentication method", { exact: true }).selectOption("codex_pat");
  const model = page.getByLabel("Model ID", { exact: true });
  if (!(await model.isVisible())) {
    await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  }
  await model.fill("gpt-5.1");
  await model.press("Tab");
  const [modelSource] = await Promise.all([
    waitForCodexPatSource(page, fixture, namespace.id),
    enterModelCredential(page, sourceValue),
  ]);
  assert.equal(JSON.stringify(await consoleStorage(page)).includes(sourceValue), false);

  const submitStarted = Promise.withResolvers<void>();
  const submitRelease = Promise.withResolvers<void>();
  t.after(() => submitRelease.resolve());
  let raced = false;
  await page.route(`${fixture.origin}/namespaces/${namespace.id}/agents`, async (route) => {
    if (route.request().method() === "POST") {
      submitStarted.resolve();
      await submitRelease.promise;
      // Another create takes the name after the preflight, so the API refuses the first create.
      if (!raced) {
        raced = true;
        await fixture.createAgent(
          namespace.id,
          "Existing picker Agent",
          createHarnessConfiguration("codex", "gpt-5.1"),
          {
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: modelSource.id },
            credentialSources: [{ sourceId: modelSource.id }],
          },
        );
      }
    }
    await route.continue();
  });
  const save = page.getByRole("button", { name: "Create Agent", exact: true });
  const catalogPath = `/namespaces/${namespace.id}/agents/plugins`;
  const catalogRequestsBeforeSubmit = pathRequests(requests, "POST", catalogPath).length;
  const conflict = responseTo(page, "POST", `${fixture.origin}/namespaces/${namespace.id}/agents`);
  await save.click();
  await within(submitStarted.promise, "the held create request");
  // A prefetch due during submission must resume after the real duplicate-name rejection.
  await page.clock.runFor(300);
  assert.equal(pathRequests(requests, "POST", catalogPath).length, catalogRequestsBeforeSubmit);
  submitRelease.resolve();
  assert.equal((await conflict).status(), 409);
  await page.getByText(AGENT_NAME_CONFLICT).waitFor();
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    1,
  );
  const prefetched = responseTo(page, "POST", `${fixture.origin}${catalogPath}`);
  await page.clock.runFor(300);
  const response = await prefetched;
  assert.equal(response.status(), 200);
  assert.deepEqual(response.request().postDataJSON(), {
    harnessId: "codex",
    credentialSource: modelSource.ref,
  });
  const plugins = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  assert.equal(await plugins.isVisible(), false);
  await openCreateTab(page, "plugins");
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  await plugins.getByText("No plugins were returned.", { exact: true }).waitFor();
  await plugins.getByRole("button", { name: "Done", exact: true }).click();

  await openCreateTab(page, "basics");
  await page.getByLabel("Agent name", { exact: true }).fill("Picker credential Agent");
  const created = await createAgentThroughForm(page, fixture, namespace.id);
  await page.waitForURL((url) => url.pathname === `/console/agents/${created.id}`);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    1,
  );
  assert.deepEqual(created.harnessAuth, { method: "credential_source", sourceId: modelSource.id });
  assert.deepEqual(created.credentialSources, [{ sourceId: modelSource.id }]);
  assert.equal(agentPostRequests(requests, namespace.id).length, 2);
});

test("Preset list names the Namespace read a Restriction denies", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Preset Namespace read");
  await createPreset(fixture, namespace.id, standardCodexPreset);
  const { page } = await newPage(t, fixture);
  const list = `/namespaces/${namespace.id}/presets`;
  // Hold the actual Namespace-read restriction only for this list request, so the rest of the form remains available.
  await page.route(
    fixture.origin + list,
    async (route) => {
      const denial = restrict(fixture.policy, "read", "namespace", {
        namespaceId: namespace.id,
        resourceId: namespace.id,
      });
      const response = await route.fetch().finally(() => liftRestriction(fixture.policy, denial));
      assert.equal(response.status(), 403);
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page
    .getByText(`Presets unavailable. ${namespaceListDenied("Presets")}`, { exact: true })
    .waitFor();
  await page.getByLabel("Agent name", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Preset", { exact: true }).inputValue(), "");
});

async function holdPresetRead(t: TestContext, page: Page, path: string) {
  const { resolve: release, promise: blocked } = Promise.withResolvers<void>();
  const { resolve: observe, promise: observed } = Promise.withResolvers<Request>();
  t.after(() => release());
  await page.route(path, async (route) => {
    if (route.request().method() === "GET") {
      observe(route.request());
      await blocked;
    }
    await route.fallback();
  });
  return { requested: () => within(observed, `the held GET ${path}`), release };
}

test("Preset picker ignores stale Preset responses after switching selection", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Preset picker race");
  const first = await createPreset(fixture, namespace.id, {
    name: "First delayed Preset",
    template: {
      variables: { firstName: { type: "string" } },
      agent: { name: "{{ vars.firstName }}", executionMode: "embedded" },
    },
  });
  const second = await createPreset(fixture, namespace.id, {
    name: "Second current Preset",
    template: {
      variables: { secondName: { type: "string" } },
      agent: { name: "{{ vars.secondName }}", executionMode: "embedded" },
    },
  });

  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  await routeInstallationWithoutProvisioning(page, fixture);
  const firstPath = `/namespaces/${namespace.id}/presets/${first.id}`;
  const held = await holdPresetRead(t, page, `**${firstPath}`);
  let firstRequest: Request;
  try {
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await page.getByLabel("Preset", { exact: true }).selectOption(first.id);
    firstRequest = await held.requested();
    assert.equal(firstRequest.url(), fixture.origin + firstPath);
    await page.getByLabel("Preset", { exact: true }).selectOption(second.id);
    await page.getByLabel("Second Name", { exact: true }).waitFor();
  } finally {
    held.release();
  }
  const response = await within(firstRequest.response(), "the released first Preset response");
  assert.ok(response);
  const released = fixture.fixtureResponse(
    { status: response.status(), body: await response.json() },
    200,
    PresetResponse,
    "released first Preset",
  ).data;
  assert.equal(released.id, first.id);
  assert.deepEqual(released.template, first.template);
  // The page has read the stale response and run its handler.
  await waitForSettledFetches(page, firstPath, 1);
  assert.equal(await startedFetches(page, firstPath), 1);
  assert.equal(await page.getByLabel("First Name", { exact: true }).count(), 0);
  await page.getByLabel("Second Name", { exact: true }).fill("Current Agent");
  assert.equal(await (await usePreset(page)).inputValue(), "Current Agent");
});

test("a default starter creation form survives every exit but a confirmed Cancel", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Creation exit");
  const otherNamespace = await fixture.createNamespace("Other Namespace", { ready: true });
  const savedAgent = await fixture.createAgent(namespace.id, "Saved Agent");
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const dialogs: string[] = [];
  let acceptDialogs = false;
  page.on("dialog", async (dialog) => {
    dialogs.push(`${dialog.type()}: ${dialog.message()}`);
    await (acceptDialogs ? dialog.accept() : dialog.dismiss());
  });
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);

  const create = page.getByRole("button", { name: "Create Agent", exact: true });
  const cancel = page.getByRole("button", { name: "Cancel", exact: true });
  const name = page.getByLabel("Agent name", { exact: true });
  const userFile = page.getByLabel("USER.md", { exact: true });
  for (const exit of ["breadcrumb", "sidebar", "history", "namespace"]) {
    await page.getByRole("button", { name: "Create Agent", exact: true }).click();
    await useDefaultPreset(page);
    await page.getByLabel("Agent name", { exact: true }).fill(`Kept ${exit}`);
    await openCreateTab(page, "workspace");
    await userFile.fill(`Kept workspace ${exit}`);

    if (exit === "breadcrumb") {
      await page.getByRole("link", { name: "← Agents" }).click();
    } else if (exit === "sidebar") {
      await page
        .getByRole("navigation", { name: "Main navigation" })
        .getByRole("link", { name: "Agents", exact: true })
        .click();
    } else if (exit === "history") {
      await page.goBack();
    } else {
      await page.getByLabel("Namespace", { exact: true }).selectOption(otherNamespace.id);
      await create.click();
      // Drafts belong to their Namespace: the other one starts from the choices.
      await page.locator("#create-agent-form").waitFor();
      assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "");
      await page.getByLabel("Namespace", { exact: true }).selectOption(namespace.id);
    }

    // History re-entry and the normal Create button both return to the kept form.
    if (exit === "history") {
      await page.goForward();
    } else {
      await create.click();
    }
    await openCreateTab(page, "basics");
    await name.waitFor();
    assert.equal(await name.inputValue(), `Kept ${exit}`, exit);
    await openCreateTab(page, "workspace");
    assert.equal(await userFile.inputValue(), `Kept workspace ${exit}`, exit);

    // Cancel is the explicit discard, and it asks first.
    acceptDialogs = false;
    await cancel.click();
    assert.deepEqual(dialogs.splice(0), ["confirm: Discard this draft?"], exit);
    assert.equal(await name.inputValue(), `Kept ${exit}`, exit);
    acceptDialogs = true;
    await cancel.click();
    await create.click();
    assert.deepEqual(dialogs.splice(0), ["confirm: Discard this draft?"], exit);
    await page.locator("#create-agent-form").waitFor();
    await page.getByLabel("Preset", { exact: true }).waitFor();
    assert.equal(await name.inputValue(), "", exit);
    await page.getByRole("link", { name: "← Agents" }).click();
  }

  // An untouched form has nothing to lose: Start over and Cancel leave without asking.
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await useDefaultPreset(page);
  assert.equal(await hasFocus(page.getByRole("heading", { level: 1, name: "Create Agent" })), true);
  await page.getByLabel("Agent name", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Start over", exact: true }).click();
  await page.getByLabel("Preset", { exact: true }).waitFor();
  await useDefaultPreset(page);
  await page.getByLabel("Agent name", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Create Agent", exact: true }).waitFor();
  assert.deepEqual(dialogs, []);

  // Exiting an unsaved form must not mutate or delete an Agent already saved by the user.
  assert.deepEqual(nonAuthWriteRequests(requests), []);
  const result: FixtureResponse<AgentWire> = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${savedAgent.id}`,
  );
  assert.equal(result.status, 200);
  assert.equal(result.data.name, "Saved Agent");
});

async function reopenCreateAgent(page: Page) {
  await page.getByRole("link", { name: "← Agents" }).click();
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
}

async function customizeStarter(
  fixture: ConsoleFixture,
  namespaceId: string,
  { variables, agent }: Pick<PresetTemplate, "variables" | "agent">,
) {
  const starter = await defaultPresetSummary(fixture, namespaceId);
  const defaults = await presetTemplate(fixture, namespaceId, starter.id);
  const template = { ...defaults, variables, agent: { ...defaults.agent, ...agent } };
  const path = `/namespaces/${namespaceId}/presets/${starter.id}`;
  const updated = await fixture.request("PATCH", path, { body: { template } });
  assert.equal(updated.status, 200);
  return starter.id;
}

test("Cancel and Start over ask before discarding changed Preset variables not used yet", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Pending variables", { ready: true });
  // The default Preset needs a variable, which shows once the Preset is chosen.
  const starter = await defaultPresetSummary(fixture, namespace.id);
  const defaults = await presetTemplate(fixture, namespace.id, starter.id);
  const updated = await fixture.request(
    "PATCH",
    `/namespaces/${namespace.id}/presets/${starter.id}`,
    {
      body: {
        template: {
          ...defaults,
          variables: { name: { type: "string" } },
          agent: { ...defaults.agent, name: "{{ vars.name }}" },
        },
      },
    },
  );
  assert.equal(updated.status, 200);

  const { page } = await newPage(t, fixture);
  const dialogs: string[] = [];
  page.on("dialog", async (dialog) => {
    dialogs.push(`${dialog.type()}: ${dialog.message()}`);
    await dialog.dismiss();
  });
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(starter.id);
  const variable = page.getByLabel("Name", { exact: true });
  // The reader types a variable and does not select Use Preset: the form itself is untouched,
  // and the typed value is the only work on the page.
  await variable.fill("Typed and not used");

  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.deepEqual(dialogs.splice(0), ["confirm: Discard this draft?"]);
  assert.equal(await variable.inputValue(), "Typed and not used");

  await page.getByRole("button", { name: "Start over", exact: true }).click();
  assert.deepEqual(dialogs.splice(0), ["confirm: Discard this draft and start again?"]);
  assert.equal(await variable.inputValue(), "Typed and not used");
});

test("a restored default starter chooser keeps its applied form across navigation", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Customized starter");
  const starterId = await customizeStarter(fixture, namespace.id, {
    variables: { name: { type: "string" } },
    agent: { name: "{{ vars.name }}" },
  });

  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(starterId);
  await page.getByLabel("Name", { exact: true }).fill("Restored starter");
  await reopenCreateAgent(page);
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "Restored starter");
  await page.getByRole("button", { name: "Use Preset", exact: true }).click();
  const agentName = page.getByLabel("Agent name", { exact: true });
  assert.equal(await agentName.inputValue(), "Restored starter");
  await reopenCreateAgent(page);
  assert.equal(await agentName.inputValue(), "Restored starter");
});

for (const viewport of consoleViewports) {
  test(`Create Agent keeps keyboard navigation when the default Preset loads at ${viewport.width}px`, async (t) => {
    const { fixture, namespace } = await presetNamespace(t, "Pending section");
    const starter = await defaultPresetSummary(fixture, namespace.id);
    const { page } = await newPage(t, fixture);
    await page.setViewportSize(viewport);
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    const tab = (name: string) => page.getByRole("tab", { name, exact: true });
    const workspace = tab("Workspace files");
    const held = await holdRequests(
      t,
      page,
      `**/namespaces/${namespace.id}/presets/${starter.id}`,
      {
        method: "GET",
        afterServer: true,
      },
    );
    try {
      await page.getByRole("button", { name: "Start with default Preset" }).click();
      assert.equal((await held.requested)?.status(), 200);
      await tab("Basics").click();
      // Moving on from the editor before the reply must leave focus on the chosen tab.
      await page.keyboard.press("ArrowRight");
      // The Settings | JSON switch comes before the editor.
      for (const stop of ["Settings", "JSON"]) {
        await page.keyboard.press("Tab");
        assert.equal(await hasFocus(page.getByRole("button", { name: stop, exact: true })), true);
      }
      await page.keyboard.press("Tab");
      assert.equal(await hasFocus(page.getByLabel("Configuration JSON", { exact: true })), true);
      for (let stop = 0; stop < 3; stop += 1) {
        await page.keyboard.press("Shift+Tab");
      }
      // The last tab starts outside the visible strip on a phone.
      await page.keyboard.press("End");
      assert.equal(await hasFocus(workspace), true);
    } finally {
      held.release();
    }

    const origin = "From Preset · default-codex";
    const badge = page.getByText(origin, { exact: true });
    await badge.waitFor({ state: "attached" });
    assert.equal(await hasFocus(workspace), true);
    assert.equal(await workspace.getAttribute("aria-selected"), "true");
    assert.equal(await page.getByRole("tabpanel", { name: "Workspace files" }).isVisible(), true);
    assert.equal(await badge.isVisible(), true);
    assert.equal(await accessibleDescription(workspace), origin);
    assert.ok(
      await workspace.evaluate((node) => {
        const strip = node.closest('[role="tablist"]')!.getBoundingClientRect();
        const { left, right } = node.getBoundingClientRect();
        // At the end of the strip, scrollLeft is integral but the tab edge can be fractional.
        return (
          Math.round(left) >= Math.round(strip.left) && Math.round(right) <= Math.round(strip.right)
        );
      }),
      "the restored tab fits inside the visible strip",
    );

    // Send the next key without refocusing the replacement tab.
    await page.keyboard.press("ArrowLeft");
    assert.equal(await hasFocus(tab("Repositories")), true);
    assert.equal(await page.getByRole("tabpanel", { name: "Repositories" }).isVisible(), true);
    // Channels lives outside the form and hides the form card.
    await page.keyboard.press("ArrowLeft");
    assert.equal(await hasFocus(tab("Channels")), true);
    assert.equal(await badge.isVisible(), true);
  });
}

// The Settings | JSON switch sits between the Configuration tab and the editor.
async function tabToConfigurationEditor(page: Page) {
  for (let stop = 0; stop < 3; stop += 1) {
    await page.keyboard.press("Tab");
  }
}

async function enterConfigurationWhileLoading(
  t: TestContext,
  fixture: ConsoleFixture,
  namespaceId: string,
  presetId: string,
) {
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespaceId}`);
  const editor = page.getByLabel("Configuration JSON", { exact: true });
  const tab = page.getByRole("tab", { name: "Configuration", exact: true });
  const origin = "From Preset · default-codex";
  const held = await holdRequests(t, page, `**/namespaces/${namespaceId}/presets/${presetId}`, {
    method: "GET",
    afterServer: true,
  });
  await page.getByRole("button", { name: "Start with default Preset" }).click();
  assert.equal((await held.requested)?.status(), 200);
  await tab.click();
  await tabToConfigurationEditor(page);
  assert.equal(await hasFocus(editor), true);
  const apply = async () => {
    held.release();
    const badge = page.getByText(origin, { exact: true });
    await badge.waitFor({ state: "attached" });
    assert.equal(await tab.getAttribute("aria-selected"), "true");
    assert.equal(await badge.isVisible(), true);
  };
  return { page, editor, tab, origin, apply };
}

test("Configuration JSON keeps the selection and first edit when the default Preset leaves the text unchanged", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Pending editor");
  const starter = await defaultPresetSummary(fixture, namespace.id);
  const { page, editor, origin, apply } = await enterConfigurationWhileLoading(
    t,
    fixture,
    namespace.id,
    starter.id,
  );
  const original = await editor.inputValue();
  const hint = await accessibleDescription(editor);
  assert.match(hint, /Provider and model selections/);
  // Select the newline before the final brace backwards, well below the first screen.
  await page.keyboard.press("Control+End");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Shift+ArrowLeft");
  const selection = () =>
    editor.evaluate((field: HTMLTextAreaElement) => ({
      start: field.selectionStart,
      end: field.selectionEnd,
      direction: field.selectionDirection,
      scroll: field.scrollTop,
      top: Math.round(field.getBoundingClientRect().top),
    }));
  const before = await selection();
  assert.equal(original.slice(before.start, before.end), "\n");
  assert.equal(before.direction, "backward");
  assert.ok(before.scroll > 0);
  await apply();
  assert.equal(await hasFocus(editor), true);
  assert.deepEqual(await selection(), before);
  const description = await accessibleDescription(editor);
  assert.ok(description.includes(hint) && description.includes(origin));

  // Targeting a locator here would hide a lost first key.
  await page.keyboard.press("Space");
  assert.equal(
    await editor.inputValue(),
    original.slice(0, before.start) + " " + original.slice(before.end),
  );
  await page.keyboard.press("Control+z");
  assert.equal(await editor.inputValue(), original);
});

test("Configuration JSON waits for Tab before editing different default Preset text of the same length", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Changed editor");
  const starter = await defaultPresetSummary(fixture, namespace.id);
  const template = await presetTemplate(fixture, namespace.id, starter.id);
  const values = template.configuration?.values;
  assert.ok(isRecord(values) && isRecord(values.gateway) && isRecord(values.gateway.controlUi));
  // Change just one port. A caret offset can still fit in a different document.
  values.gateway.controlUi.allowedOrigins = ["http://127.0.0.1:18789", "http://localhost:18790"];
  const updated = await fixture.request(
    "PATCH",
    `/namespaces/${namespace.id}/presets/${starter.id}`,
    {
      body: { template },
    },
  );
  assert.equal(updated.status, 200);

  const { page, editor, tab, origin, apply } = await enterConfigurationWhileLoading(
    t,
    fixture,
    namespace.id,
    starter.id,
  );
  const original = await editor.inputValue();
  const changed = original.replace("localhost:18789", "localhost:18790");
  assert.notEqual(changed, original);
  await apply();
  assert.equal(await hasFocus(tab), true);
  assert.equal(await accessibleDescription(tab), origin);
  await page.keyboard.press("x");
  assert.equal(await editor.inputValue(), changed);
  await tabToConfigurationEditor(page);
  assert.equal(await hasFocus(editor), true);
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Space");
  assert.equal(await editor.inputValue(), " " + changed);
});

test("Agent name keeps the first keystroke when the default Preset finishes loading", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Pending name");
  const starter = await defaultPresetSummary(fixture, namespace.id);
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  const held = await holdRequests(t, page, `**/namespaces/${namespace.id}/presets/${starter.id}`, {
    method: "GET",
    afterServer: true,
  });
  await page.getByRole("button", { name: "Start with default Preset" }).click();
  assert.equal((await held.requested)?.status(), 200);
  const name = page.getByLabel("Agent name", { exact: true });
  await name.click();
  assert.equal(await hasFocus(name), true);
  held.release();

  // Type into whatever has focus after the form changes. Targeting the field would refocus it.
  await page.getByText("From Preset · default-codex", { exact: true }).waitFor();
  await page.keyboard.type("Reports");
  assert.equal(await name.inputValue(), "Reports");
  assert.equal(await hasFocus(name), true);
  assert.equal(await inViewport(name), true);
});

test("a default Preset choice restored after a pending Preset read keeps its form", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Pending starter");
  const starter = await defaultPresetSummary(fixture, namespace.id);
  const { page } = await newPage(t, fixture);
  const presetPath = `**/namespaces/${namespace.id}/presets/${starter.id}`;
  const held = await holdPresetRead(t, page, presetPath);
  const chooser = page.getByLabel("Preset", { exact: true });
  try {
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await chooser.selectOption(starter.id);
    await held.requested();
    await page.getByRole("link", { name: "← Agents" }).click();
  } finally {
    held.release();
    await page.unroute(presetPath);
  }
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  // The kept choice is read again, and fills the form once used.
  await page.getByRole("button", { name: "Use Preset", exact: true }).click();
  assert.equal(await chooser.inputValue(), starter.id);
  await page.getByText("From Preset · default-codex", { exact: true }).waitFor();
  await page.getByLabel("Agent name", { exact: true }).fill("Pending read draft");
  await reopenCreateAgent(page);
  assert.equal(
    await page.getByLabel("Agent name", { exact: true }).inputValue(),
    "Pending read draft",
  );
});

test("invalid Preset application retains chooser edits and the applied form", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Invalid starter");
  const starterId = await customizeStarter(fixture, namespace.id, {
    variables: { mode: { type: "string" } },
    agent: { name: "Preset draft", executionMode: "{{ vars.mode }}" },
  });

  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.getByLabel("Preset", { exact: true }).selectOption(starterId);
  const mode = page.getByLabel("Mode", { exact: true });
  await mode.fill("invalid");
  await page.getByRole("button", { name: "Use Preset", exact: true }).click();
  await page
    .getByText(
      'Rendered Preset contains invalid Agent fields or credential bindings: agent.executionMode must be "embedded" or "dedicated". Check the variables you entered, or ask a Preset editor to fix the template.',
    )
    .waitFor();
  await reopenCreateAgent(page);
  await mode.waitFor();
  assert.equal(await mode.inputValue(), "invalid");

  await mode.fill("dedicated");
  await page.getByRole("button", { name: "Use Preset", exact: true }).click();
  await page.getByLabel("Agent name", { exact: true }).waitFor();
  await reopenCreateAgent(page);
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "Preset draft");
  // The variables typed in the chooser are the form's changes: Cancel asks before discarding.
  const asked: string[] = [];
  const answer = async (dialog: Dialog) => {
    asked.push(dialog.message());
    await dialog.accept();
  };
  page.once("dialog", answer);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Create Agent", exact: true }).waitFor();
  page.off("dialog", answer);
  assert.deepEqual(asked, ["Discard this draft?"]);
});

test("a stored null Preset primary opens with model choices", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Unset primary");
  const starter = await defaultPresetSummary(fixture, namespace.id);
  const template = normalizePresetTemplate(
    await presetTemplate(fixture, namespace.id, starter.id),
    namespace.id,
  );
  // Exercise an older stored value through real reads, without asserting current write admission.
  const stored = await fixture.controller.transact((state: PlatformUnitOfWork) =>
    state.presets.updatePreset(namespace.id, starter.id, {
      template: {
        ...template,
        configuration: {
          ...template.configuration,
          values: {
            ...template.configuration?.values,
            agents: { defaults: { model: { primary: null } } },
          },
        },
      },
    }),
  );
  assert.ok(stored);
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  const model = page.getByLabel("Model", { exact: true });
  await model.waitFor();
  assert.equal(await model.inputValue(), "");
  assert.equal(await model.isEnabled(), true);
  await openAdvancedSettings(page);
  const before: unknown = JSON.parse(
    await page.getByLabel("Configuration JSON", { exact: true }).inputValue(),
  );
  assert.partialDeepStrictEqual(before, { agents: { defaults: { model: { primary: null } } } });
  await openCreateTab(page, "basics");
  await model.selectOption("gpt-6-sol");
  const after: unknown = JSON.parse(
    await page.getByLabel("Configuration JSON", { exact: true }).inputValue(),
  );
  assert.partialDeepStrictEqual(after, {
    agents: { defaults: { model: { primary: "codex/gpt-6-sol" } } },
  });
});

test("a non-text Preset primary refuses application and retains chooser edits", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture);
  await login(page, fixture, "/console/agents");

  const namespace = await fixture.createNamespace("Invalid model", { ready: true });
  const starter = await defaultPresetSummary(fixture, namespace.id);
  const validTemplate = normalizePresetTemplate(
    await presetTemplate(fixture, namespace.id, starter.id),
    namespace.id,
  );
  const fallback = await createPreset(fixture, namespace.id, {
    name: "Usable fallback",
    template: {
      ...validTemplate,
      agent: { ...validTemplate.agent, name: "Fallback Agent" },
    },
  });

  const configuration = validTemplate.configuration;
  const invalidTemplate: PresetTemplate = {
    ...validTemplate,
    variables: { marker: { type: "string" } },
    configuration: {
      ...configuration,
      values: { ...configuration?.values, agents: { defaults: { model: { primary: 42 } } } },
    },
  };
  // Preset save refuses a model that is not <provider>/<model> (finding 1828), but a Preset an
  // older release stored with one still reaches the form.
  const refused = await fixture.request(
    "PATCH",
    `/namespaces/${namespace.id}/presets/${starter.id}`,
    { body: { template: invalidTemplate } },
  );
  assert.equal(refused.status, 400);
  const stored = await fixture.controller.transact((state: PlatformUnitOfWork) =>
    state.presets.updatePreset(namespace.id, starter.id, { template: invalidTemplate }),
  );
  assert.ok(stored);

  await page.goto(`${fixture.origin}/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(starter.id);
  const marker = page.getByLabel("Marker", { exact: true });
  await marker.fill("kept draft");
  await page.getByRole("button", { name: "Use Preset", exact: true }).click();
  await page
    .getByRole("alert")
    .filter({
      hasText:
        "This Preset's primary model must be text. Choose another Preset, or ask a Preset editor to fix the template.",
    })
    .waitFor();
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "");
  assert.equal(await marker.inputValue(), "kept draft");
  await reopenCreateAgent(page);
  await marker.waitFor();
  assert.equal(await marker.inputValue(), "kept draft");
  await page.getByLabel("Preset", { exact: true }).selectOption(fallback.id);
  await page.getByRole("button", { name: "Use Preset", exact: true }).click();
  const name = page.getByLabel("Agent name", { exact: true });
  await name.waitFor();
  assert.equal(await name.inputValue(), "Fallback Agent");
});

test("unsaved Preset drafts retain unfinished edits across navigation until explicit discard", async (t) => {
  const fixture = await createModelConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Draft navigation", { ready: true });
  const artifact = structuredClone(standardCodexPreset);
  const preset = await createPreset(fixture, namespace.id, artifact);

  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(preset.id);
  await page.getByLabel("Name", { exact: true }).fill("Navigation draft");
  await page.locator(".create-preset").getByLabel("Model", { exact: true }).fill("gpt-5.1");
  await page.getByRole("link", { name: "← Agents" }).click();
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "Navigation draft");
  assert.equal(
    await page.locator(".create-preset").getByLabel("Model", { exact: true }).inputValue(),
    "gpt-5.1",
  );
  assert.equal(await page.getByLabel("Model Secret", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "Use Preset" }).click();
  await page.getByLabel("Model credential", { exact: true }).selectOption("new");
  await page.locator("#credential-source-value").fill("synthetic-navigation-key");
  await page.keyboard.press("Escape");
  await openAdvancedSettings(page);
  const unfinished = '{"agents":';
  const configuration = page.getByLabel("Configuration JSON", { exact: true });
  await configuration.fill(unfinished);
  await openCreateTab(page, "workspace");
  await page.getByLabel("USER.md", { exact: true }).fill("");
  await reopenCreateAgent(page);
  await openCreateTab(page, "basics");
  const agentName = page.getByLabel("Agent name", { exact: true });
  await agentName.waitFor();
  assert.equal(await agentName.inputValue(), "Navigation draft");
  assert.equal(await configuration.inputValue(), unfinished);
  assert.equal(await page.getByLabel("USER.md", { exact: true }).inputValue(), "");
  // A canceled credential must not reappear when the user returns to this draft.
  const credential = page.getByLabel("Model credential", { exact: true });
  assert.equal(await credential.inputValue(), "");
  await credential.selectOption("new");
  assert.equal(await page.locator("#credential-source-value").inputValue(), "");
  await page.keyboard.press("Escape");
  assert.deepEqual(await consoleStorage(page), { local: {}, session: {} });
  assert.equal(new URL(page.url()).search, `?namespace=${namespace.id}`);
  assert.deepEqual(nonAuthWriteRequests(requests), []);

  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("button", { name: "Start over" }).click();
  assert.equal(await configuration.inputValue(), unfinished);
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Start over" }).click();
  // Start over opens a new form, with No Preset.
  await page.getByText(/^From Preset · /).waitFor({ state: "detached" });
  await waitForEnabled(page.getByLabel("Preset", { exact: true }));
  assert.equal(await page.getByLabel("Preset", { exact: true }).inputValue(), "");
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "");
  await page.getByRole("link", { name: "← Agents" }).click();
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.getByLabel("Preset", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "");

  // Reload ends the SPA session; a new form must not recover discarded or browser-stored inputs.
  // The browser asks first while the draft holds changes.
  await useDefaultPreset(page);
  await page.getByLabel("Agent name", { exact: true }).fill("Reload-only draft");
  const leaving: string[] = [];
  const answer = async (dialog: Dialog) => {
    leaving.push(dialog.type());
    await dialog.accept();
  };
  page.once("dialog", answer);
  await page.reload();
  page.off("dialog", answer);
  assert.deepEqual(leaving, ["beforeunload"]);
  await page.getByLabel("Preset", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "");

  // Signing back in without reloading must not recover the previous session's in-memory draft.
  await useDefaultPreset(page);
  await page.getByLabel("Agent name", { exact: true }).fill("Private session draft");
  await page.locator(".account-toggle").click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
  await page.getByLabel("Password").fill(fixture.credentials.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.getByLabel("Preset", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "");
});

test("a Namespace without Presets can create an Agent", async (t) => {
  const fixture = await createConsoleAppFixture(t, {
    defaultPresets: [],
    filesystemConfiguration: true,
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("No Presets", { ready: true });
  const source = await fixture.createStaticSource(
    namespace.id,
    "No-Preset key",
    "no-preset-model-key",
  );
  const { page } = await newPage(t, fixture);
  await routeInstallationWithoutProvisioning(page, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByText(/^No Presets available to you in this Namespace\./).waitFor();
  assert.deepEqual(
    await page.getByLabel("Preset", { exact: true }).locator("option").allTextContents(),
    ["No Preset"],
  );
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "");
  await page.getByLabel("Agent name", { exact: true }).fill("Kept draft");
  // A form started without a Preset is kept across navigation, as a Preset form is.
  await reopenCreateAgent(page);
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "Kept draft");
  await page.getByLabel("Agent name", { exact: true }).fill("Agent without Preset");
  await page.getByLabel("Model credential", { exact: true }).selectOption(source.id);
  await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  await page.getByLabel("Model ID", { exact: true }).fill("gpt-4.1");
  await page.getByLabel("Model ID", { exact: true }).press("Tab");
  await submitCreateAgent(page, fixture, namespace.id, { status: 201 });
  assert.equal(
    requests.filter(
      (request) =>
        request.method === "GET" && request.path.startsWith(`/namespaces/${namespace.id}/presets/`),
    ).length,
    0,
  );
});

test("a delayed Preset list on a restored form reads no Preset and keeps the form usable", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Delayed Preset list");
  const starter = await defaultPresetSummary(fixture, namespace.id);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  const listPath = `/namespaces/${namespace.id}/presets`;
  const starterPath = `${listPath}/${starter.id}`;
  const selectedPresetResponse = responseTo(page, "GET", fixture.origin + starterPath);
  await useDefaultPreset(page);
  assert.equal((await selectedPresetResponse).status(), 200);
  assert.equal(await page.getByLabel("Preset", { exact: true }).inputValue(), starter.id);
  await page.getByRole("link", { name: "← Agents" }).click();

  // A real catalog change makes the admitted return construct a fresh chooser
  // with the retained selection. Do not hold its outer access revalidation.
  const added = await createPreset(fixture, namespace.id, {
    name: "Another Preset",
    template: await presetTemplate(fixture, namespace.id, starter.id),
  });

  const { resolve: releaseList, promise: heldList } = Promise.withResolvers<void>();
  const { resolve: finishList, promise: listHandled } = Promise.withResolvers<void>();
  const listUrl = fixture.origin + listPath;
  const listRoute = `**${listPath}`;
  // Count the access revalidation and the held chooser read on top of earlier lists.
  const expectedLists = (await startedFetches(page, listPath)) + 2;
  let routedLists = 0;
  let heldRequest: Request | undefined;
  await page.route(listRoute, async (route) => {
    if (route.request().method() !== "GET" || ++routedLists !== 2) {
      await route.continue();
      return;
    }
    heldRequest = route.request();
    try {
      await heldList;
      await route.continue();
    } finally {
      finishList();
    }
  });
  let requestedLists = 0;
  const listStarted = page.waitForRequest(
    (request) => request.method() === "GET" && request.url() === listUrl && ++requestedLists === 2,
    { timeout: 10_000 },
  );
  const listResponse = page.waitForResponse(
    (response) => response.request() === heldRequest && response.url() === listUrl,
    { timeout: 10_000 },
  );
  // Observe timeout rejections while an earlier UI action is still pending.
  void listStarted.catch(() => {});
  void listResponse.catch(() => {});
  const agentName = page.getByLabel("Agent name", { exact: true });
  let exactReadsBeforeRelease;
  let exactStartsBeforeRelease;
  let pendingList;
  try {
    await page.getByRole("button", { name: "Create Agent", exact: true }).click();
    pendingList = await listStarted;
    // The form is usable while the list is pending; Preset waits for it, naming the applied one.
    const chooser = page.getByLabel("Preset", { exact: true });
    assert.equal(await chooser.isDisabled(), true);
    assert.equal(await chooser.locator("option:checked").textContent(), "default-codex");
    await page.getByLabel("Agent name", { exact: true }).fill("Independent Agent");
    assert.equal(heldRequest, pendingList);
    assert.equal(await startedFetches(page, listPath), expectedLists);
    exactReadsBeforeRelease = pathRequests(requests, "GET", starterPath).length;
    exactStartsBeforeRelease = await startedFetches(page, starterPath);
  } finally {
    releaseList();
    if (heldRequest) {
      await within(listHandled, "held Preset route did not finish", 10_000);
    }
    await page.unroute(listRoute);
  }
  const response = await listResponse;
  assert.equal(response.request(), pendingList);
  assert.equal(response.request().method(), "GET");
  const releasedPresets = fixture.fixtureResponse(
    { status: response.status(), body: await response.json() },
    200,
    PresetListResponse,
    "released Preset list",
  ).data;
  assert.ok(releasedPresets.some((preset) => preset.id === starter.id));
  assert.ok(releasedPresets.some((preset) => preset.id === added.id));
  await response.finished();
  await waitForSettledFetches(page, listPath, expectedLists);
  assert.equal(await startedFetches(page, listPath), expectedLists);
  assert.equal(await startedFetches(page, starterPath), exactStartsBeforeRelease);
  assert.equal(pathRequests(requests, "GET", starterPath).length, exactReadsBeforeRelease);
  assert.equal(await agentName.inputValue(), "Independent Agent");
  await agentName.fill("Still usable");
  assert.equal(await agentName.inputValue(), "Still usable");
  const chooser = page.getByLabel("Preset", { exact: true });
  await waitForEnabled(chooser);
  assert.equal(await chooser.inputValue(), starter.id);
  assert.deepEqual(await chooser.locator("option").allTextContents(), [
    "No Preset",
    "Another Preset",
    "default-codex",
  ]);
});

test("a denied Preset read shows its refusal and leaves the draft empty", async (t) => {
  const { fixture, namespace } = await presetNamespace(t, "Denied Preset");
  const starter = await defaultPresetSummary(fixture, namespace.id);
  const { page } = await newPage(t, fixture);
  // The list still names the default Preset; its exact read is denied, as after a changed grant.
  await page.route(`**/namespaces/${namespace.id}/presets/${starter.id}`, async (route) => {
    restrict(fixture.policy, "read", "preset", {
      namespaceId: namespace.id,
      resourceId: starter.id,
    });
    await route.continue();
  });
  const denied = page.waitForResponse((response) =>
    response.url().endsWith(`/namespaces/${namespace.id}/presets/${starter.id}`),
  );
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(starter.id);
  assert.equal((await denied).status(), 403);
  // The API's named denial (finding 2534) names the Preset the request sent.
  await page
    .getByRole("alert")
    .filter({ hasText: callerDenied("Preset read", `Preset ${starter.id}`) })
    .waitFor();
  // Nothing the reader could not read fills the form, and there is nothing to use.
  assert.equal(await page.getByRole("button", { name: "Use Preset" }).isVisible(), false);
  assert.equal(await page.getByText("From Preset · default-codex").count(), 0);
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "");
  await page.unroute(`**/namespaces/${namespace.id}/presets/${starter.id}`);
  // A later list filters the now-unreadable Preset. Cancel discards the untouched form without
  // asking.
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.getByText(/^No Presets available to you in this Namespace\./).waitFor();
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "");
});

test("Create Agent without an installed default still offers the other Presets", async (t) => {
  const fixture = await createConsoleAppFixture(t, {
    defaultPresets: [],
    filesystemConfiguration: true,
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("No installed starter", { ready: true });
  const alternative = await createPreset(fixture, namespace.id, {
    name: "Custom starter",
    template: { agent: { name: "Custom Agent" } },
  });

  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  // Without default-codex, the form opens with No Preset; another Preset fills it once used.
  await page.getByLabel("Agent name", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Preset", { exact: true }).inputValue(), "");
  await page.getByLabel("Preset", { exact: true }).selectOption(alternative.id);
  await page.getByRole("button", { name: "Use Preset" }).click();
  await page.getByText("From Preset · Custom starter", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "Custom Agent");
});

// These chooser cases share the installation, but each changes only its own Namespace's catalog.
const chooserApp = fileConsoleApp({
  defaultPresets: [defaultCodexPreset],
  dedicatedModelDelivery: () => "direct" as const,
});

async function openPresetChooser(t: TestContext, label: string) {
  const fixture = await chooserApp(t);
  const namespace = await fixture.createNamespace(label, { ready: true });
  const other = await createPreset(fixture, namespace.id, {
    name: "Team Preset",
    template: {
      variables: { agentName: { type: "string" } },
      agent: { name: "{{ vars.agentName }}", executionMode: "embedded" },
    },
  });
  const starter = await defaultPresetSummary(fixture, namespace.id);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  await routeInstallationWithoutProvisioning(page, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  return { fixture, namespace, other, starter, page, requests };
}

// A new form opens with No Preset and reads no Preset by itself; the status under Preset names
// the default one (finding 2066). A Preset fills the form through Use Preset, or default-codex
// in one action. No Preset empties the form again; a failed Preset read offers no Use Preset.
test("the Preset chooser fills the form through Use Preset, and from the default Preset in one action", async (t) => {
  const { namespace, other, starter, page, requests } = await openPresetChooser(t, "Preset start");
  const use = page.getByRole("button", { name: "Use Preset" });
  const startDefault = page.getByRole("button", { name: "Start with default Preset" });
  await page
    .getByRole("status")
    .filter({ hasText: /^The default Preset is default-codex\.$/ })
    .waitFor();
  await waitForCreateFormReads(page);
  assert.equal(await page.getByLabel("Preset", { exact: true }).inputValue(), "");
  assert.equal(await use.isVisible(), false);
  // The shortcut is described by the status that names the default Preset.
  assert.equal(
    await startDefault.evaluate(
      (node) => document.getElementById(node.getAttribute("aria-describedby") ?? "")?.textContent,
    ),
    "The default Preset is default-codex.",
  );
  assert.equal(await page.getByText(/^From Preset · /).count(), 0);
  // The form read the list once and no Preset.
  const presetReads = () =>
    requests
      .filter(
        (request) =>
          request.method === "GET" &&
          request.path.startsWith(`/namespaces/${namespace.id}/presets`),
      )
      .map((request) => request.path);
  assert.deepEqual(presetReads(), [`/namespaces/${namespace.id}/presets`]);

  // Chosen from the list, default-codex waits for Use Preset like any Preset, and the shortcut
  // gives way to that choice.
  await page.getByLabel("Preset", { exact: true }).selectOption(starter.id);
  await use.waitFor();
  assert.equal(await startDefault.isVisible(), false);
  assert.equal(await page.getByText(/^From Preset · /).count(), 0);
  await use.click();
  await page.getByText("From Preset · default-codex", { exact: true }).waitFor();
  assert.equal(await use.isVisible(), false);
  assert.equal(await startDefault.isVisible(), false);

  await page.getByLabel("Preset", { exact: true }).selectOption(other.id);
  await page.getByLabel("Agent Name", { exact: true }).waitFor();
  await waitForEnabled(use);
  assert.equal(await use.isVisible(), true);

  // Selecting another Preset does not apply it. On return the origin still labels the
  // current fields below the chooser, even after visiting Channels outside the form.
  const origin = page.getByText("From Preset · default-codex", { exact: true });
  await page.getByRole("tab", { name: "Channels", exact: true }).click();
  assert.equal(await origin.isVisible(), true);
  await page.getByRole("tab", { name: "Basics", exact: true }).click();
  assert.equal(await page.getByLabel("Preset", { exact: true }).inputValue(), other.id);
  const chooserEnd = await use.boundingBox();
  const badge = await origin.boundingBox();
  const agentName = await page.getByLabel("Agent name", { exact: true }).boundingBox();
  assert.ok(chooserEnd && badge && agentName);
  assert.ok(chooserEnd.y + chooserEnd.height <= badge.y && badge.y + badge.height <= agentName.y);

  // No Preset empties the form the default Preset filled.
  await page.getByLabel("Preset", { exact: true }).selectOption("");
  await page.getByLabel("Agent Name", { exact: true }).waitFor({ state: "detached" });
  await page
    .getByText("From Preset · default-codex", { exact: true })
    .waitFor({ state: "detached" });
  assert.equal(await use.isVisible(), false);

  // A reader who keeps a changed form is back at No Preset with the shortcut, and no write.
  const name = page.getByLabel("Agent name", { exact: true });
  await startDefault.waitFor();
  await name.fill("Kept draft");
  page.once("dialog", (dialog) => void dialog.dismiss());
  await startDefault.click();
  await startDefault.waitFor();
  assert.equal(await page.getByLabel("Preset", { exact: true }).inputValue(), "");
  assert.equal(await name.inputValue(), "Kept draft");
  assert.equal(await use.isVisible(), false);

  // Confirming discard starts at the heading even if the reader returned to the name.
  const held = await holdPresetRead(t, page, `**/namespaces/${namespace.id}/presets/${starter.id}`);
  let confirmation = "";
  page.once("dialog", (dialog) => {
    confirmation = dialog.message();
    void dialog.accept();
  });
  await startDefault.click();
  await held.requested();
  await name.click();
  assert.equal(await hasFocus(name), true);
  held.release();
  await page.getByText("From Preset · default-codex", { exact: true }).waitFor();
  assert.equal(confirmation, "Discard this draft and fill the form again?");
  assert.equal(await name.inputValue(), "");
  assert.equal(await hasFocus(page.getByRole("heading", { level: 1, name: "Create Agent" })), true);
  assert.equal(await page.getByLabel("Preset", { exact: true }).inputValue(), starter.id);
  assert.equal(await startDefault.isVisible(), false);
  assert.deepEqual(nonAuthWriteRequests(requests), []);

  // A failed Preset read offers no Use Preset.
  await page.route(`**/namespaces/${namespace.id}/presets/${other.id}`, (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "DEPENDENCY_UNAVAILABLE", message: "Preset storage is unavailable." },
      }),
    }),
  );
  await page.getByLabel("Preset", { exact: true }).selectOption(other.id);
  await page.getByText(READ_UNAVAILABLE).waitFor();
  assert.equal(await use.isVisible(), false);
});

// A Preset chosen and not used is not in the draft. Create Agent asks the reader to use it or go
// back, so it never saves an Agent that silently leaves the visible selection out.
test("Create Agent asks the reader to use or leave a chosen Preset before it creates", async (t) => {
  const { other, page, requests } = await openPresetChooser(t, "Preset unused");
  await waitForCreateFormReads(page);
  const chooser = page.getByLabel("Preset", { exact: true });
  const name = page.getByLabel("Agent name", { exact: true });
  await name.fill("Draft without the Preset");
  await chooser.selectOption(other.id);
  await page.getByRole("button", { name: "Use Preset" }).waitFor();

  // From another tab, Create Agent returns to the Preset and sends nothing.
  await openCreateTab(page, "workspace");
  const create = page.getByRole("button", { name: "Create Agent", exact: true });
  await create.click();
  const refusal = page.getByText(
    "Select Use Preset to replace this draft, or choose No Preset to keep it.",
    { exact: true },
  );
  await refusal.waitFor();
  assert.equal(await page.locator("#create-tab-basics").getAttribute("aria-selected"), "true");
  assert.equal(await chooser.evaluate((node) => node === document.activeElement), true);
  assert.deepEqual(nonAuthWriteRequests(requests), []);

  // Going back to No Preset keeps the draft, and Create Agent continues to the form's own checks.
  await chooser.selectOption("");
  await refusal.waitFor({ state: "hidden" });
  assert.equal(await name.inputValue(), "Draft without the Preset");
  await create.click();
  await page.locator("#create-agent-form .field-error:visible").first().waitFor();
  assert.equal(await refusal.isVisible(), false);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

async function pendingTeamPreset(t: TestContext, label: string) {
  const setup = await openPresetChooser(t, label);
  const { page, other, namespace, requests } = setup;
  const chooser = page.getByLabel("Preset", { exact: true });
  const name = page.getByLabel("Agent name", { exact: true });
  const variable = page.getByLabel("Agent Name", { exact: true });
  const use = page.getByRole("button", { name: "Use Preset", exact: true });
  const create = page.getByRole("button", { name: "Create Agent", exact: true });
  const reminder = page.getByText(
    "Select Use Preset to replace this draft, or choose default-codex to keep it.",
    { exact: true },
  );
  const list = `/namespaces/${namespace.id}/presets`;
  const detail = `${list}/${other.id}`;

  await useDefaultPreset(page);
  await waitForCreateFormReads(page);
  await name.fill("Edited draft");
  await chooser.selectOption(other.id);
  await variable.fill("Next team");
  await waitForIdleFetches(page);

  async function chooseNone(answer: "accept" | "dismiss") {
    let question = "";
    page.once("dialog", (dialog) => {
      question = dialog.message();
      return dialog[answer]();
    });
    await chooser.selectOption("");
    assert.equal(question, "Discard this draft and fill the form again?");
  }

  async function checkPendingChoice() {
    await waitForCreateFormReads(page);
    assert.equal(await chooser.inputValue(), other.id);
    await use.waitFor();
    assert.equal(await variable.inputValue(), "Next team");
    assert.equal(await name.inputValue(), "Edited draft");
    assert.ok(await page.getByText("From Preset · default-codex", { exact: true }).isVisible());
    await create.click();
    await reminder.waitFor();
    assert.ok(await hasFocus(chooser));
    await settlePageRequests(page);
    assert.deepEqual(nonAuthWriteRequests(requests), []);
  }

  return {
    ...setup,
    chooser,
    name,
    variable,
    use,
    create,
    reminder,
    list,
    detail,
    chooseNone,
    checkPendingChoice,
  };
}

test("declining No Preset keeps the pending Preset and its variables across navigation", async (t) => {
  const draft = await pendingTeamPreset(t, "Keep both Presets");
  const { page, chooser, name, variable, use, requests } = draft;
  const reads = () => requests.filter((request) => request.path.startsWith(draft.list)).length;
  const before = reads();
  await draft.chooseNone("dismiss");
  await draft.checkPendingChoice();
  assert.equal(reads(), before);
  await reopenCreateAgent(page);
  await draft.checkPendingChoice();

  // Accepting the same prompt replaces both the edited form and the pending choice.
  await draft.chooseNone("accept");
  await waitForEnabled(chooser);
  assert.equal(await chooser.inputValue(), "");
  assert.equal(await name.inputValue(), "");
  assert.equal(await variable.count(), 0);
  assert.equal(await use.isVisible(), false);
  assert.equal(await page.getByText(/^From Preset · /).count(), 0);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

async function checkRestoredChoice(
  t: TestContext,
  slow: "list" | "detail",
  action: "decline" | "reselect",
) {
  const draft = await pendingTeamPreset(t, `Preset ${action} during ${slow}`);
  const { page, fixture, namespace, other, starter, chooser, name, create, list, detail } = draft;
  await page.getByRole("link", { name: "← Agents" }).click();
  // Change the catalog so the return rebuilds the chooser. Let access revalidation through;
  // only the new chooser's own GET should wait.
  await createPreset(fixture, namespace.id, { name: "Added while away", template: other.template });
  const path = slow === "list" ? list : detail;
  const lists = (await startedFetches(page, list)) + 2;
  // Leaving the placeholder before the list arrives prevents the chooser's detail read.
  const skipDetail = slow === "list" && action === "reselect";
  const details = (await startedFetches(page, detail)) + (skipDetail ? 1 : 2);
  const held = await holdPresetRead(t, page, fixture.origin + path);
  await page.route(fixture.origin + path, (route) => route.continue(), { times: 1 });
  let request: Request;
  try {
    await create.click();
    request = await held.requested();
    await waitForCreateFormReads(page);
    if (action === "decline") {
      await draft.chooseNone("dismiss");
    }
    assert.equal(await chooser.inputValue(), other.id);
    assert.equal(
      await chooser.locator("option:checked").textContent(),
      slow === "list" ? "Previously selected Preset" : "Team Preset",
    );
    await create.click();
    await page
      .getByText("This Preset is not applied. Choose default-codex to keep this draft.")
      .waitFor();
    if (action === "reselect") {
      await chooser.selectOption(starter.id);
    }
    await name.focus();
  } finally {
    held.release();
  }
  const response = await within(request.response(), "the released Preset response");
  assert.equal(response?.status(), 200);
  await waitForSettledFetches(page, path, slow === "list" ? lists : details);
  if (action === "decline") {
    await draft.reminder.waitFor();
    assert.ok(await hasFocus(name));
    await draft.checkPendingChoice();
  } else {
    // An explicit return to the applied Preset must win over the late response.
    assert.equal(await chooser.inputValue(), starter.id);
    assert.equal(await name.inputValue(), "Edited draft");
    assert.equal(await draft.variable.count(), 0);
    assert.equal(await draft.use.isVisible(), false);
    assert.equal(await page.locator("#agent-preset-error").isVisible(), false);
    assert.deepEqual(nonAuthWriteRequests(draft.requests), []);
  }
  assert.equal(await startedFetches(page, list), lists);
  assert.equal(await startedFetches(page, detail), details);
}

test("declining No Preset keeps the restored choice while the Preset list loads", async (t) => {
  await checkRestoredChoice(t, "list", "decline");
});

test("declining No Preset keeps the restored choice while its Preset details load", async (t) => {
  await checkRestoredChoice(t, "detail", "decline");
});

test("reselecting the applied Preset dismisses the pending choice before the list arrives", async (t) => {
  await checkRestoredChoice(t, "list", "reselect");
});

test("reselecting the applied Preset ignores late details for the pending choice", async (t) => {
  await checkRestoredChoice(t, "detail", "reselect");
});

test("Saving a service account token waits for an unused Preset choice", async (t) => {
  const fixture = await createTokenServiceConsoleFixture(t);
  const namespace = await fixture.createNamespace("Preset before enrollment", { ready: true });
  const starter = await defaultPresetSummary(fixture, namespace.id);
  const { page } = await newPage(t, fixture);
  const root = `/namespaces/${namespace.id}`;
  // Saving can start plugin discovery. Keep the synthetic credential in the local fixture.
  await page.route(fixture.origin + root + "/agents/plugins", (route) => route.abort());
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await waitForCreateFormReads(page);
  const requests = apiRequests(page, fixture.origin);
  const chooser = page.getByLabel("Preset", { exact: true });
  const name = page.getByLabel("Agent name", { exact: true });
  const picker = page.getByLabel("Model credential", { exact: true });
  const refusal = page.locator("#agent-preset-error");
  const expectRefusedSave = async () => {
    await picker.selectOption("new");
    await settlePageRequests(page);
    assert.equal(nonAuthWriteRequests(requests).length, 0);
    assert.ok(await hasFocus(chooser));
    assert.equal(await chooser.inputValue(), starter.id);
    assert.equal(await name.inputValue(), "Keep this draft");
    assert.equal(await page.locator("#credential-source-form").count(), 0);
    assert.equal(await picker.inputValue(), "");
  };
  await name.fill("Keep this draft");
  await page.getByLabel("Authentication method", { exact: true }).selectOption("codex_pat");
  // As soon as Use Preset appears, the same refusal should offer it without another save.
  const held = await holdPresetRead(t, page, `**${root}/presets/${starter.id}`);
  try {
    await chooser.selectOption(starter.id);
    await held.requested();
    await expectRefusedSave();
    assert.equal(
      await refusal.innerText(),
      "This Preset is not applied. Choose No Preset to keep this draft.",
    );
  } finally {
    held.release();
  }
  await page.getByRole("button", { name: "Use Preset", exact: true }).waitFor();
  assert.equal(
    await refusal.innerText(),
    "Select Use Preset to replace this draft, or choose No Preset to keep it.",
  );
  assert.equal(
    await page.locator("#agent-preset-status").innerText(),
    "You can edit the settings after applying this Preset.",
  );
  await expectRefusedSave();

  // A catalog change rebuilds the saved draft. Let access revalidation finish, then
  // hold the new chooser's list. Saving a token still needs a Preset decision.
  await page.getByRole("link", { name: "← Agents" }).click();
  await createPreset(fixture, namespace.id, {
    name: "Another Preset",
    template: await presetTemplate(fixture, namespace.id, starter.id),
  });
  const listPath = `**${root}/presets`;
  const list = await holdPresetRead(t, page, listPath);
  await page.route(listPath, (route) => route.continue(), { times: 1 });
  try {
    await page.getByRole("button", { name: "Create Agent", exact: true }).click();
    await list.requested();
    await waitForCreateFormReads(page);
    assert.equal(await picker.inputValue(), "");
    await expectRefusedSave();
    assert.equal(
      await chooser.locator("option:checked").textContent(),
      "Previously selected Preset",
    );
    assert.match(await accessibleDescription(chooser), /Choose No Preset/);
    // Leave the choice by keyboard. Focus stays visible even while the list is pending.
    await page.keyboard.press("n");
    await refusal.waitFor({ state: "hidden" });
    assert.equal(await chooser.inputValue(), "");
    assert.ok(await chooser.evaluate((node) => node.matches(":focus-visible")));
    assert.doesNotMatch(await accessibleDescription(chooser), /keep this draft/);
    await page.keyboard.press("Tab");
    assert.ok(await hasFocus(name));
    const sourceId = await enterModelCredential(page, `at-${randomUUID()}`);
    assert.equal(await picker.inputValue(), sourceId);
  } finally {
    list.release();
  }
  // The late list must not bring the discarded choice back into the draft.
  await chooser.getByText("default-codex", { exact: true }).waitFor({ state: "attached" });
  assert.equal(await chooser.inputValue(), "");
  assert.ok(await chooser.isEnabled());
  assert.equal(pathRequests(requests, "POST", `${root}/credential-sources`).length, 1);
});
