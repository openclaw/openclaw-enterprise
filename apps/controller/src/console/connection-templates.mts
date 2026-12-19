import type {
  ConnectionEndpoint,
  ConnectionTemplate,
  JwtBearerTemplateMetadata,
  McpAuthorizationMetadata,
  Namespace,
} from "@openclaw-enterprise/contracts";
import {
  confirmedMcpServers,
  mcpServerFields,
  sharedMcpExample,
  mcpSummary,
} from "./mcp-template-editor.mjs";
import { templateImport } from "./connection-template-import.mjs";
import {
  STANDARD_HTTP_METHODS,
  isSharedMcpDraft,
  type TemplateDraft,
} from "./connection-template-draft.mjs";
import {
  isBrowserOAuthTemplate,
  isJwtBearerTemplate,
  type OAuthTemplate,
  type JwtBearerTemplate,
} from "./credential-consent.mjs";
import { refusedAsNonAdministrator, requestFailure } from "./api-client.mjs";
import {
  openCredentialClientRegistration,
  availabilityLabel,
  availableInNamespace,
  oauthCallback,
  oauthFailure as failure,
} from "./oauth-client-registration.mjs";
import { button, element, field, validateFields } from "./dom.mjs";
import { resourceActionIcon } from "./resource-actions.mjs";
import { loadCredentialClients } from "./credential-clients.mjs";
import { oauthCatalog } from "./oauth-catalog.mjs";
import { oauthDeleteButton } from "./oauth-deletion.mjs";
import type { ConsolePageContext } from "./page-context.mjs";

type Context = Pick<ConsolePageContext, "request" | "isCurrent">;
type TemplateNamespace = Pick<Namespace, "id" | "name">;
type TemplatePrefill = { issuer?: string; tokenUrl?: string; mcpServerUrl?: string };
type TemplateMode = ConnectionTemplate["current"]["mode"];
const templateAuthentication = {
  oauth: { label: "OAuth", credential: "OAuth account" },
  static: { label: "Static Template", credential: "API key" },
  "gcp-workload-identity": {
    label: "Google workload identity",
    credential: "Google workload identity",
  },
} satisfies Record<TemplateMode, { label: string; credential: string }>;

export function templateChoiceLabel(
  template: ConnectionTemplate,
  choices: readonly ConnectionTemplate[],
  compact = false,
) {
  const { id, displayName, current } = template;
  const others = choices.filter((t) => t.id !== id && t.displayName === displayName);
  if (compact && !others.length) {
    return displayName;
  }
  const credential = isJwtBearerTemplate(template)
    ? "JWT Bearer"
    : templateAuthentication[current.mode].credential;
  const duplicate = others.some((t) => t.current.mode === current.mode);
  return `${displayName} · ${credential}` + (duplicate ? " · " + id : "");
}

const GITHUB_DESTINATION_HOSTS = new Set(["github.com", "api.github.com"]);
const GITHUB_DESTINATION_HINT =
  "For GitHub repository workflows, prefer GitHub App Repository Access for short-lived, repo-scoped tokens.";

function option(value: string, label: string) {
  return element("option", { value }, label);
}

type OAuthVersion = Extract<ConnectionTemplate["current"], { mode: "oauth" }>;

function oauthDestinationMethodsSummary({ destinations }: OAuthVersion) {
  const withMethods = destinations.filter((destination) => (destination.methods?.length ?? 0) > 0);
  if (withMethods.length === 0) {
    return "Plugin-only";
  }
  if (withMethods.length < destinations.length) {
    // Direct access needs methods on every destination; a partial list is refused on attach.
    return `Not direct (${withMethods.length}/${destinations.length} destinations have methods)`;
  }
  const present = new Set(withMethods.flatMap((destination) => destination.methods ?? []));
  const methods = STANDARD_HTTP_METHODS.filter((method) => present.has(method));
  return `Methods: ${methods.join(", ")}`;
}

export async function connectionTemplates(context: Context) {
  return (await context.request("/connection-templates", {
    installationAdministration: "required",
  })) as ConnectionTemplate[];
}

function destinationEditor(
  initial: readonly ConnectionEndpoint[],
  onEdit: () => void,
  grantType?: OAuthVersion["oauthMetadata"]["grantType"],
) {
  const requireMethods = grantType === undefined;
  const body = element("tbody");
  const panel = element("details", { className: "connection-destinations" });
  const summary = element("summary");
  const githubHint = element("p", {
    className: "hint connection-destination-github-hint",
    role: "status",
    hidden: true,
  });
  const rows = new Map<
    HTMLTableRowElement,
    ReturnType<typeof inputs> & {
      readonly methodBoxes: readonly HTMLInputElement[];
      readonly otherMethods?: HTMLInputElement;
    }
  >();
  function inputs(value?: ConnectionEndpoint) {
    return {
      host: element("input", {
        "aria-label": "Host",
        required: true,
        value: value?.host ?? "",
        spellcheck: false,
      }),
      port: element("input", {
        "aria-label": "Port",
        type: "number",
        required: true,
        min: 1,
        max: 65535,
        value: String(value?.port ?? 443),
      }),
      path: element("input", {
        "aria-label": "Path",
        required: true,
        pattern: "/.*",
        value: value?.path ?? "/**",
        spellcheck: false,
      }),
    };
  }
  function updateGitHubHint() {
    const targetsGitHub = Array.from(rows.values()).some(({ host }) =>
      GITHUB_DESTINATION_HOSTS.has(host.value.trim().toLowerCase()),
    );
    githubHint.textContent = targetsGitHub ? GITHUB_DESTINATION_HINT : "";
    githubHint.hidden = !targetsGitHub;
  }
  function updateRows() {
    summary.textContent = `API destinations (${rows.size})`;
    for (const remove of body.querySelectorAll("button")) {
      remove.disabled = rows.size === 1;
    }
    updateGitHubHint();
  }
  function append(value?: ConnectionEndpoint) {
    const controls = inputs(value);
    const selected = value?.methods ?? (requireMethods ? ["GET"] : []);
    const methodBoxes = STANDARD_HTTP_METHODS.map((method) =>
      element("input", { type: "checkbox", value: method, checked: selected.includes(method) }),
    );
    const otherMethods = requireMethods
      ? element("input", {
          "aria-label": "Other HTTP methods",
          placeholder: "Other methods",
          value: selected
            .filter((method) => !STANDARD_HTTP_METHODS.some((standard) => standard === method))
            .join(", "),
          spellcheck: false,
        })
      : undefined;
    const methodsGroup = element(
      "div",
      {
        className: "connection-destination-methods",
        role: "group",
        "aria-label": "HTTP methods",
      },
      ...methodBoxes.map((box) =>
        element("label", { className: "connection-destination-method" }, box, box.value),
      ),
      otherMethods ?? null,
    );
    controls.host.addEventListener("input", updateGitHubHint);
    controls.host.addEventListener("change", updateGitHubHint);
    const row = element("tr");
    const remove = button(
      resourceActionIcon("delete"),
      () => {
        const focusRow = row.nextElementSibling ?? row.previousElementSibling;
        rows.delete(row);
        row.remove();
        updateRows();
        focusRow?.querySelector("input")?.focus();
        onEdit();
      },
      { className: "icon-button", title: "Remove destination", "aria-label": "Remove destination" },
    );
    row.append(
      ...Object.entries(controls).map(([name, input]) =>
        element("td", { "data-label": name }, input),
      ),
      element(
        "td",
        { "data-label": "HTTP methods", className: "connection-destination-methods-cell" },
        methodsGroup,
      ),
      element("td", {}, remove),
    );
    rows.set(row, { ...controls, methodBoxes, ...(otherMethods && { otherMethods }) });
    body.append(row);
    return controls.host;
  }
  function reset(values: readonly ConnectionEndpoint[]) {
    rows.clear();
    body.replaceChildren();
    for (const value of values) {
      append(value);
    }
    if (!rows.size) {
      append();
    }
    updateRows();
  }
  panel.open = initial.length === 0;
  reset(initial);
  const add = button(
    "Add destination",
    () => {
      const host = append();
      updateRows();
      host.focus();
      onEdit();
    },
    { size: "sm" },
  );
  const table = element(
    "table",
    {
      className: "connection-destination-table",
      "aria-label": requireMethods ? "HTTP destinations" : "HTTPS destinations",
    },
    element(
      "thead",
      {},
      element(
        "tr",
        {},
        ...["Host", "Port", "Path", "HTTP methods", ""].map((label) =>
          element("th", { scope: "col" }, label),
        ),
      ),
    ),
    body,
  );
  panel.append(
    summary,
    ...(grantType
      ? [
          element(
            "p",
            { className: "hint" },
            grantType === "jwt_bearer"
              ? "For direct API access, select methods for every destination. If you leave all methods unchecked, only HTTP methods declared by a Plugin can use that path, including writes. For MCP or inference, select POST on the request path, such as /chat/completions."
              : "Select allowed methods for each destination. Leaving all unchecked allows every method the plugin declares for that path, including writes. To attach a credential without a plugin, select at least one method on every destination.",
          ),
        ]
      : []),
    element("div", { className: "connection-destination-scroll" }, table),
    githubHint,
    add,
  );
  return {
    element: panel,
    reset,
    values: () =>
      Array.from(rows.values(), ({ methodBoxes, otherMethods, host, port, path }) => {
        const methods = new Set(methodBoxes.filter((box) => box.checked).map((box) => box.value));
        for (const method of otherMethods?.value.split(/[,\s]+/g) ?? []) {
          if (method) {
            methods.add(method);
          }
        }
        return {
          host: host.value.trim(),
          port: Number(port.value),
          path: path.value.trim(),
          ...(methods.size && { methods: [...methods] }),
        };
      }),
  };
}

function destinationKeys(rows: readonly ConnectionEndpoint[]) {
  return JSON.stringify(
    [
      ...new Set(
        rows.map(({ methods, host, port, path }) =>
          JSON.stringify([host.toLowerCase(), port, path, methods && [...methods].sort()]),
        ),
      ),
    ].sort(),
  );
}

const installationWide = "installation-wide";
function availabilitySelect(
  namespaces: readonly TemplateNamespace[],
  currentNamespace: string | null,
  template?: { namespaceId?: string },
) {
  const scope = element(
    "select",
    { disabled: !!template, required: true },
    element("option", { value: "", disabled: true }, "Choose availability"),
    option(installationWide, "Installation-wide"),
    ...namespaces.map((item) => option(item.id, `Namespace · ${item.name}`)),
  );
  if (template?.namespaceId && !namespaces.some((item) => item.id === template.namespaceId)) {
    scope.append(option(template.namespaceId, template.namespaceId));
  }
  scope.value = template
    ? (template.namespaceId ?? installationWide)
    : (namespaces.find((item) => item.id === currentNamespace)?.id ?? "");
  return scope;
}
function availabilityNamespace(scope: HTMLSelectElement) {
  return scope.value === installationWide ? undefined : scope.value;
}

export function renderConnectionTemplates(
  context: Context,
  namespaces: readonly Namespace[],
  currentNamespace: string | null,
) {
  const create = button("Create connection template", () => edit(), {
    tone: "primary",
    size: "sm",
  });
  const { section, list, notice, showRows } = oauthCatalog(
    "Connection templates",
    create,
    "Template",
    ["Availability", "Authentication", "Details", "Version"],
  );
  section.classList.add("connection-template-catalog");
  let savedTemplates: ConnectionTemplate[] = [];
  async function refresh(saved?: string) {
    create.disabled = true;
    list.replaceChildren();
    notice.textContent = "Loading connection templates…";
    try {
      const templates = await connectionTemplates(context);
      if (!context.isCurrent()) {
        return;
      }
      savedTemplates = templates.filter((item) => availableInNamespace(item, currentNamespace));
      showRows(
        savedTemplates.map((template) => {
          const scope = availabilityLabel(template, namespaces);
          const oauth = isBrowserOAuthTemplate(template);
          const expand =
            oauth && !template.current.oauthMetadata.mcpServers
              ? sharedMcpExample(template.current)
              : undefined;
          return {
            name: template.displayName,
            details: [
              scope,
              templateAuthentication[template.current.mode].label,
              templateDetails(template),
              String(template.current.version),
            ],
            actions: [
              ...(oauth || isJwtBearerTemplate(template)
                ? [
                    button("Register client", () => registerClient(template), {
                      size: "sm",
                      "aria-label": `Register client using ${template.displayName}`,
                    }),
                  ]
                : []),
              ...(expand
                ? [
                    button("Add MCP servers", () => edit(template, undefined, expand), {
                      size: "sm",
                      "aria-label": `Add MCP servers to ${template.displayName}`,
                    }),
                  ]
                : []),
              button("Edit", () => edit(template), {
                size: "sm",
                "aria-label": `Edit ${template.displayName}`,
              }),
              oauthDeleteButton(context, "connection template", template, scope, refresh, create),
            ],
          };
        }),
      );
      notice.textContent =
        saved ||
        (savedTemplates.length ? "" : "No connection templates are available for this selection.");
      create.disabled = false;
      return true;
    } catch (cause) {
      if (!context.isCurrent()) {
        return;
      }
      if (refusedAsNonAdministrator(cause)) {
        section.remove();
        return;
      }
      notice.textContent = failure(cause, "the connection template list");
      list.append(button("Reload connection templates", () => void refresh(), { size: "sm" }));
    }
  }

  async function registerClient(template: OAuthTemplate | JwtBearerTemplate) {
    notice.textContent = "";
    let scopes;
    if (isJwtBearerTemplate(template)) {
      notice.textContent = "Checking signing client availability…";
      try {
        const { jwtBearerScopes } = await loadCredentialClients(context);
        if (
          !context.isCurrent() ||
          !savedTemplates.includes(template) ||
          section.querySelector("dialog[open]")
        ) {
          return;
        }
        notice.textContent = "";
        scopes = jwtBearerScopes;
      } catch (cause) {
        notice.textContent = failure(cause, "signing client availability");
        return;
      }
    }
    openCredentialClientRegistration(context, {
      parent: section,
      namespaces,
      currentNamespace,
      selected: template,
      ...(scopes && { jwtBearerScopes: scopes }),
      onRegistration(created) {
        if (created) {
          notice.textContent = `Registered ${created.displayName}. Manage it in Credential clients.`;
        }
      },
    });
  }

  function edit(template?: ConnectionTemplate, prefill?: TemplatePrefill, example?: TemplateDraft) {
    openConnectionTemplateEditor(context, {
      parent: section,
      namespaces,
      currentNamespace,
      allowJwtBearer: true,
      template,
      ...(prefill && { prefill }),
      example,
      onSaved(saved) {
        const message = `Saved ${saved.displayName}, version ${saved.current.version}.`;
        if (saved.namespaceId && saved.namespaceId !== currentNamespace) {
          const name =
            namespaces.find((item) => item.id === saved.namespaceId)?.name ?? saved.namespaceId;
          void refresh(`${message} Select ${name} in the Namespace menu to see it.`);
          return;
        }
        void refresh(message);
      },
      onUnconfirmed: () => void refresh(),
    });
  }
  void refresh().then((loaded) => {
    const url = new URL(location.href);
    const requestedEdit = url.searchParams.get("edit");
    if (
      !loaded ||
      !context.isCurrent() ||
      !section.isConnected ||
      (!requestedEdit && url.searchParams.get("create") !== "1")
    ) {
      return;
    }
    if (requestedEdit) {
      url.searchParams.delete("edit");
      history.replaceState(history.state, "", url);
      const template = savedTemplates.find((item) => item.id === requestedEdit);
      if (template) {
        edit(template);
      } else {
        notice.textContent = "This connection template is unavailable for the selected Namespace.";
      }
      return;
    }
    const prefill: TemplatePrefill = {};
    for (const key of ["issuer", "tokenUrl", "mcpServerUrl"] as const) {
      const value = url.searchParams.get(key);
      if (value && value.length <= 2048) {
        prefill[key] = value;
      }
      url.searchParams.delete(key);
    }
    url.searchParams.delete("create");
    history.replaceState(history.state, "", url);
    edit(undefined, prefill);
  });
  return section;
}

function templateDetails(template: ConnectionTemplate) {
  if (isJwtBearerTemplate(template)) {
    const { oauthMetadata } = template.current;
    return element(
      "div",
      { className: "connection-template-details" },
      element("div", {}, oauthMetadata.tokenUrl),
      element(
        "div",
        { className: "muted" },
        "JWT Bearer · " + oauthDestinationMethodsSummary(template.current),
      ),
    );
  }
  if (!isBrowserOAuthTemplate(template)) {
    const count = template.current.destinations.length;
    return `${count} ${count === 1 ? "destination" : "destinations"}`;
  }
  const version = template.current;
  const setup = element(
    "div",
    { className: "muted" },
    element("span", {}, oauthSetupLabel(version)),
  );
  if (version.oauthMetadata.setup === "manual") {
    setup.append(" · ", element("span", {}, oauthDestinationMethodsSummary(version)));
  }
  return element(
    "div",
    { className: "connection-template-details" },
    element("div", {}, version.oauthMetadata.issuer),
    version.oauthMetadata.mcp ? element("div", {}, mcpSummary(version)) : null,
    setup,
  );
}

function oauthSetupLabel(version: OAuthTemplate["current"]) {
  if (!version.oauthMetadata.configured) {
    return "Setup required";
  }
  if (!version.oauthMetadata.redirectUri) {
    return "Public origin required";
  }
  return version.oauthMetadata.setup === "manual" ? "Manual" : "MCP discovery";
}

function sharedCallbackField(checkbox: HTMLInputElement) {
  const help = element(
    "p",
    { id: "shared-callback-help", className: "hint field-help" },
    "By default, OCC creates a callback URL for these OAuth endpoints. Use ",
    element("code", {}, "/oauth/callback"),
    " only if every authorization response, including errors, contains ",
    element("code", {}, "iss"),
    " matching the Issuer URL exactly.",
  );
  checkbox.setAttribute("aria-describedby", help.id);
  return element(
    "div",
    { className: "field" },
    element("label", {}, checkbox, " Use shared callback URL"),
    help,
  );
}

function jwtBearerEditor(
  initial: JwtBearerTemplateMetadata | undefined,
  routes: readonly ConnectionEndpoint[],
  onEdit: () => void,
) {
  const token = element("input", { type: "url", required: true });
  const audience = element("input", { required: true });
  const subject = element(
    "select",
    {},
    option("client", "Use the signing Client’s subject"),
    option("omit", "Omit the subject"),
  );
  const placement = element(
    "select",
    {},
    option("form", "Token request form"),
    option("jwt", "Signed JWT"),
  );
  const scopes = element("textarea", { rows: 2 });
  const destinations = destinationEditor(routes, onEdit, "jwt_bearer");
  destinations.element.open = true;
  function setGrant(values?: JwtBearerTemplateMetadata) {
    token.value = values?.tokenUrl ?? "";
    audience.value = values?.audience ?? "";
    subject.value = values?.subjectMode ?? "client";
    placement.value = values?.scopePlacement ?? "form";
    scopes.value = values?.scopes.join("\n") ?? "";
  }
  setGrant(initial);
  const google = button(
    "Use Google service account settings",
    () => {
      token.value = "https://oauth2.googleapis.com/token";
      audience.value = token.value;
      placement.value = "jwt";
      subject.value = "omit";
      onEdit();
      scopes.focus();
    },
    { size: "sm" },
  );
  const fields = element(
    "fieldset",
    { className: "connection-template-fields" },
    element("legend", {}, "JWT Bearer settings"),
    element(
      "p",
      { className: "hint" },
      "TokenService exchanges a signed JWT for an access token without browser sign-in. Direct API credentials and Plugins can use Namespace templates without a Model Provider. Model Providers require Installation-wide templates.",
    ),
    google,
    field({ label: "Token URL", control: token }),
    field({
      label: "Audience",
      control: audience,
      help: "The value the token issuer expects in the aud claim.",
    }),
    field({ label: "Subject", control: subject }),
    field({ label: "Send scopes in", control: placement }),
    field({
      label: "Requested scopes",
      control: scopes,
      help: "Enter the scopes the API requires, separated by spaces or new lines. For Vertex AI, use https://www.googleapis.com/auth/cloud-platform.",
    }),
    destinations.element,
  );
  return {
    fields,
    reset(metadata: JwtBearerTemplateMetadata | undefined, routes: readonly ConnectionEndpoint[]) {
      setGrant(metadata);
      destinations.reset(routes);
    },
    values: () => ({
      mode: "oauth" as const,
      oauthMetadata: {
        setup: "manual",
        grantType: "jwt_bearer",
        tokenUrl: token.value.trim(),
        audience: audience.value.trim(),
        subjectMode: subject.value === "omit" ? "omit" : "client",
        scopePlacement: placement.value === "jwt" ? "jwt" : "form",
        scopes: [...new Set(scopes.value.split(/\s+/).filter(Boolean))],
      } satisfies JwtBearerTemplateMetadata,
      destinations: destinations.values(),
    }),
  };
}

export function openConnectionTemplateEditor(
  context: Context,
  options: {
    parent: HTMLElement;
    namespaces: readonly TemplateNamespace[];
    examples?: readonly TemplateDraft[];
    initialAvailability?: string | null;
    lockAvailability?: boolean;
    modes?: readonly TemplateMode[];
    allowJwtBearer?: boolean;
    example?: TemplateDraft | undefined;
    currentNamespace: string | null;
    template?: ConnectionTemplate | undefined;
    prefill?: TemplatePrefill;
    onSaved: (saved: ConnectionTemplate) => void;
    onUnconfirmed: () => void;
  },
) {
  const { parent, namespaces, currentNamespace, template } = options;
  const version = template?.current;
  const oauthVersion = template && isBrowserOAuthTemplate(template) ? template.current : undefined;
  const jwtVersion = template && isJwtBearerTemplate(template) ? template.current : undefined;
  const preset = options.example && isSharedMcpDraft(options.example) ? options.example : undefined;
  const mcpProvider =
    oauthVersion?.oauthMetadata.mcpServers || preset ? (oauthVersion ?? preset) : undefined;
  const mcpFields = mcpProvider ? mcpServerFields(mcpProvider) : undefined;
  const dialog = element("dialog", {
    className: "dialog dialog--framed connection-template-dialog",
    "aria-label": template ? "Edit connection template" : "Create connection template",
  });
  const name = element("input", {
    required: true,
    maxLength: 200,
    value: template?.displayName ?? preset?.displayName ?? "",
  });
  const scope = availabilitySelect(namespaces, currentNamespace, template);
  if (options.initialAvailability !== undefined && !template) {
    scope.value = options.initialAvailability ?? installationWide;
    scope.disabled = !!options.lockAvailability;
  }
  const modes = options.modes ?? (Object.keys(templateAuthentication) as TemplateMode[]);
  const mode = element(
    "select",
    { id: "connection-template-authentication", disabled: !!template || modes.length === 1 },
    ...modes.map((value) => option(value, templateAuthentication[value].label)),
  );
  if (version) {
    mode.value = version.mode;
  }
  const grant = element(
    "select",
    { id: "connection-template-grant", disabled: !!template },
    option("authorization_code", "Authorization code (browser sign-in)"),
    option("jwt_bearer", "JWT Bearer (service account)"),
  );
  grant.value = jwtVersion ? "jwt_bearer" : "authorization_code";
  const grantField = field({ label: "Grant type", control: grant });
  const jwt = jwtBearerEditor(
    jwtVersion?.oauthMetadata,
    jwtVersion?.destinations ?? [],
    markEdited,
  );
  const oauthSetup = element(
    "select",
    { id: "connection-template-oauth-setup" },
    option("manual", "Enter OAuth details manually"),
    option("mcp_discovery", "Discover from an MCP server URL"),
  );
  oauthSetup.value =
    oauthVersion?.oauthMetadata.setup ??
    (options.prefill?.mcpServerUrl ? "mcp_discovery" : "manual");
  const issuer = element("input", {
    type: "url",
    required: true,
    value: oauthVersion?.oauthMetadata.issuer ?? options.prefill?.issuer ?? "",
  });
  const authorizationUrl = element("input", {
    type: "url",
    required: true,
    value: oauthVersion?.oauthMetadata.authorizationUrl ?? "",
  });
  const tokenUrl = element("input", {
    type: "url",
    required: true,
    value: oauthVersion?.oauthMetadata.tokenUrl ?? options.prefill?.tokenUrl ?? "",
  });
  const revocationUrl = element("input", {
    type: "url",
    value: oauthVersion?.oauthMetadata.revocationUrl ?? "",
  });
  const sharedCallback = element("input", {
    type: "checkbox",
    checked:
      oauthVersion?.oauthMetadata.setup === "manual" &&
      oauthVersion.oauthMetadata.useSharedCallback,
  });
  const destinations = destinationEditor(
    oauthVersion?.destinations ?? [],
    markEdited,
    "authorization_code",
  );
  const explicitDestinations = destinationEditor(
    version && version.mode !== "oauth" ? version.destinations : [],
    markEdited,
  );
  explicitDestinations.element.open = true;
  const manual = element(
    "fieldset",
    { className: "connection-template-fields" },
    element("legend", {}, "OAuth provider"),
    field({ label: "Issuer URL", control: issuer }),
    field({ label: "Authorization URL", control: authorizationUrl }),
    field({ label: "Token URL", control: tokenUrl }),
    field({ label: "Revocation URL (optional)", control: revocationUrl }),
    sharedCallbackField(sharedCallback),
    destinations.element,
    oauthVersion?.oauthMetadata.setup === "manual"
      ? element(
          "p",
          { className: "hint" },
          "Hosts you add can receive access tokens for existing accounts.",
        )
      : null,
  );
  const server = element("input", {
    id: "connection-template-server",
    type: "url",
    required: true,
    value: oauthVersion?.oauthMetadata.mcp?.serverUrl ?? options.prefill?.mcpServerUrl ?? "",
  });
  const authority = element("select");
  const authorityField = field({ label: "Authorization server", control: authority });
  const observation = element("div");
  let importedIssuer: string | undefined;
  const discover = button("Discover OAuth settings", () => void inspect(importedIssuer), {
    size: "sm",
  });
  const remote = element(
    "fieldset",
    { className: "connection-template-fields" },
    element("legend", {}, "MCP discovery"),
    field({ label: "MCP server URL", control: server }),
    discover,
    authorityField,
    observation,
  );
  const userScopes = option("unrestricted", "");
  const templateScopes = option("restricted", "");
  const scopeSelection = element(
    "select",
    { id: "connection-template-scope-limit" },
    userScopes,
    templateScopes,
  );
  scopeSelection.value = oauthVersion?.oauthMetadata.scopes.length ? "restricted" : "unrestricted";
  const scopes = element("textarea", { rows: 2, "data-trim": "" });
  scopes.value = oauthVersion?.oauthMetadata.scopes.join("\n") ?? "";
  const scopeHint = element("span");
  const scopeField = field({
    label: "",
    control: scopes,
    help: "Enter at least one scope. Separate scopes with spaces or new lines.",
  });
  function showScopes() {
    const configured = scopeSelection.value === "restricted";
    scopes.required = configured;
    scopeField.hidden = scopes.disabled = !configured;
    if (oauthSetup.value === "manual") {
      scopeHint.textContent = configured
        ? "Every new connection requests all listed scopes. The account owner cannot change them."
        : "The account owner can enter scopes when connecting or leave the field blank to use provider defaults.";
    } else {
      scopeHint.textContent =
        "The account owner chooses scopes and must include any the MCP server requires.";
    }
  }
  scopeSelection.addEventListener("change", showScopes);
  const parameters = element("textarea", { rows: 2 });
  function formatParameters(values: Readonly<Record<string, string>>) {
    return Object.entries(values)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n");
  }
  parameters.value = formatParameters(oauthVersion?.oauthMetadata.authorizationParameters ?? {});
  const status = element("p", { className: "hint", role: "status" });
  const callback = element("div");
  const saveHint = element(
    "p",
    { className: "hint" },
    "Save the template to get its callback URL.",
  );
  callback.append(oauthVersion ? oauthCallback(oauthVersion) : saveHint);
  const save = button(
    template
      ? version?.mode !== "oauth"
        ? "Save changes"
        : "Save new version"
      : "Create template",
    () => void submit(),
    { tone: "primary" },
  );
  const close = button("Cancel", closeEditor);
  const oauthFields = element(
    "fieldset",
    { className: "connection-template-fields" },
    callback,
    field({ label: "OAuth configuration", control: oauthSetup }),
    manual,
    remote,
    field({ label: "", control: scopeSelection, help: scopeHint }),
    scopeField,
    field({
      label: "Authorization parameters (optional)",
      control: parameters,
      help: "Enter one name=value per line for additional provider consent parameters.",
    }),
  );
  const destinationFields = element(
    "fieldset",
    { className: "connection-template-fields" },
    element("legend", {}, "Allowed requests"),
    element(
      "p",
      { className: "hint" },
      "Select at least one method per destination. Separate other methods with commas, e.g. OPTIONS, REPORT. End a path with /** to include its subtree.",
    ),
    explicitDestinations.element,
  );
  const nameField = field({ label: "Template name", control: name });
  const availabilityField = field({ label: "Template availability", control: scope });
  const inputs = element(
    "fieldset",
    { className: "connection-template-fields" },
    nameField,
    availabilityField,
    mcpFields ? null : field({ label: "Authentication method", control: mode }),
    mcpFields || !options.allowJwtBearer ? null : grantField,
    mcpFields?.group,
    mcpFields && template
      ? element(
          "p",
          { className: "hint" },
          "Sign in again to grant access to new servers or scopes. Then select the new account on the Agent.",
        )
      : null,
    mcpFields ? null : destinationFields,
    mcpFields ? callback : oauthFields,
  );
  if (mcpFields) {
    mode.value = "oauth";
    oauthSetup.value = "mcp_discovery";
    dialog.classList.add("mcp-template-dialog");
    const pair = element("div", { className: "mcp-template-settings" });
    inputs.prepend(pair);
    pair.append(nameField, availabilityField);
  }
  const actions = element("div", { className: "dialog-actions" }, close, save);
  dialog.append(
    element(
      "header",
      { className: "dialog-header" },
      element("h2", {}, template ? "Edit connection template" : "Create connection template"),
    ),
    element("div", { className: "dialog-body" }, inputs, status),
    actions,
  );
  parent.append(dialog);
  inputs.addEventListener("input", markEdited);
  inputs.addEventListener("change", markEdited);
  function markEdited() {
    if (mode.value !== "oauth" || grant.value === "jwt_bearer") {
      status.textContent = "";
    }
    // The provider settings may change the callback. Only show it for saved settings.
    if (!callback.contains(saveHint)) {
      callback.replaceChildren(saveHint);
    }
  }
  function closeEditor() {
    dialog.close();
    // The native close event runs later. Release the field IDs before the picker can reopen.
    dialog.remove();
    if (uncertain) {
      options.onUnconfirmed();
    }
  }
  let observed = oauthVersion?.oauthMetadata.observed;
  let discoveryEpoch = 0;
  let busy = false;
  let uncertain = false;

  function renderDiscovery() {
    const advertised = observed?.issuers ?? [];
    authorityField.hidden = advertised.length < 2;
    const chooseIssuer = option("", "Select an issuer");
    chooseIssuer.disabled = true;
    authority.replaceChildren(chooseIssuer, ...advertised.map((url) => option(url, url)));
    authority.value = observed?.issuer ?? "";
    observation.replaceChildren();
    if (observed?.issuer) {
      const facts = [
        ["Issuer", observed.issuer],
        ["Resource", observed.resource],
        ["Authorization URL", observed.authorizationUrl],
        ["Token URL", observed.tokenUrl],
        [
          "Callback",
          observed.authorizationResponseIssParameterSupported
            ? "Shared. Every authorization response must return the exact issuer in iss."
            : "Specific to these OAuth endpoints. The provider does not advertise iss support.",
        ],
        ["Revocation URL", observed.revocationUrl],
        ["Registration URL", observed.registrationUrl],
        ["Requested scopes", observed.requestedScopes.join(" ")],
        ["Supported scopes", observed.supportedScopes?.join(" ")],
      ];
      observation.append(
        element("h3", {}, "Discovered provider settings"),
        element(
          "dl",
          { className: "settings" },
          ...facts
            .filter(([, value]) => value)
            .flatMap(([label, value]) => [element("dt", {}, label), element("dd", {}, value)]),
        ),
      );
    }
  }
  function showMode() {
    destinationFields.hidden = destinationFields.disabled = mode.value === "oauth";
    grantField.hidden = mode.value !== "oauth";
    discoveryEpoch++;
    if (mode.value === "oauth" && grant.value === "jwt_bearer") {
      oauthFields.replaceWith(jwt.fields);
      return;
    }
    jwt.fields.replaceWith(oauthFields);
    oauthFields.hidden = oauthFields.disabled = mode.value !== "oauth";
    const isManual = oauthSetup.value === "manual";
    manual.hidden = manual.disabled = !isManual;
    remote.hidden = remote.disabled = isManual;
    scopeSelection.labels[0]!.textContent = isManual ? "Scope selection" : "OAuth scope limit";
    userScopes.textContent = isManual ? "Choose when connecting" : "No template limit";
    templateScopes.textContent = isManual ? "Use fixed scopes" : "Limit to allowed scopes";
    scopes.labels[0]!.textContent = isManual ? "Requested scopes" : "Allowed OAuth scopes";
    showScopes();
    discover.disabled = false;
    renderDiscovery();
  }
  async function inspect(chosenIssuer?: string) {
    if (!validateFields([server])) {
      return;
    }
    markEdited();
    const epoch = ++discoveryEpoch;
    const serverUrl = server.value.trim();
    discover.disabled = true;
    status.textContent = "Discovering OAuth settings…";
    observed = undefined;
    renderDiscovery();
    try {
      const result = (await context.request("/connection-templates/discover", {
        method: "POST",
        body: { serverUrl, ...(chosenIssuer && { issuer: chosenIssuer }) },
      })) as McpAuthorizationMetadata;
      if (epoch !== discoveryEpoch || !dialog.open || !context.isCurrent()) {
        return;
      }
      observed = result;
      renderDiscovery();
      status.textContent = result.issuer
        ? "Review the discovered settings and choose an OAuth scope limit."
        : "Choose an advertised authorization server to continue.";
    } catch (cause) {
      if (epoch === discoveryEpoch && dialog.open) {
        status.textContent = failure(cause, "OAuth discovery");
      }
    } finally {
      if (epoch === discoveryEpoch) {
        discover.disabled = false;
      }
    }
  }
  function setBusy(value: boolean) {
    busy = value;
    inputs.disabled = value || uncertain;
    close.disabled = value;
    save.disabled = value || uncertain;
  }
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!busy) {
      closeEditor();
    }
  });
  async function submit() {
    const requiresMethods = mode.value !== "oauth";
    const browserGrant = mode.value === "oauth" && grant.value === "authorization_code";
    // Only the active grant's fields are attached and enabled.
    if (busy || uncertain || !validateFields(inputs.elements)) {
      return;
    }
    const selectedServers = mcpFields?.servers();
    if (mcpFields && !selectedServers) {
      return;
    }
    if (selectedServers?.length === 0) {
      status.textContent = "Select at least one MCP server.";
      return;
    }
    // OCC discovers every selected server on save. The single-server form
    // obtains its issuer from the administrator's interactive preview.
    const mcpIssuer = mcpProvider?.oauthMetadata.issuer ?? observed?.issuer;
    if (browserGrant && oauthSetup.value === "mcp_discovery" && !mcpIssuer) {
      status.textContent = "Discover the MCP server and select its authorization server first.";
      return;
    }
    const authorizationParameters: Record<string, string> = Object.create(null);
    if (mcpFields) {
      Object.assign(authorizationParameters, mcpProvider?.oauthMetadata.authorizationParameters);
    }
    for (const line of !browserGrant || mcpFields
      ? []
      : parameters.value.split("\n").filter((line) => line.trim())) {
      const split = line.indexOf("=");
      if (split < 1 || Object.hasOwn(authorizationParameters, line.slice(0, split))) {
        status.textContent = "Enter each authorization parameter once as name=value.";
        return;
      }
      authorizationParameters[line.slice(0, split)] = line.slice(split + 1);
    }
    const configuredScopes =
      scopeSelection.value === "restricted" ? [...new Set(scopes.value.trim().split(/\s+/))] : [];
    const explicitValues = explicitDestinations.values();
    if (requiresMethods && explicitValues.some((row) => !row.methods?.length)) {
      status.textContent = "Select at least one HTTP method for each destination.";
      return;
    }
    const manualProvider = {
      issuer: issuer.value.trim(),
      authorizationUrl: authorizationUrl.value.trim(),
      tokenUrl: tokenUrl.value.trim(),
    };
    const provider = oauthSetup.value === "manual" ? manualProvider : observed;
    const useSharedCallback =
      oauthSetup.value === "manual"
        ? sharedCallback.checked
        : observed?.authorizationResponseIssParameterSupported === true;
    const settings = {
      static: () => ({ mode: "static" as const, destinations: explicitValues }),
      "gcp-workload-identity": () => ({
        mode: "gcp-workload-identity" as const,
        destinations: explicitValues,
      }),
      oauth: oauthSettings,
    } satisfies { [M in TemplateMode]: () => { mode: M } };
    const body = {
      displayName: name.value.trim(),
      ...(!template && { namespaceId: availabilityNamespace(scope) }),
      ...(oauthVersion?.oauthMetadata.setup === "mcp_discovery" && {
        expectedVersion: oauthVersion.version,
      }),
      ...settings[mode.value as TemplateMode](),
    };
    function oauthSettings() {
      if (grant.value === "jwt_bearer") {
        return { ...jwt.values(), ...(jwtVersion && { expectedVersion: jwtVersion.version }) };
      }
      if (oauthSetup.value === "manual") {
        return {
          mode: "oauth" as const,
          oauthMetadata: {
            grantType: "authorization_code" as const,
            setup: "manual",
            authorizationParameters,
            ...manualProvider,
            scopes: configuredScopes,
            useSharedCallback,
            ...(revocationUrl.value.trim() && { revocationUrl: revocationUrl.value.trim() }),
          },
          destinations: destinations.values(),
        };
      }
      const servers =
        selectedServers && selectedServers.length > 1
          ? { mcpServers: selectedServers }
          : (selectedServers?.[0] ?? { serverUrl: server.value.trim(), scopes: configuredScopes });
      return {
        mode: "oauth" as const,
        oauthMetadata: {
          grantType: "authorization_code" as const,
          setup: "mcp_discovery",
          authorizationParameters,
          issuer: mcpIssuer,
          ...servers,
        },
      };
    }
    setBusy(true);
    status.textContent = "Saving connection template…";
    try {
      const saved = (await context.request(
        template
          ? `/connection-templates/${encodeURIComponent(template.id)}`
          : "/connection-templates",
        { method: template ? "PATCH" : "POST", expectedStatus: template ? 200 : 201, body },
      )) as ConnectionTemplate;
      if (!context.isCurrent() || !dialog.open) {
        return;
      }
      // Never offer a callback or prefill a Client for different provider settings.
      let settingsMatch: boolean;
      if (body.mode !== "oauth") {
        settingsMatch =
          saved.current.mode === body.mode &&
          destinationKeys(saved.current.destinations) === destinationKeys(explicitValues);
      } else if (body.oauthMetadata.grantType === "jwt_bearer") {
        const expected = body.oauthMetadata;
        settingsMatch =
          isJwtBearerTemplate(saved) &&
          saved.current.oauthMetadata.tokenUrl === expected.tokenUrl &&
          saved.current.oauthMetadata.audience === expected.audience &&
          saved.current.oauthMetadata.scopePlacement === expected.scopePlacement &&
          saved.current.oauthMetadata.subjectMode === expected.subjectMode;
      } else {
        settingsMatch =
          isBrowserOAuthTemplate(saved) &&
          saved.current.oauthMetadata.configured &&
          saved.current.oauthMetadata.setup === body.oauthMetadata.setup &&
          (selectedServers
            ? saved.current.oauthMetadata.issuer === mcpIssuer &&
              confirmedMcpServers(saved.current, selectedServers)
            : saved.current.oauthMetadata.useSharedCallback === useSharedCallback &&
              saved.current.oauthMetadata.issuer === provider?.issuer &&
              saved.current.oauthMetadata.authorizationUrl === provider?.authorizationUrl &&
              saved.current.oauthMetadata.tokenUrl === provider?.tokenUrl);
      }
      if (
        !saved.id ||
        !Number.isSafeInteger(saved.current.version) ||
        saved.current.version < 1 ||
        (template &&
          (saved.id !== template.id || saved.current.version < template.current.version)) ||
        saved.displayName !== body.displayName ||
        saved.namespaceId !== availabilityNamespace(scope) ||
        !settingsMatch
      ) {
        throw Error("Unconfirmed connection template");
      }
      closeEditor();
      options.onSaved(saved);
    } catch (cause) {
      const code = requestFailure(cause).status;
      uncertain = code === undefined || code >= 500 || code === 408;
      if (dialog.open) {
        if (uncertain) {
          close.textContent = "Close";
          status.textContent =
            "The template may have been saved. Close this dialog and check the template list before trying again.";
        } else {
          status.textContent = failure(cause, "the template change");
        }
      }
    } finally {
      setBusy(false);
      if (uncertain && dialog.open && context.isCurrent()) {
        close.focus();
      }
    }
  }
  server.addEventListener("input", () => {
    importedIssuer = undefined;
    discoveryEpoch++;
    observed = undefined;
    discover.disabled = false;
    renderDiscovery();
    status.textContent = "";
  });
  authority.addEventListener("change", () => {
    if (authority.value) {
      void inspect(authority.value);
    }
  });
  grant.addEventListener("change", showMode);
  oauthSetup.addEventListener("change", showMode);
  mode.addEventListener("change", showMode);
  if (!mcpFields) {
    showMode();
  }
  if (!template) {
    function apply(draft?: TemplateDraft) {
      if (draft && (mcpFields || isSharedMcpDraft(draft))) {
        closeEditor();
        openConnectionTemplateEditor(context, {
          ...options,
          initialAvailability: scope.value,
          example: draft,
        });
        return;
      }
      const oauth =
        draft?.mode === "oauth" &&
        draft.oauthMetadata.grantType === "authorization_code" &&
        !("mcpServers" in draft.oauthMetadata)
          ? draft.oauthMetadata
          : undefined;
      const routes =
        draft && "destinations" in draft
          ? draft.destinations.map(({ host, port = 443, path = "/**", methods }) => ({
              host,
              port,
              path,
              ...(methods && { methods }),
            }))
          : [];
      const provider = oauth?.setup === "manual" ? oauth : undefined;
      const service =
        draft?.mode === "oauth" && draft.oauthMetadata.grantType === "jwt_bearer"
          ? draft.oauthMetadata
          : undefined;
      grant.value = service ? "jwt_bearer" : "authorization_code";
      jwt.reset(service, service ? routes : []);
      name.value = draft?.displayName ?? "";
      mode.value = draft?.mode ?? "oauth";
      oauthSetup.value = oauth?.setup ?? "manual";
      issuer.value = oauth?.issuer ?? "";
      authorizationUrl.value = provider?.authorizationUrl ?? "";
      tokenUrl.value = provider?.tokenUrl ?? "";
      revocationUrl.value = provider?.revocationUrl ?? "";
      sharedCallback.checked = provider?.useSharedCallback ?? false;
      destinations.reset(provider ? routes : []);
      destinations.element.open = true;
      explicitDestinations.reset(draft?.mode !== "oauth" ? routes : []);
      importedIssuer = oauth?.setup === "mcp_discovery" ? oauth.issuer : undefined;
      server.value = oauth?.setup === "mcp_discovery" ? oauth.serverUrl : "";
      observed = undefined;
      scopeSelection.value = oauth?.scopes.length ? "restricted" : "unrestricted";
      scopes.value = oauth?.scopes.join("\n") ?? "";
      parameters.value = formatParameters(oauth?.authorizationParameters ?? {});
      status.textContent = "";
      showMode();
    }
    function importJson(trigger: HTMLElement, onLoaded?: () => void) {
      function finish() {
        importer.remove();
        inputs.hidden = actions.hidden = status.hidden = false;
        trigger.focus();
      }
      const importer = templateImport((draft) => {
        if (!modes.includes(draft.mode)) {
          return "To connect an account, import an OAuth template.";
        }
        if (
          !options.allowJwtBearer &&
          draft.mode === "oauth" &&
          draft.oauthMetadata.grantType === "jwt_bearer"
        ) {
          return "To sign in, import an authorization code template.";
        }
        finish();
        apply(draft);
        if (dialog.open) {
          onLoaded?.();
          name.focus();
        }
      }, finish);
      inputs.hidden = actions.hidden = status.hidden = true;
      inputs.before(importer);
      importer.querySelector("textarea")?.focus();
    }
    const choices = options.examples;
    if (choices?.length && !mcpFields && !options.prefill?.mcpServerUrl) {
      const start = element(
        "select",
        { id: "connection-template-start" },
        option("blank", "Blank template"),
        option("import", "Import JSON"),
        element(
          "optgroup",
          { label: "Plugin examples" },
          ...choices.map((draft, i) => option(String(i), draft.displayName)),
        ),
      );
      inputs.prepend(field({ label: "Start from", control: start }));
      let previous = start.value;
      function showImported() {
        if (!start.querySelector('[value="loaded"]')) {
          start.append(element("option", { value: "loaded", disabled: true }, "Imported JSON"));
        }
        previous = start.value = "loaded";
      }
      if (options.example) {
        const index = choices.indexOf(options.example);
        if (index < 0) {
          showImported();
        } else {
          previous = start.value = String(index);
        }
      }
      start.addEventListener("change", () => {
        if (start.value !== "import") {
          previous = start.value;
          apply(choices[Number(start.value)]);
          return;
        }
        start.value = previous;
        importJson(start, showImported);
      });
    } else if (modes.includes("oauth")) {
      const load = button("Import JSON", () => importJson(load), {
        tone: "link",
        size: "sm",
        className: "template-import",
      });
      nameField.prepend(load);
    }
    if (options.example && !mcpFields) {
      apply(options.example);
    }
  }
  dialog.showModal();
  name.focus();
}
