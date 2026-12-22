import examples from "./connection-template-examples.mjs";
import type { SetupLink } from "./connection-template-examples.mjs";
import { isSharedMcpDraft, type SharedMcpDraft } from "./connection-template-draft.mjs";
import { scopeLabel, type OAuthTemplate } from "./credential-consent.mjs";
import { element, field, setFieldError } from "./dom.mjs";
import { copyableOAuthField } from "./oauth-client-registration.mjs";

export function pluginTemplateExamples(id: string, server?: string) {
  return examples
    .filter(
      ({ pluginId, draft }) =>
        pluginId === id &&
        (!server ||
          (draft.mode === "oauth" &&
            draft.oauthMetadata.setup === "mcp_discovery" &&
            ("mcpServers" in draft.oauthMetadata
              ? draft.oauthMetadata.mcpServers.some((item) => item.serverUrl === server)
              : draft.oauthMetadata.serverUrl === server))),
    )
    .map(({ draft }) => draft);
}

export function templateServers(version: OAuthTemplate["current"]) {
  return (
    version.oauthMetadata.mcpServers ??
    (version.oauthMetadata.mcp
      ? [
          {
            ...version.oauthMetadata.mcp,
            scopes: version.oauthMetadata.scopes,
            requestedScopes: version.oauthMetadata.observed?.requestedScopes ?? [],
          },
        ]
      : [])
  );
}

type Server = { serverUrl: string; scopes: readonly string[] };
type Provider = OAuthTemplate["current"] | SharedMcpDraft;

const sharedExamples = examples.flatMap(({ draft, setupLinks }) =>
  isSharedMcpDraft(draft) ? [{ ...draft, setupLinks }] : [],
);

// Examples suggest other servers and scopes. Saved choices can differ from those suggestions.
export function sharedMcpExample(provider: Provider) {
  if (provider.oauthMetadata.setup !== "mcp_discovery") {
    return;
  }
  const rows =
    "version" in provider ? templateServers(provider) : provider.oauthMetadata.mcpServers;
  return sharedExamples.find(
    (example) =>
      example.oauthMetadata.issuer === provider.oauthMetadata.issuer &&
      rows.length > 0 &&
      rows.every((row) =>
        example.oauthMetadata.mcpServers.some(({ serverUrl }) => serverUrl === row.serverUrl),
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
  const pending = () => extra.value.split(/\s+/).filter(Boolean);
  // An unchecked permission must never be reintroduced by a collapsed text field.
  function addScopes() {
    const scopes = pending();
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
    const checked = [...choices.values()]
      .filter((choice) => choice.checked)
      .map((choice) => choice.value);
    // Include additions before the field closes, but never override a cleared checkbox.
    return checked.concat(pending().filter((scope) => !choices.has(scope)));
  }
  return { row, serverUrl, enabled, scopes, addScopes, first };
}

function appendSetupSteps(
  group: HTMLFieldSetElement,
  links: readonly SetupLink[],
  rows: ReturnType<typeof serverRow>[],
) {
  const list = element("ol", { className: "mcp-setup-steps" });
  const steps = links.map(({ url, label, hint, serverParameter, copyScopes }) => {
    const link = element("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, label);
    const scopes = copyScopes
      ? copyableOAuthField("Selected scopes", "Copy selected scopes", "")
      : undefined;
    list.append(element("li", {}, link, element("p", { className: "hint" }, hint), scopes?.row));
    return { link, url, serverParameter, scopes };
  });
  function update() {
    const selected = rows.filter(({ enabled }) => enabled.checked);
    list.hidden = !selected.length;
    for (const { link, url, serverParameter, scopes } of steps) {
      if (serverParameter) {
        const values = new Set(
          selected.flatMap(({ serverUrl }) => serverParameter.valuesByServer[serverUrl] ?? []),
        );
        const target = new URL(url);
        target.searchParams.set(serverParameter.name, [...values].join(","));
        link.href = target.href;
      }
      if (scopes) {
        const unique = new Set(selected.flatMap((server) => server.scopes()));
        scopes.setValue([...unique].join("\n"));
      }
    }
  }
  group.append(list);
  group.addEventListener("input", update);
  update();
}

export function mcpServerFields(provider: Provider) {
  const example = sharedMcpExample(provider);
  const existing =
    "version" in provider ? templateServers(provider) : provider.oauthMetadata.mcpServers;
  const selected = new Map(existing.map((row) => [row.serverUrl, row.scopes]));
  const suggestions = new Map(
    example?.oauthMetadata.mcpServers.map((row) => [row.serverUrl, row.scopes]),
  );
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
      "Only select servers you trust. Each selected MCP server can receive the same token with all granted scopes. Account owners can request fewer scopes at sign-in.",
    ),
    ...rows.map(({ row }) => row),
  );
  const settings = element(
    "dl",
    { className: "settings" },
    element("dt", {}, "Issuer"),
    element("dd", {}, provider.oauthMetadata.issuer),
  );
  for (const [key, value] of Object.entries(provider.oauthMetadata.authorizationParameters ?? {})) {
    settings.append(element("dt", {}, key), element("dd", {}, value));
  }
  group.append(element("details", {}, element("summary", {}, "OAuth settings"), settings));
  if (example?.setupLinks) {
    appendSetupSteps(group, example.setupLinks, rows);
  }
  function servers(): Server[] | undefined {
    const result: Server[] = [];
    for (const { serverUrl, enabled, scopes, addScopes, first } of rows) {
      if (!enabled.checked) {
        continue;
      }
      if (!addScopes()) {
        return;
      }
      const allowed = scopes();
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
        scopes.length === server.scopes.length &&
        scopes.every((scope) => server.scopes.includes(scope))
      );
    })
  );
}
