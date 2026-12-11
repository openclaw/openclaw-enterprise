import examples from "./connection-template-examples.mjs";
import type { SharedMcpDraft } from "./connection-template-draft.mjs";
import { scopeLabel, type OAuthTemplate } from "./credential-consent.mjs";
import { element, field, setFieldError } from "./dom.mjs";

export function pluginTemplateExamples(id: string, server?: string) {
  return examples
    .filter(
      ({ pluginId, draft }) =>
        pluginId === id &&
        (!server ||
          (draft.mode === "mcp_discovery" &&
            ("mcpServers" in draft
              ? draft.mcpServers.some((item) => item.serverUrl === server)
              : draft.serverUrl === server))),
    )
    .map(({ draft }) => draft);
}

export function templateServers(version: OAuthTemplate["current"]) {
  return (
    version.mcpServers ??
    (version.mcp
      ? [
          {
            ...version.mcp,
            scopes: version.scopes,
            requestedScopes: version.observed?.requestedScopes ?? [],
          },
        ]
      : [])
  );
}

type Server = { serverUrl: string; scopes: readonly string[] };
type Provider = OAuthTemplate["current"] | SharedMcpDraft;

const sharedExamples = examples.flatMap(({ draft, setupLink }) =>
  "mcpServers" in draft ? [{ ...draft, setupLink }] : [],
);

// Examples suggest other servers and scopes. Saved choices can differ from those suggestions.
export function sharedMcpExample(provider: Provider) {
  if (provider.mode !== "mcp_discovery") {
    return;
  }
  const rows = "version" in provider ? templateServers(provider) : provider.mcpServers;
  return sharedExamples.find(
    (example) =>
      example.issuer === provider.issuer &&
      rows.length > 0 &&
      rows.every(
        (row) =>
          (!("resource" in row) || row.resource === row.serverUrl) &&
          example.mcpServers.some(({ serverUrl }) => serverUrl === row.serverUrl),
      ),
  );
}

export function mcpSummary(version: OAuthTemplate["current"]) {
  return templateServers(version)
    .map(({ serverUrl }) => new URL(serverUrl).hostname)
    .join(", ");
}

function serverRow(
  serverUrl: string,
  selected: readonly string[] | undefined,
  suggestions: readonly string[],
) {
  const enabled = element("input", {
    type: "checkbox",
    checked: !!selected,
  });
  const fields = element("div", { className: "mcp-server-scopes" });
  const extra = element("input", { type: "text", autocomplete: "off", spellcheck: false });
  const additional = element(
    "details",
    {},
    element("summary", {}, "Additional scopes"),
    field({
      label: "Additional scopes",
      control: extra,
      help: "Separate scopes advertised by this server with spaces.",
    }),
  );
  fields.append(additional);
  const choices = new Map<string, HTMLInputElement>();
  function addChoice(scope: string, checked: boolean) {
    const checkbox = element("input", { type: "checkbox", value: scope, checked });
    additional.before(scopeLabel(checkbox, scope));
    choices.set(scope, checkbox);
  }
  // Scope order is part of the saved version. Append suggestions after the saved choices.
  for (const scope of selected ?? []) {
    addChoice(scope, true);
  }
  for (const scope of suggestions) {
    if (!choices.has(scope)) {
      addChoice(scope, false);
    }
  }
  // An unchecked permission must never be reintroduced by a collapsed text field.
  function addScopes() {
    const scopes = extra.value.split(/\s+/).filter(Boolean);
    const duplicate = scopes.find((scope) => choices.has(scope));
    if (duplicate) {
      additional.open = true;
      setFieldError(extra, "Use the checkbox above for " + duplicate + ".");
      extra.focus();
      return false;
    }
    for (const scope of new Set(scopes)) {
      addChoice(scope, true);
    }
    extra.value = "";
    return true;
  }
  additional.addEventListener("toggle", () => {
    if (!additional.open) {
      addScopes();
    }
  });
  extra.addEventListener("input", () => setFieldError(extra, null));
  const row = element(
    "div",
    { className: "mcp-template-server", role: "group", "aria-label": serverUrl },
    element("label", { className: "plugin-toggle" }, enabled, element("strong", {}, serverUrl)),
    fields,
  );
  fields.hidden = !enabled.checked;
  enabled.addEventListener("change", () => {
    fields.hidden = !enabled.checked;
  });
  const first = choices.values().next().value ?? extra;
  row.addEventListener("input", () => setFieldError(first, null));
  function scopes() {
    if (!addScopes()) {
      return;
    }
    return [...choices.values()].filter((choice) => choice.checked).map((choice) => choice.value);
  }
  return { row, serverUrl, enabled, scopes, first };
}

export function mcpServerFields(provider: Provider) {
  const example = sharedMcpExample(provider);
  const existing = "version" in provider ? templateServers(provider) : provider.mcpServers;
  const selected = new Map(existing.map((row) => [row.serverUrl, row.scopes]));
  const suggestions = new Map(example?.mcpServers.map((row) => [row.serverUrl, row.scopes]));
  const urls = new Set([...selected.keys(), ...suggestions.keys()]);
  const rows = [...urls].map((url) =>
    serverRow(url, selected.get(url), suggestions.get(url) ?? []),
  );
  const group = element(
    "fieldset",
    { className: "connection-template-fields stack mcp-template-servers" },
    element("legend", {}, "MCP servers and scopes"),
    element(
      "p",
      { className: "hint" },
      "Select the scopes to allow for each server. Account owners can request fewer scopes at sign-in.",
    ),
    ...rows.map(({ row }) => row),
  );
  const settings = element(
    "dl",
    { className: "settings" },
    element("dt", {}, "Issuer"),
    element("dd", {}, provider.issuer),
  );
  for (const [key, value] of Object.entries(provider.authorizationParameters ?? {})) {
    settings.append(element("dt", {}, key), element("dd", {}, value));
  }
  group.append(element("details", {}, element("summary", {}, "OAuth settings"), settings));
  const active = () => rows.filter(({ enabled }) => enabled.checked);
  const setup = example?.setupLink;
  if (setup) {
    const link = element("a", { target: "_blank", rel: "noopener noreferrer" }, setup.label);
    const section = element("div", {}, link, element("p", { className: "hint" }, setup.hint));
    group.append(section);
    const updateLink = () => {
      const values = new Set(
        active().flatMap(({ serverUrl }) => setup.valuesByServer[serverUrl] ?? []),
      );
      section.hidden = !values.size;
      const url = new URL(setup.url);
      url.searchParams.set(setup.parameter, [...values].join(","));
      link.href = url.href;
    };
    group.addEventListener("change", updateLink);
    updateLink();
  }
  function servers(): Server[] | undefined {
    const result: Server[] = [];
    for (const { serverUrl, scopes, first } of active()) {
      const allowed = scopes();
      if (!allowed) {
        return;
      }
      if (!allowed.length) {
        setFieldError(first, "Select at least one scope for this server.");
        first.focus();
        return;
      }
      result.push({ serverUrl, scopes: allowed });
    }
    return result;
  }
  return { group, servers };
}

export function confirmedMcpServers(version: OAuthTemplate["current"], requested: Server[]) {
  const saved = templateServers(version);
  return (
    saved.length === requested.length &&
    requested.every(({ serverUrl, scopes }, index) => {
      const server = saved[index]!;
      return (
        server.serverUrl === serverUrl &&
        server.resource === serverUrl &&
        scopes.length === server.scopes.length &&
        scopes.every((scope) => server.scopes.includes(scope))
      );
    })
  );
}
