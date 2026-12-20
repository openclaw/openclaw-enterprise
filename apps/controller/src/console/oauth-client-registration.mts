import type {
  CredentialClient,
  GitHubAppDiscovery,
  GitHubAppRegistration,
  Namespace,
  OAuthClient,
} from "@openclaw-enterprise/contracts";
import {
  isBrowserOAuthTemplate,
  isJwtBearerTemplate,
  type OAuthTemplate,
  type JwtBearerTemplate,
} from "./credential-consent.mjs";
import { requestFailure } from "./api-client.mjs";
import { button, element, field, validateFields } from "./dom.mjs";
import type { ConsolePageContext } from "./page-context.mjs";
import { credentialValueProblem } from "./credential-value.mjs";
import { installationChoices, type GitHubDiscovery } from "./github-app-access.mjs";

type Context = Pick<ConsolePageContext, "request" | "isCurrent">;
const option = (value: string, label: string) => element("option", { value }, label);
const installation = "installation";
const methods: readonly OAuthClient["tokenEndpointAuthMethod"][] = [
  "client_secret_basic",
  "client_secret_post",
  "none",
];

export function availableInNamespace(value: { namespaceId?: string }, namespaceId: string | null) {
  return !value.namespaceId || value.namespaceId === namespaceId;
}

export function availabilityLabel(
  value: { namespaceId?: string },
  namespaces: readonly Namespace[],
) {
  return value.namespaceId
    ? "Namespace · " +
        (namespaces.find((item) => item.id === value.namespaceId)?.name ?? value.namespaceId)
    : "Installation-wide";
}

export function oauthFailure(cause: unknown, operation: string) {
  const { status, serverMessage } = requestFailure(cause);
  if (status === 403) {
    return "Your access does not include this Installation operation.";
  }
  if (status === 400 || status === 409) {
    return serverMessage || "OCC refused these values. Review the form and try again.";
  }
  return "Could not confirm " + operation + ". Refresh the catalog before trying again.";
}

// Long endpoints must remain readable and selectable on narrow screens.
function fixedValue(value: string) {
  const control = element("textarea", {
    readonly: true,
    rows: 1,
    spellcheck: false,
    className: "oauth-fixed-url",
  });
  control.value = value;
  return control;
}

/** Only the server can determine which callback belongs to a saved Template version. */
export function oauthCallback({
  oauthMetadata: { configured, redirectUri },
}: OAuthTemplate["current"]) {
  if (!configured) {
    return element(
      "p",
      { className: "hint" },
      "You can register a client now. Before anyone signs in, review and save the template, then add its callback URL to your OAuth app.",
    );
  }
  if (!redirectUri) {
    return element(
      "p",
      { className: "hint" },
      "Configure the Installation’s public origin to get this template’s callback URL.",
    );
  }
  return copyableOAuthField(
    "Callback URL",
    "Copy callback URL",
    redirectUri,
    "Register this exact URL as a redirect URI with your OAuth provider.",
  ).row;
}

export function copyableOAuthField(label: string, copyLabel: string, value: string, help?: string) {
  const control = fixedValue(value);
  const feedback = element("p", { className: "hint", role: "status", hidden: true });
  const copy = button(
    "Copy",
    async () => {
      const text = control.value;
      try {
        await navigator.clipboard.writeText(text);
        feedback.textContent = label + " copied.";
      } catch {
        if (!control.isConnected || !control.checkVisibility() || control.value !== text) {
          return;
        }
        control.focus();
        control.select();
        feedback.textContent = "Use your copy shortcut to copy the selected text.";
      }
      feedback.hidden = control.value !== text;
    },
    { tone: "secondary", size: "sm", "aria-label": copyLabel },
  );
  const row = field({ label, control, className: "oauth-callback", help });
  control.after(copy);
  row.append(feedback);
  function setValue(next: string) {
    control.value = next;
    feedback.hidden = true;
    row.hidden = !next;
  }
  return { row, setValue };
}

/** Read signing keys from PEM files without displaying their contents in the Console. */
export function privateKeyFile(id: string) {
  const control = element("input", { id, type: "file", required: true, accept: ".pem" });
  control.addEventListener("change", () => control.setCustomValidity(""));
  return control;
}

export async function readPrivateKey(control: HTMLInputElement) {
  const file = control.files?.[0];
  if (!file) {
    return undefined;
  }
  let problem = file.size > 20_000 ? "Use a key file of at most 20,000 bytes." : "";
  let value = "";
  if (!problem) {
    try {
      value = await file.text();
      problem = credentialValueProblem(value) || (!value ? "Choose a nonempty key file." : "");
    } catch {
      problem = "Could not read this key file. Choose it again.";
    }
  }
  if (problem) {
    control.setCustomValidity(problem);
    validateFields([control]);
    return undefined;
  }
  return value;
}

function signingClientFields(template: JwtBearerTemplate) {
  const { oauthMetadata, destinations, version } = template.current;
  const issuer = element("input", { required: true, "data-trim": "", autocomplete: "off" });
  const subject =
    oauthMetadata.subjectMode === "client"
      ? element("input", { required: true, "data-trim": "", autocomplete: "off" })
      : undefined;
  const keyId = element("input", { autocomplete: "off" });
  const key = privateKeyFile("signing-client-private-key");
  const fields = element(
    "fieldset",
    { className: "connection-template-fields" },
    element("strong", {}, template.displayName + " · Version " + version),
    element(
      "p",
      { className: "hint" },
      "TokenService signs JWTs for this template version. Later edits cannot expand what this client approves.",
    ),
    element("div", { className: "resource-id" }, "Token URL: " + oauthMetadata.tokenUrl),
    element("div", { className: "resource-id" }, "Audience: " + oauthMetadata.audience),
    element(
      "div",
      {},
      "Scopes (" +
        (oauthMetadata.scopePlacement === "jwt" ? "JWT" : "form") +
        "): " +
        (oauthMetadata.scopes.join(", ") || "None requested"),
    ),
    destinations.every(({ methods }) => methods?.length)
      ? null
      : element(
          "p",
          { className: "hint" },
          "Direct API access requires methods on every destination. Paths without methods allow only Plugin-declared HTTP requests, including writes. MCP and inference require POST.",
        ),
    element(
      "details",
      {},
      element("summary", {}, "API destinations (" + destinations.length + ")"),
      ...destinations.map(({ host, port, path, methods }) =>
        element(
          "div",
          { className: "resource-id" },
          (methods?.join(", ") ?? "Plugin-declared HTTP only") + " " + host + ":" + port + path,
        ),
      ),
    ),
    field({
      label: "Issuer",
      control: issuer,
      help: "The iss claim. For Google, enter the service account email.",
    }),
    subject &&
      field({
        label: "Subject",
        control: subject,
        help: "The sub claim required by this template.",
      }),
    field({
      label: "Key ID (optional)",
      control: keyId,
      help: "Leave blank if the issuer does not require a kid header. The OpenShell TokenService cannot send one.",
    }),
    field({
      label: "Private key file",
      control: key,
      help: "Choose an RSA private key in PEM format. TokenService keeps the key; Agents receive no signing material.",
    }),
  );
  return {
    fields,
    key,
    controls: [issuer, subject, key],
    identity: () => ({
      kind: "oauth2-signing" as const,
      issuer: issuer.value.trim(),
      ...(subject && { subject: subject.value.trim() }),
      ...(keyId.value.trim() && { keyId: keyId.value.trim() }),
      connectionTemplateId: template.id,
      connectionTemplateVersion: version,
    }),
  };
}

export function openCredentialClientRegistration(
  context: Context,
  options: {
    parent: HTMLElement;
    namespaces: readonly Namespace[];
    selected?: OAuthTemplate | JwtBearerTemplate;
    jwtBearerScopes?: readonly ("namespace" | "installation")[];
    githubApp?: GitHubAppRegistration;
    githubDiscovery?: GitHubDiscovery;
    githubAppScopes?: readonly ("namespace" | "installation")[];
    currentNamespace?: string | null;
    onRegistration: (created?: CredentialClient) => void;
  },
) {
  const dialog = element("dialog", {
    className: "dialog dialog--framed connection-template-dialog",
    "aria-label": "Register credential client",
  });
  const form = element("form", { id: "credential-client-registration", novalidate: "" });
  const status = element("p", { className: "hint", role: "status" });
  const { selected } = options;
  const version = selected && isBrowserOAuthTemplate(selected) ? selected.current : undefined;
  const signing =
    selected && isJwtBearerTemplate(selected) ? signingClientFields(selected) : undefined;
  const kind = selected
    ? undefined
    : element(
        "select",
        { id: "credential-client-kind", required: true },
        option("oauth2", "OAuth 2.0 client"),
        option("github-app", "GitHub App"),
      );
  const name = element("input", {
    id: "credential-client-name",
    required: true,
    maxLength: 200,
    autocomplete: "off",
  });
  const scope = element("select", { id: "credential-client-scope", required: true });
  const issuer = version
    ? fixedValue(version.oauthMetadata.issuer)
    : element("input", { type: "url", required: true });
  issuer.id = "credential-client-issuer";
  const tokenUrls = element("textarea", {
    id: "credential-client-token-urls",
    required: !version,
    rows: 2,
    spellcheck: false,
    "data-trim": "",
  });
  const clientId = element("input", { required: true, autocomplete: "off", maxLength: 256 });
  const allowedMethods =
    version?.oauthMetadata.setup === "mcp_discovery"
      ? (version.oauthMetadata.observed?.tokenEndpointAuthMethods ?? ["client_secret_basic"])
      : undefined;
  const availableMethods = methods.filter(
    (value) => !allowedMethods || allowedMethods.includes(value),
  );
  const method = element(
    "select",
    { required: true },
    ...availableMethods.map((item) => option(item, item)),
  );
  if (
    version?.oauthMetadata.issuer === "https://accounts.google.com" &&
    availableMethods.includes("client_secret_post")
  ) {
    method.value = "client_secret_post";
  }
  const secret = element("input", {
    type: "password",
    required: true,
    autocomplete: "new-password",
  });
  const secretField = field({ label: "Client secret", control: secret });
  const oauthFields = element(
    "fieldset",
    { className: "connection-template-fields" },
    version
      ? oauthCallback(version)
      : element(
          "p",
          { className: "hint" },
          "Each connection template shows the callback URL to register with your provider.",
        ),
    field({ label: "Issuer URL", control: issuer }),
    version &&
      field({
        label: "Template token URL",
        control: fixedValue(version.oauthMetadata.tokenUrl),
        help: "This client will allow the template’s exact token URL.",
      }),
    field({
      label: version ? "Additional allowed token URLs (optional)" : "Allowed token URLs",
      control: tokenUrls,
      help: "Enter one exact HTTPS URL per line. This client can send credentials to any URL on the list. You cannot change the list after registration.",
    }),
    field({ label: "Client ID", control: clientId }),
    field({ label: "Token endpoint authentication method", control: method }),
    secretField,
  );
  const { githubApp, githubDiscovery } = options;
  const discover = !githubApp && !!githubDiscovery;
  const limit = githubDiscovery?.fixedTokenUrlLimit;
  const appId = element("input", {
    type: "text",
    inputmode: "numeric",
    pattern: "[1-9][0-9]{0,15}",
    required: true,
    autocomplete: "off",
  });
  const key = signing?.key ?? privateKeyFile("client-app-private-key");
  const keyField = signing
    ? undefined
    : field({
        label: "Private key file",
        control: key,
        help: discover
          ? "Choose the PEM file once. The Console sends it for verification and again when you save. The selection expires after five minutes."
          : "OCC verifies the key with GitHub before TokenService stores it.",
      });
  const review = element("div", { hidden: true });
  const appField = discover
    ? field({
        label: "GitHub App ID",
        control: appId,
        help: "Enter the numeric ID from your GitHub App settings.",
      })
    : undefined;
  const githubFields = element(
    "fieldset",
    { className: "connection-template-fields" },
    appField,
    githubApp &&
      field({
        label: "GitHub App ID",
        control: fixedValue(githubApp.appId),
      }),
    githubApp &&
      field({
        label: "Installation token URL",
        control: fixedValue(githubApp.tokenUrl),
        help: "The repository registry sets both values. Register a new client if the App or installation changes.",
      }),
    githubApp || discover ? keyField : null,
    discover && githubDiscovery.requiresSecretReveal
      ? element(
          "p",
          { className: "github-notice" },
          "To list repositories later, OCC must read the stored key into memory. Enabling RevealSecret lets authorized operators read secrets across the entire OpenShell Gateway, including unrelated credentials. Review all operator access first. Registration does not enable reveal.",
        )
      : null,
    review,
  );
  const nameField = field({ label: "Client name", control: name });
  const kindField =
    kind &&
    field({
      label: "Client type",
      control: kind,
      help: "For JWT Bearer, open Connection templates and choose Register client on the approved template.",
    });
  const scopeField = field({ label: "Availability", control: scope });
  const heading = element("h2", { tabindex: "-1" }, "Register client");
  const fields = element(
    "fieldset",
    { className: "connection-template-fields" },
    version &&
      selected &&
      element(
        "p",
        { className: "hint" },
        "Using OAuth settings from ",
        element("strong", {}, selected.displayName),
        ". You can reuse this client with other compatible templates.",
      ),
    kindField,
    nameField,
    scopeField,
    signing?.fields ?? oauthFields,
    githubFields,
  );
  const cancel = button("Cancel", () => dialog.close());
  const register = button("Register client", () => undefined, {
    tone: "primary",
    type: "submit",
    form: form.id,
  });
  let pending = false;
  let uncertain = false;
  let created: CredentialClient | undefined;
  let selection: ReturnType<typeof installationChoices> | undefined;
  let expires = 0;
  let timeout: number | undefined;
  let previewRequest: AbortController | undefined;
  const live = () => kind?.value === "github-app" && discover;
  function showReview(active: boolean) {
    heading.textContent = active ? "Choose GitHub installations" : "Register client";
    for (const node of [kindField, scopeField, appField, keyField]) {
      if (node) {
        node.hidden = active;
      }
    }
    review.hidden = !active;
    nameField.hidden = live() && !active;
    register.textContent = live() && !active ? "Verify App" : "Register client";
  }
  function updateRegistration() {
    register.disabled = uncertain || (!!selection && !validCount(selection.selected().length));
  }
  function validCount(count: number) {
    return count > 0 && (limit === undefined || count <= limit);
  }
  // Navigation can unmount an open dialog without firing its close event.
  const removed = new MutationObserver(() => {
    if (!dialog.isConnected || !context.isCurrent()) {
      clearFile();
    }
  });
  function clearFile() {
    previewRequest?.abort();
    previewRequest = undefined;
    window.clearTimeout(timeout);
    expires = 0;
    removed.disconnect();
    window.removeEventListener("pagehide", clearFile);
    key.value = "";
  }
  function resetReview() {
    clearFile();
    selection = undefined;
    review.replaceChildren();
    appId.disabled = scope.disabled = key.disabled = false;
    showReview(false);
    register.disabled = uncertain;
  }
  function expired() {
    resetReview();
    fields.disabled = pending = false;
    cancel.disabled = false;
    status.textContent = "The key selection expired. Choose the file again and verify the App.";
  }
  key.addEventListener("change", () => {
    if (!live() || !key.files?.length) {
      return;
    }
    window.clearTimeout(timeout);
    expires = Date.now() + 300_000;
    timeout = window.setTimeout(expired, 300_000);
    removed.observe(document.body, { subtree: true, childList: true });
    window.addEventListener("pagehide", clearFile);
  });

  function showSecret() {
    const confidential = !!method.value && method.value !== "none";
    secretField.hidden = secret.disabled = !confidential;
    if (!confidential) {
      secret.value = "";
    }
  }
  function showKind() {
    const github = kind?.value === "github-app";
    dialog.classList.toggle("github-access", live());
    scope.replaceChildren();
    const allowedScopes = signing ? options.jwtBearerScopes : options.githubAppScopes;
    if ((!github && !signing) || allowedScopes?.includes("installation")) {
      scope.append(option(installation, "Installation-wide"));
    }
    if ((!github && !signing) || allowedScopes?.includes("namespace")) {
      for (const item of options.namespaces) {
        if ((github || signing) && item.status !== "ready") {
          continue;
        }
        if (signing && selected?.namespaceId && item.id !== selected.namespaceId) {
          continue;
        }
        scope.append(option(item.id, "Namespace · " + item.name));
      }
    }
    const preferred =
      selected?.namespaceId ?? (github || signing ? options.currentNamespace : undefined);
    if (preferred && [...scope.options].some((item) => item.value === preferred)) {
      scope.value = preferred;
    }
    oauthFields.hidden = oauthFields.disabled = github;
    githubFields.hidden = githubFields.disabled = !github;
    secret.value = "";
    resetReview();
    showSecret();
    if (signing) {
      register.disabled = !scope.value;
      status.textContent = register.disabled
        ? "No supported scope is available. Check TokenService support and choose a ready Namespace."
        : "";
      return;
    }
    if (github) {
      register.disabled = (!githubApp && !discover) || !scope.value;
      status.textContent =
        !githubApp && !discover
          ? "GitHub App registration requires GitHub repository access and a TokenService that supports GitHub Apps."
          : !scope.value
            ? "No supported scope is available. Choose a ready Namespace before registering a GitHub App."
            : "";
      return;
    }
    register.disabled = !method.value;
    status.textContent = register.disabled
      ? "This Template’s authorization server advertises no supported client authentication method."
      : "";
  }
  method.addEventListener("change", showSecret);
  kind?.addEventListener("change", showKind);
  showKind();

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submit();
  });
  async function submit() {
    if (live()) {
      await submitDiscovery();
      return;
    }
    const github = kind?.value === "github-app" ? githubApp : undefined;
    if (kind?.value === "github-app" && !github) {
      return;
    }
    const controls =
      signing?.controls ?? (github ? [key] : [issuer, tokenUrls, clientId, method, secret]);
    if (pending || uncertain || !validateFields([name, scope, ...controls])) {
      return;
    }
    const signingIdentity = signing?.identity();
    const displayName = name.value.trim();
    const namespaceId = scope.value === installation ? undefined : scope.value;
    pending = true;
    cancel.disabled = register.disabled = true;
    try {
      const privateKey = github || signing ? await readPrivateKey(key) : undefined;
      if ((github || signing) && (!privateKey || !dialog.open || !context.isCurrent())) {
        return;
      }
      const client = { displayName, ...(namespaceId && { namespaceId }) };
      let registration;
      if (signingIdentity) {
        registration = { ...client, ...signingIdentity, privateKey };
      } else if (github) {
        registration = {
          ...client,
          kind: "github-app",
          appId: github.appId,
          expectedTokenUrl: github.tokenUrl,
          privateKey,
        };
      } else {
        const allowedTokenUrls = tokenUrls.value
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        if (version) {
          allowedTokenUrls.unshift(version.oauthMetadata.tokenUrl);
        }
        registration = {
          ...client,
          kind: "oauth2",
          issuer: version?.oauthMetadata.issuer ?? issuer.value.trim(),
          allowedTokenUrls,
          clientId: clientId.value.trim(),
          tokenEndpointAuthMethod: method.value,
          ...(method.value !== "none" && { clientSecret: secret.value }),
        };
      }
      fields.disabled = true;
      status.textContent = "Registering client…";
      const result = (await context.request("/credential-clients", {
        method: "POST",
        installationAdministration: "required",
        expectedStatus: 201,
        body: registration,
      })) as CredentialClient;
      if (!dialog.open || !context.isCurrent()) {
        return;
      }
      created = result;
      dialog.close();
    } catch (cause) {
      const code = requestFailure(cause).status;
      uncertain = code === undefined || code >= 500 || code === 408;
      if (dialog.open) {
        status.textContent =
          github && code === 404
            ? "GitHub App verification failed. Check that the key belongs to the configured App and that OCC can reach GitHub."
            : oauthFailure(cause, "client registration");
      }
    } finally {
      secret.value = "";
      key.value = "";
      pending = false;
      fields.disabled = uncertain;
      register.disabled = uncertain || (!signing && !github && !method.value);
      cancel.disabled = false;
      showSecret();
    }
  }
  async function submitDiscovery() {
    if (pending || uncertain || !validateFields(selection ? [name] : [scope, appId, key])) {
      return;
    }
    const verifying = !selection;
    const installations = selection?.selected() ?? [];
    if (!verifying && !validCount(installations.length)) {
      status.textContent =
        limit !== undefined
          ? `Select 1 to ${limit} active installations.`
          : "Select at least one active installation.";
      return;
    }
    if (Date.now() >= expires) {
      expired();
      return;
    }
    const request = new AbortController();
    previewRequest = request;
    const namespaceId = scope.value === installation ? undefined : scope.value;
    const identity = { appId: appId.value, ...(namespaceId && { namespaceId }) };
    pending = fields.disabled = register.disabled = true;
    cancel.disabled = !verifying;
    status.textContent = verifying
      ? "Verifying the App and listing installations…"
      : "Registering the selected installations…";
    try {
      const privateKey = await readPrivateKey(key);
      if (!dialog.open || request.signal.aborted || !context.isCurrent()) {
        return;
      }
      if (!privateKey) {
        resetReview();
        status.textContent = key.validationMessage || "Choose the key file again.";
        return;
      }
      if (verifying) {
        const app = (await context.request("/credential-clients/github-app/preview", {
          method: "POST",
          installationAdministration: "required",
          expectedStatus: 200,
          signal: request.signal,
          body: { ...identity, privateKey },
        })) as GitHubAppDiscovery;
        if (!dialog.open || !context.isCurrent() || request.signal.aborted) {
          return;
        }
        name.value = app.appName;
        appId.disabled = scope.disabled = key.disabled = true;
        selection = installationChoices(app.installations);
        selection.list.addEventListener("change", updateRegistration);
        review.replaceChildren(
          element(
            "p",
            {},
            element("strong", {}, app.appName),
            " · App " + app.appId + " · " + scope.selectedOptions[0]!.textContent,
          ),
          element(
            "p",
            {},
            app.installations.length
              ? "Choose the GitHub installations this Client can use. Saving stores the key. Agents still need repository access."
              : "No installations found. Install the App on a GitHub account, then verify it again.",
          ),
          limit !== undefined
            ? `Select up to ${limit} installations. You cannot add token URLs to this Client after registration.`
            : "",
          selection.list,
          button(
            "Start over",
            () => {
              resetReview();
              status.textContent = "";
              appId.focus();
            },
            { tone: "link" },
          ),
        );
        showReview(true);
        status.textContent = "";
        heading.focus();
        return;
      }
      // From here a lost reply may mean Save succeeded. Never replay a key automatically.
      previewRequest = undefined;
      clearFile();
      const registrationId = crypto.randomUUID();
      const displayName = name.value.trim();
      try {
        created = (await context.request("/credential-clients", {
          method: "POST",
          installationAdministration: "required",
          expectedStatus: 201,
          body: {
            ...identity,
            kind: "github-app",
            displayName,
            registrationId,
            installations,
            privateKey,
          },
        })) as CredentialClient;
      } catch (cause) {
        const code = requestFailure(cause).status;
        if (code !== undefined && code < 500 && code !== 408) {
          throw cause;
        }
        uncertain = true;
        const clients = (await context.request("/credential-clients", {
          installationAdministration: "required",
          expectedStatus: 200,
        })) as CredentialClient[];
        created = clients.find(
          (item) => item.kind === "github-app" && item.registrationId === registrationId,
        );
        if (!created) {
          throw cause;
        }
      }
      dialog.close();
    } catch (cause) {
      if (!dialog.open || request.signal.aborted || !context.isCurrent()) {
        return;
      }
      resetReview();
      const failure = requestFailure(cause);
      status.textContent = uncertain
        ? "Registration could not be confirmed. Close this dialog and check Credential clients before trying again. A pending registration can still complete."
        : failure.serverMessage ||
          (verifying
            ? "Could not verify the App or list every installation. Check your access, App ID and key, then choose the file again."
            : oauthFailure(cause, "client registration"));
    } finally {
      if (!request.signal.aborted || !previewRequest) {
        pending = false;
        cancel.disabled = false;
        fields.disabled = uncertain;
        updateRegistration();
      }
    }
  }
  form.append(fields, status);
  dialog.append(
    element("header", { className: "dialog-header" }, heading),
    element("div", { className: "dialog-body" }, form),
    element("div", { className: "dialog-actions" }, cancel, register),
  );
  dialog.addEventListener("cancel", (event) => {
    if (pending && cancel.disabled) {
      event.preventDefault();
    }
  });
  dialog.addEventListener(
    "close",
    () => {
      secret.value = "";
      clearFile();
      dialog.remove();
      if (context.isCurrent() && (created || uncertain)) {
        options.onRegistration(created);
      }
    },
    { once: true },
  );
  options.parent.append(dialog);
  dialog.showModal();
  (kind ?? name).focus();
}
