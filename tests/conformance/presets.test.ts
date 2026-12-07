import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, readdir, readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  type PresetDraftTemplate,
  normalizePresetTemplate,
  presetTemplateDefaults,
  presetTemplateDefaultsWithPlaceholders,
  PresetValidationError,
  renderPresetTemplate,
  validatePresetTemplate,
} from "../../packages/contracts/src/index.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { registerTopologyLaunchCases } from "./topology-launch-cases.ts";

const namespaceId = "ns_00000000-0000-4000-8000-000000000001";
const otherNamespaceId = "ns_00000000-0000-4000-8000-000000000002";
const sourceId = "cs_00000000-0000-4000-8000-000000000001";
const secretId = "sec_00000000-0000-4000-8000-000000000001";

function record(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

test("preset admission reports repositoryAccess paths and rejects duplicate refs", () => {
  assert.throws(
    () =>
      validatePresetTemplate({
        agent: {
          repositoryAccess: {
            defaultProfile: "git-write",
            repositories: Array.from({ length: 17 }, (_, i) => ({ repositoryRef: `r${i}` })),
          },
        },
      }),
    (error) =>
      error instanceof PresetValidationError &&
      error.message.startsWith("Preset agent.repositoryAccess:"),
  );
  assert.throws(
    () =>
      validatePresetTemplate({
        agent: {
          repositoryAccess: {
            defaultProfile: "git-write",
            repositories: [{ repositoryRef: "app" }, { repositoryRef: "app" }],
          },
        },
      }),
    (error) =>
      error instanceof PresetValidationError &&
      /repository references must be unique/.test(error.message),
  );
});

test("preset variables produce typed launch values and native model keys without interpreting inserted data", () => {
  const template = {
    variables: {
      model: { type: "string", default: "openai/example" },
      name: { type: "string" },
      limit: { type: "number", default: 4 },
      enabled: { type: "boolean", default: true },
      suffix: { type: "string", default: "default" },
    },
    agent: { name: "agent-{{ vars.name }}" },
    configuration: {
      values: {
        agents: { defaults: { model: "{{ vars.model }}", models: { "{{ vars.model }}": {} } } },
        settings: {
          limit: "{{ vars.limit }}",
          enabled: "{{ vars.enabled }}",
          suffix: "{{ vars.suffix }}",
        },
      },
    },
  } satisfies PresetDraftTemplate;
  const rendered = renderPresetTemplate(template, {
    name: 'quoted"{{ vars.model }}',
    limit: 0,
    enabled: false,
    suffix: "",
  });
  assert.equal(rendered.agent?.name, 'agent-quoted"{{ vars.model }}');
  assert.deepEqual(record(rendered.configuration?.values?.agents).defaults, {
    model: "openai/example",
    models: { "openai/example": {} },
  });
  assert.deepEqual(rendered.configuration?.values?.settings, {
    limit: 0,
    enabled: false,
    suffix: "",
  });
  assert.equal(template.agent.name, "agent-{{ vars.name }}");
});

test("preset agent plugin approvers preserve inheritance, denial, and rendered identities", () => {
  assert.equal(
    Object.hasOwn(
      record(renderPresetTemplate({ agent: { name: "omitted" } }).agent),
      "pluginApprovers",
    ),
    false,
  );
  assert.deepEqual(renderPresetTemplate({ agent: { pluginApprovers: [] } }).agent, {
    pluginApprovers: [],
  });

  const template = {
    variables: {
      team: { type: "string", default: "T123" },
      user: { type: "string" },
    },
    agent: {
      pluginApprovers: [{ channel: "slack", id: "team:{{ vars.team }}:user:{{ vars.user }}" }],
    },
  } satisfies PresetDraftTemplate;
  assert.deepEqual(renderPresetTemplate(template, { user: "U456" }).agent?.pluginApprovers, [
    { channel: "slack", id: "team:T123:user:U456" },
  ]);
  assert.deepEqual(normalizePresetTemplate(template, namespaceId), template);
});

test("preset workspace files render editable seed text and enforce create-time limits", () => {
  const template = {
    variables: {
      name: { type: "string" },
      tone: { type: "string", default: "" },
      required: { type: "string" },
    },
    agent: {
      initialWorkspaceFiles: {
        "AGENTS.md": "# {{ vars.name }}\n",
        "SOUL.md": "Tone: {{ vars.tone }}",
        "IDENTITY.md": "",
        "USER.md": "{{ vars.required }}",
      },
    },
  } satisfies PresetDraftTemplate;
  assert.deepEqual(presetTemplateDefaults(template).agent?.initialWorkspaceFiles, {
    "AGENTS.md": "# {{ vars.name }}\n",
    "SOUL.md": "Tone: ",
    "IDENTITY.md": "",
    "USER.md": "{{ vars.required }}",
  });
  assert.deepEqual(
    renderPresetTemplate(template, { name: "Workspace Agent", required: "Remember me" }).agent
      ?.initialWorkspaceFiles,
    {
      "AGENTS.md": "# Workspace Agent\n",
      "SOUL.md": "Tone: ",
      "IDENTITY.md": "",
      "USER.md": "Remember me",
    },
  );

  for (const [invalid, inputs, message] of [
    [{ agent: { initialWorkspaceFiles: { "README.md": "nope" } } }, {}, /unsupported filename/],
    [{ agent: { initialWorkspaceFiles: { "AGENTS.md": "bad\0" } } }, {}, /without NUL/],
    [
      {
        variables: { content: { type: "string" } },
        agent: { initialWorkspaceFiles: { "AGENTS.md": "{{ vars.content }}" } },
      },
      { content: "x".repeat(16 * 1024 + 1) },
      /16 KiB/,
    ],
    [
      {
        variables: { secret: { type: "password" } },
        agent: { initialWorkspaceFiles: { "AGENTS.md": "{{ vars.secret }}" } },
      },
      { secret: "raw" },
      /password variables/,
    ],
  ] satisfies Array<
    [PresetDraftTemplate, NonNullable<Parameters<typeof renderPresetTemplate>[1]>, RegExp]
  >) {
    assert.throws(
      () => renderPresetTemplate(invalid, inputs),
      (error) => error instanceof PresetValidationError && message.test(error.message),
    );
  }
});

test("runtime placeholders, SecretRefs, escaped tokens, and unrelated template syntax remain literal", () => {
  const template = {
    variables: {
      id: { type: "string", default: sourceId },
      text: { type: "string", default: "{{ vars.missing }}" },
    },
    configuration: {
      values: {
        env: "${APP_SERVER_TOKEN}",
        prompt: "{{ user.name }} {% if ready %}",
        escaped: "\\{{ vars.undeclared }}",
        defaultText: "{{ vars.text }}",
        secret: { source: "env", provider: "default", id: "TOKEN" },
      },
      secretBindings: {
        BOT_TOKEN: { source: { kind: "credential_source", namespaceId, id: "{{ vars.id }}" } },
      },
    },
  } satisfies PresetDraftTemplate;
  assert.deepEqual(renderPresetTemplate(template).configuration, {
    values: {
      env: "${APP_SERVER_TOKEN}",
      prompt: "{{ user.name }} {% if ready %}",
      escaped: "{{ vars.undeclared }}",
      defaultText: "{{ vars.missing }}",
      secret: { source: "env", provider: "default", id: "TOKEN" },
    },
    secretBindings: {
      BOT_TOKEN: { source: { kind: "credential_source", namespaceId, id: sourceId } },
    },
  });
});

test("Preset defaults locate only the text a placeholder was inserted into", () => {
  // Finding 1214: an escaped token, or a default that reads like one, renders to the same text
  // as a placeholder but stays literal once filled, so admission must check it as written.
  // Finding 1220: text is located by its path, so the same text elsewhere is not a placeholder.
  const template = {
    variables: {
      h: { type: "string" },
      url: { type: "string" },
      literal: { type: "string", default: "{{ vars.h }}" },
    },
    // Agent text is not configuration: its placeholder names nothing admission checks.
    agent: { name: "{{ vars.url }}" },
    configuration: {
      values: {
        headers: {
          "{{ vars.h }}": "variable",
          "Authorization-{{ vars.h }}": "variable around text",
          "\\{{ vars.url }}": "escaped",
          "Authorization\\{{ vars.h }}": "escaped around text",
          "\\{{ vars.undeclared }}": "escaped undeclared",
          "\\{{ vars.url }}-{{ vars.h }}": "escaped beside a variable",
          "{{ vars.literal }}-x": "default that reads like a token",
        },
        baseUrl: "https://{{ vars.url }}/v1",
        url: "{{ vars.url }}",
        escapedUrl: "\\{{ vars.url }}",
        api: "{{ vars.literal }}",
        models: [{ baseUrl: "{{ vars.url }}:{{ vars.h }}" }],
      },
    },
  } satisfies PresetDraftTemplate;
  const { settings, unresolved } = presetTemplateDefaultsWithPlaceholders(template);
  assert.deepEqual(settings, presetTemplateDefaults(template));
  const values = record(settings.configuration?.values);
  const headers = record(values.headers);
  assert.deepEqual(Object.keys(headers), [
    "{{ vars.h }}",
    "Authorization-{{ vars.h }}",
    "{{ vars.url }}",
    "Authorization{{ vars.h }}",
    "{{ vars.undeclared }}",
    "{{ vars.url }}-{{ vars.h }}",
    "{{ vars.h }}-x",
  ]);
  // The literal text around each placeholder; an escaped token beside one is part of it.
  const located: Record<string, readonly string[]> = {
    "{{ vars.h }}": ["", ""],
    "Authorization-{{ vars.h }}": ["Authorization-", ""],
    "{{ vars.url }}-{{ vars.h }}": ["{{ vars.url }}-", ""],
  };
  for (const name of Object.keys(headers)) {
    assert.deepEqual(unresolved(["headers", name], true), located[name], name);
    // A header value at the same path is not its key.
    assert.equal(unresolved(["headers", name]), undefined, name);
  }
  assert.deepEqual(unresolved(["baseUrl"]), ["https://", "/v1"]);
  assert.deepEqual(unresolved(["url"]), ["", ""]);
  assert.deepEqual(unresolved(["models", 0, "baseUrl"]), ["", ":", ""]);
  // The same text as a located placeholder, elsewhere, is literal.
  assert.equal(values.escapedUrl, values.url);
  assert.equal(unresolved(["escapedUrl"]), undefined);
  assert.equal(values.api, "{{ vars.h }}");
  assert.equal(unresolved(["api"]), undefined);
  assert.equal(unresolved(["models", "0", "baseUrl"]), undefined);
  // Filled, only the located text changes; the rest renders exactly as admission saw it.
  const filled = renderPresetTemplate(template, { h: "X-Real", url: "models.example.test" });
  assert.deepEqual(Object.keys(record(filled.configuration?.values?.headers)), [
    "X-Real",
    "Authorization-X-Real",
    "{{ vars.url }}",
    "Authorization{{ vars.h }}",
    "{{ vars.undeclared }}",
    "{{ vars.url }}-X-Real",
    "{{ vars.h }}-x",
  ]);
  assert.equal(filled.configuration?.values?.escapedUrl, "{{ vars.url }}");
  assert.equal(filled.configuration?.values?.api, "{{ vars.h }}");
});

test("invalid variable programs and inputs fail before producing launch settings", () => {
  const base = {
    variables: { value: { type: "string" } },
    agent: { name: "{{ vars.value }}" },
  } satisfies PresetDraftTemplate;
  for (const [template, inputs, message] of [
    [base, {}, /requires a value/],
    [base, { other: "x" }, /undeclared/],
    [base, { value: 3 }, /declared type/],
    [{ agent: { name: "{{ vars.missing }}" } }, {}, /undeclared/],
    [
      { ...base, agent: { name: "{{ vars.value | upper }}" } },
      {},
      /unsupported variable expression/,
    ],
    [{ ...base, agent: { name: "{{ vars.value" } }, {}, /unclosed/],
    [
      { variables: { value: { type: "number" } }, agent: { name: "prefix-{{ vars.value }}" } },
      { value: 2 },
      /must be a string/,
    ],
    [{ variables: null }, {}, /must be an object/],
    [{ variables: { value: { type: "boolean", default: 0 } } }, {}, /default must match/],
    [{ variables: { value: { type: "number" } } }, { value: Infinity }, /only JSON/],
    [{ ...base, extra: {} }, { value: "x" }, /template: contains unsupported fields/],
    [{ variables: { "bad-name": { type: "string" } } }, {}, /invalid variable name/],
    [{ variables: { value: { type: "date" } } }, {}, /type must be string, number/],
    [
      { ...base, agent: { plugins: { "{{ vars.value }}": { enabled: true } } } },
      { value: "github" },
      /variable field names are only supported in configuration.values/,
    ],
    [
      {
        agent: {
          repositoryAccess: {
            defaultProfile: "git-write",
            repositories: Array.from({ length: 17 }, (_, i) => ({ repositoryRef: `r${i}` })),
          },
        },
      },
      {},
      /at most 16 repository selections/,
    ],
    [
      {
        agent: {
          repositoryAccess: {
            defaultProfile: "git-write",
            repositories: [{ repositoryRef: "app" }, { repositoryRef: "app" }],
          },
        },
      },
      {},
      /repository references must be unique/,
    ],
    [
      {
        ...base,
        agent: {
          repositoryAccess: {
            defaultProfile: "git-write",
            repositories: [{ repositoryRef: "{{ vars.value }}" }],
          },
        },
      },
      { value: "owner/app" },
      /requires a repository selector/,
    ],
  ] satisfies Array<[unknown, NonNullable<Parameters<typeof renderPresetTemplate>[1]>, RegExp]>) {
    assert.throws(
      // Deliberately invalid drafts must reach the runtime validator.
      () => renderPresetTemplate(template as PresetDraftTemplate, inputs),
      (error) => error instanceof PresetValidationError && message.test(error.message),
    );
  }
});

test("native key substitution rejects collisions and preserves special keys as inert JSON", () => {
  const template = {
    variables: { key: { type: "string" } },
    configuration: { values: { "{{ vars.key }}": { safe: true }, existing: {} } },
  } satisfies PresetDraftTemplate;
  assert.throws(() => renderPresetTemplate(template, { key: "existing" }), /duplicate object keys/);
  const rendered = renderPresetTemplate(template, { key: "__proto__" });
  const values = record(rendered.configuration?.values);
  assert.equal(Object.getPrototypeOf(values), Object.prototype);
  assert.equal(Object.hasOwn(values, "__proto__"), true);
  assert.deepEqual(values.__proto__, { safe: true });
  const emptyObject: Record<string, unknown> = {};
  assert.equal(emptyObject.safe, undefined);
});

test("preset admission preserves credential structure and literal and default scope", () => {
  const template = {
    variables: {
      mode: { type: "string" },
      enabled: { type: "boolean" },
      secret: { type: "string", default: sourceId },
    },
    agent: {
      executionMode: "{{ vars.mode }}",
      plugins: {
        github: { enabled: "{{ vars.enabled }}", toolDefaults: { approval: "all_actions" } },
      },
    },
    configuration: {
      secretBindings: {
        BOT_TOKEN: { source: { kind: "credential_source", namespaceId, id: "{{ vars.secret }}" } },
      },
    },
  } satisfies PresetDraftTemplate;
  const normalized = normalizePresetTemplate(template, namespaceId);
  assert.deepEqual(normalized, template);
  assert.notEqual(normalized, template);
  assert.notEqual(normalized.configuration.secretBindings, template.configuration.secretBindings);
  assert.equal(Object.isFrozen(normalized.configuration.secretBindings.BOT_TOKEN.source), true);
  assert.equal(Object.isFrozen(template.configuration.secretBindings.BOT_TOKEN.source), false);
  const scopedVariable = {
    variables: { scope: { type: "string" } },
    agent: {
      harnessAuth: {
        method: "api_key",
        source: { kind: "secret", namespaceId: "{{ vars.scope }}", id: secretId },
      },
    },
  };
  assert.deepEqual(normalizePresetTemplate(scopedVariable, namespaceId), scopedVariable);
  const patTemplate = structuredClone(scopedVariable);
  patTemplate.agent.harnessAuth.method = "codex_pat";
  assert.deepEqual(normalizePresetTemplate(patTemplate, namespaceId), patTemplate);
  patTemplate.agent.harnessAuth.source.namespaceId = otherNamespaceId;
  assert.throws(() => normalizePresetTemplate(patTemplate, namespaceId), PresetValidationError);
  assert.deepEqual(
    normalizePresetTemplate({ agent: { harnessAuth: { method: "api_key" } } }, namespaceId),
    { agent: { harnessAuth: { method: "api_key" } } },
  );
  assert.deepEqual(
    normalizePresetTemplate({ agent: { harnessAuth: { method: "codex_pat" } } }, namespaceId),
    { agent: { harnessAuth: { method: "codex_pat" } } },
  );

  // User-chosen map keys must receive the same admission as ordinary names.
  for (const key of ["__proto__", "constructor", "toString"]) {
    const valid = {
      agent: { plugins: { [key]: { enabled: true, toolDefaults: { approval: "all_actions" } } } },
      configuration: {
        secretBindings: {
          [key]: { source: { kind: "credential_source", namespaceId, id: sourceId } },
        },
      },
    };
    assert.deepEqual(normalizePresetTemplate(valid, namespaceId), valid);
    assert.throws(
      () =>
        normalizePresetTemplate(
          {
            configuration: {
              secretBindings: {
                [key]: { source: { kind: "credential_source", namespaceId, id: "junk" } },
              },
            },
          },
          namespaceId,
        ),
      PresetValidationError,
      `invalid Credential Source reference under ${key}`,
    );
  }

  const bindings = record(presetTemplateDefaults(template).configuration?.secretBindings);
  const token = record(bindings.BOT_TOKEN);
  assert.equal(record(token.source).id, sourceId);
  for (const invalid of [
    { agent: { configurationId: "forbidden" } },
    {
      configuration: {
        secretBindings: { TOKEN: { source: { kind: "secret", namespaceId, id: secretId } } },
      },
    },
    {
      agent: {
        harnessAuth: {
          method: "api_key",
          source: { kind: "secret", namespaceId: otherNamespaceId, id: secretId },
        },
      },
    },
    {
      variables: { scope: { type: "string", default: otherNamespaceId } },
      agent: {
        harnessAuth: {
          method: "api_key",
          source: { kind: "secret", namespaceId: "{{ vars.scope }}", id: secretId },
        },
      },
    },
    { agent: { harnessAuth: "unfinished" } },
    { agent: { harnessAuth: { method: "api_key", source: "raw-credential" } } },
    {
      variables: { secret: { type: "number" } },
      agent: {
        harnessAuth: {
          method: "api_key",
          source: { kind: "secret", namespaceId, id: "{{ vars.secret }}" },
        },
      },
    },
    {
      variables: { secret: { type: "string", default: "not-a-secret-id" } },
      configuration: {
        secretBindings: {
          TOKEN: { source: { kind: "credential_source", namespaceId, id: "{{ vars.secret }}" } },
        },
      },
    },
    {
      configuration: {
        secretBindings: {
          TOKEN: {
            source: { kind: "credential_source", namespaceId, id: sourceId },
            raw: "credential",
          },
        },
      },
    },
    {
      configuration: {
        secretBindings: {
          TOKEN: {
            source: { kind: "credential_source", namespaceId, id: sourceId },
            delivery: { type: "file" },
          },
        },
      },
    },
  ]) {
    assert.throws(() => normalizePresetTemplate(invalid, namespaceId), PresetValidationError);
  }
  const binding = { source: { kind: "credential_source", namespaceId, id: sourceId } };
  const managedPat = {
    method: "codex_pat",
    source: { kind: "service_account", namespaceId, id: secretId.replace("sec_", "sa_") },
  };
  const managedTemplate = { agent: { harnessAuth: managedPat } };
  assert.deepEqual(normalizePresetTemplate(managedTemplate, namespaceId), managedTemplate);
  for (const [invalid, message] of [
    [{ agent: { harnessAuth: { method: "password" } } }, /Harness authentication requires/],
    [
      {
        agent: {
          harnessAuth: {
            method: "chatgpt_service_account",
            serviceAccountId: managedPat.source.id,
          },
        },
      },
      /Harness authentication requires/,
    ],
    [
      { agent: { harnessAuth: { ...managedPat, method: "api_key" } } },
      /Harness authentication requires/,
    ],
    [
      {
        agent: {
          harnessAuth: {
            ...managedPat,
            source: { ...managedPat.source, namespaceId: otherNamespaceId },
          },
        },
      },
      /Harness authentication requires/,
    ],
    // The managed account reference is closed and exactly typed.
    ...[
      { ...managedPat.source, kind: "secret" },
      { ...managedPat.source, id: secretId },
      { ...managedPat.source, name: "extra" },
    ].map((source): [unknown, RegExp] => [
      { agent: { harnessAuth: { ...managedPat, source } } },
      /Harness authentication requires/,
    ]),
    ...["1TOKEN", "TOKEN-NAME", "T".repeat(254), "HOME", "otel_exporter"].map(
      (name): [unknown, RegExp] => [
        { configuration: { secretBindings: { [name]: binding } } },
        /reserved or invalid environment destination/,
      ],
    ),
    [
      {
        configuration: {
          secretBindings: Object.fromEntries(
            Array.from({ length: 65 }, (_, i) => [`TOKEN_${i}`, binding]),
          ),
        },
      },
      /at most 64 bindings/,
    ],
  ] satisfies Array<[unknown, RegExp]>) {
    assert.throws(() => normalizePresetTemplate(invalid, namespaceId), message);
  }
});

test("preset admission and rendering bound stored and expanded JSON", () => {
  let deep = {};
  for (let i = 0; i < 65; i += 1) {
    deep = { nested: deep };
  }
  assert.throws(
    () => normalizePresetTemplate({ configuration: { values: deep } }, namespaceId),
    /maximum depth/,
  );
  const template = {
    variables: { text: { type: "string" } },
    configuration: { values: { first: "{{ vars.text }}", second: "{{ vars.text }}" } },
  } satisfies PresetDraftTemplate;
  assert.throws(
    () => renderPresetTemplate(template, { text: "x".repeat(600_000) }),
    /maximum size/,
  );
});

// A Preset version is the SHA-256 of its canonical JSON (sorted keys, no whitespace),
// so reformatting a bundled file is not a new version.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const object = record(value);
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(",")}}`;
  }
  const serialized = JSON.stringify(value);
  assert.ok(typeof serialized === "string");
  return serialized;
}

function presetVersion(document: unknown): string {
  return createHash("sha256").update(canonicalJson(document)).digest("hex").slice(0, 16);
}

async function readJson(url: URL): Promise<unknown> {
  return JSON.parse(await readFile(url, "utf8")) as unknown;
}

async function readVersions(url: URL): Promise<Record<string, string[]>> {
  const versions = record(await readJson(url));
  for (const history of Object.values(versions)) {
    assert.ok(Array.isArray(history));
    assert.ok(history.every((version: unknown) => typeof version === "string"));
  }
  return versions as Record<string, string[]>;
}

/** Problems that would let a bundled default change without its previous version archived. */
async function bundledPresetArchiveProblems(presetDirectory: URL): Promise<string[]> {
  const archive = new URL("archive/", presetDirectory);
  const versions = await readVersions(new URL("versions.json", archive));
  const problems = [];
  for (const [file, history] of Object.entries(versions)) {
    const stem = file.replace(/\.json$/, "");
    const recorded = history.at(-1);
    const actual = presetVersion(await readJson(new URL(file, presetDirectory)));
    if (actual !== recorded) {
      problems.push(
        `deploy/presets/${file} is version ${actual}, but archive/versions.json records ${recorded} as current. ` +
          `Archive the shipped version before changing it: ` +
          `git show origin/main:deploy/presets/${file} > deploy/presets/archive/${stem}/${recorded}.json, ` +
          `then append "${actual}" to "${file}" in deploy/presets/archive/versions.json.`,
      );
    }
    const superseded = history.slice(0, -1);
    // A revert may make an earlier version current again; superseded ones are unique.
    if (new Set(superseded).size !== superseded.length) {
      problems.push(`archive/versions.json lists a superseded ${file} version twice.`);
    }
    const archived = superseded.length === 0 ? [] : await readdir(new URL(`${stem}/`, archive));
    for (const version of superseded) {
      if (!archived.includes(`${version}.json`)) {
        problems.push(`archive/${stem}/${version}.json is missing for a superseded ${file}.`);
        continue;
      }
      const document = await readJson(new URL(`${stem}/${version}.json`, archive));
      if (presetVersion(document) !== version) {
        problems.push(`archive/${stem}/${version}.json no longer matches its version.`);
      }
    }
    for (const entry of archived) {
      if (!superseded.includes(entry.replace(/\.json$/, ""))) {
        problems.push(`archive/${stem}/${entry} is not listed in archive/versions.json.`);
      }
    }
  }
  const stems = Object.entries(versions)
    .filter(([, history]) => history.length > 1)
    .map(([file]) => file.replace(/\.json$/, ""));
  for (const entry of await readdir(archive, { withFileTypes: true })) {
    if (entry.isDirectory() && !stems.includes(entry.name)) {
      problems.push(`archive/${entry.name}/ has no superseded versions in archive/versions.json.`);
    }
  }
  return problems;
}

test("every superseded bundled default Preset is archived as a valid template", async () => {
  const presetDirectory = new URL("../../deploy/presets/", import.meta.url);
  assert.deepEqual(await bundledPresetArchiveProblems(presetDirectory), []);
  const versions = await readVersions(new URL("archive/versions.json", presetDirectory));
  // Startup refreshes and deletes copies by comparing them with these templates,
  // so each must still pass the current Preset admission.
  for (const [file, history] of Object.entries(versions)) {
    for (const version of history.slice(0, -1)) {
      const document = record(
        await readJson(
          new URL(`archive/${file.replace(/\.json$/, "")}/${version}.json`, presetDirectory),
        ),
      );
      assert.deepEqual(Object.keys(document).sort(), ["name", "template"]);
      normalizePresetTemplate(document.template, namespaceId);
    }
  }
});

test("the archive guard fails when a bundled default changes without archiving its version", async (t) => {
  const copy = await temporaryDirectory(t, "occ-preset-archive-");
  await cp(new URL("../../deploy/presets/", import.meta.url), copy, { recursive: true });
  const presetDirectory = pathToFileURL(`${copy}/`);
  const codex = new URL("default-codex.json", presetDirectory);
  const versions = await readVersions(new URL("archive/versions.json", presetDirectory));
  const history = versions["default-codex.json"];
  assert.ok(history);
  const shipped = history.at(-1);
  // Reformatting is not a change.
  await writeFile(codex, JSON.stringify(await readJson(codex)));
  assert.deepEqual(await bundledPresetArchiveProblems(presetDirectory), []);

  const changed = record(await readJson(codex));
  record(record(changed.template).agent).name = "Changed default";
  await writeFile(codex, JSON.stringify(changed, null, 2));
  const [problem] = await bundledPresetArchiveProblems(presetDirectory);
  assert.ok(problem);
  assert.match(problem, new RegExp(`records ${shipped} as current`));
  assert.match(problem, new RegExp(`archive/default-codex/${shipped}\\.json`));
  // Recording the new version without the archived file still fails.
  history.push(presetVersion(changed));
  await writeFile(new URL("archive/versions.json", presetDirectory), JSON.stringify(versions));
  assert.deepEqual(await bundledPresetArchiveProblems(presetDirectory), [
    `archive/default-codex/${shipped}.json is missing for a superseded default-codex.json.`,
  ]);
});

registerTopologyLaunchCases();
