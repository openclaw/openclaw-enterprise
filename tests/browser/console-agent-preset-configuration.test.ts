import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";

import type { AgentWire, ConfigurationWire } from "../../packages/contracts/src/api/resources.ts";
import { normalizeProvisioningConfiguration } from "../../packages/occ/src/agent-provisioning.ts";
import { resolveConfiguredHarnessId } from "../../packages/occ/src/index.ts";
import {
  type FixtureResponse,
  type ModelConfiguration,
  createConsoleAppFixture,
  createPreset,
  defaultCodexPreset,
  presetNamespace,
  presetTemplate,
  readPreset,
} from "./console-agent-preset-fixture.ts";
import {
  apiRequests,
  holdRequests,
  isRecord,
  login,
  nativeValues,
  newPage,
  nonAuthWriteRequests,
  pathRequests,
} from "./console-agents-browser-helpers.ts";
import { createRuntimeAuthFixture } from "./console-agents-runtime-auth-fixture.ts";
import { agentPostRequests, configurationPostRequests } from "./console-agents-test-support.ts";
import {
  createAgentThroughForm,
  openAdvancedSettings,
  openCreateTab,
  useDefaultPreset,
  waitForCreateFormReads,
} from "./console-agents-ui-test-support.ts";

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
