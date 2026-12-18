import type {
  ConnectionTemplate,
  OAuthConnectionTemplateVersion,
} from "@openclaw-enterprise/contracts";
import { button, element, field, patchChildren } from "./dom.mjs";

export type OAuthTemplate = ConnectionTemplate & {
  readonly current: Readonly<OAuthConnectionTemplateVersion>;
};

export function isBrowserOAuthTemplate(template: ConnectionTemplate): template is OAuthTemplate {
  return template.current.grantType === "authorization_code";
}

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
  const method = {
    static: "API key",
    "gcp-workload-identity": "Google workload identity",
    manual: current.grantType === "jwt_bearer" ? "JWT Bearer" : "OAuth account",
    mcp_discovery: "MCP OAuth account",
  }[current.mode];
  const duplicate = others.some((t) => t.current.mode === current.mode);
  return `${displayName} · ${method}` + (duplicate ? " · " + id : "");
}

export function consentSetupProblem(template: OAuthTemplate) {
  if (!template.current.configured) {
    return "Ask an Installation administrator to review and save this template before signing in.";
  }
  if (!template.current.redirectUri) {
    return "Ask an Installation administrator to configure the public origin for OAuth callbacks.";
  }
  return undefined;
}

export type ConsentStart = { authorizationUrl: string; expiresAt: string };
export type ConsentResult =
  { outcome: "saved"; sourceId: string } | { outcome: "failed"; reason?: string };

const consentKey = "oce.pluginAccountConsent";
const consentStateKey = `${consentKey}.stateHash`;
const failures: Record<string, string> = {
  consent_denied: "Authorization was declined. Try again to connect the account.",
  session_required: "Sign in to OCE, then try connecting the account again.",
  invalid_session:
    "OCE could not verify this sign-in attempt. Try again from the same signed-in browser.",
  callback_mismatch:
    "The callback URL did not match this sign-in attempt. Ask an administrator to check the URL registered with the provider.",
  issuer_required:
    "The shared callback requires the provider to return its issuer in every response. Ask an administrator to check the template’s callback settings.",
  issuer_mismatch:
    "OCE could not match the provider’s issuer to this template. Ask an administrator to check the Issuer URL.",
  client_refused:
    "The provider rejected the OAuth client. Ask an administrator to check its registration.",
  exchange_refused:
    "The provider rejected the token exchange. Ask an administrator to check the OAuth client and token endpoint.",
  grant_scope_mismatch:
    "OCE could not accept the provider's granted scopes. Ask an administrator to check the callback audit.",
};

export function consentFailureMessage(reason: string | undefined): string | undefined {
  return reason ? failures[reason] : undefined;
}

/** Failure redirects may offer retry. Success is sent only by the verified callback response. */
export function finishConsentTab() {
  const url = new URL(location.href);
  const connection = url.searchParams.get("connection");
  if (connection !== "failed") {
    return false;
  }
  let name: string | null;
  try {
    name = sessionStorage.getItem(consentKey);
    sessionStorage.removeItem(consentKey);
    sessionStorage.removeItem(consentStateKey);
  } catch {
    return false;
  }
  if (!name) {
    return false;
  }
  const reason = url.searchParams.get("reason");
  const result: ConsentResult = {
    outcome: "failed",
    ...(reason && Object.hasOwn(failures, reason) ? { reason } : {}),
  };
  const channel = new BroadcastChannel(name);
  channel.postMessage(result);
  channel.close();
  document.body.replaceChildren(
    element(
      "p",
      { role: "status" },
      "Return to the original Console tab to check your connection.",
    ),
  );
  window.close();
  return true;
}

export async function authorizeInNewTab(
  begin: () => Promise<ConsentStart>,
  signal: AbortSignal,
  waiting: () => void,
): Promise<ConsentResult> {
  const tab = window.open("about:blank", "_blank");
  if (!tab) {
    throw new Error("Allow pop-ups for this Console, then try again.");
  }
  const name = `${consentKey}.${crypto.randomUUID()}`;
  const channel = new BroadcastChannel(name);
  const closeOnAbort = () => tab.close();
  signal.addEventListener("abort", closeOnAbort, { once: true });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    tab.opener = null;
    tab.sessionStorage.setItem(consentKey, name);
    tab.document.title = "Account sign-in";
    tab.document.body.textContent = "Opening your provider…";
    const start = await begin();
    const provider = new URL(start.authorizationUrl);
    const deadline = Date.parse(start.expiresAt);
    const state = provider.searchParams.get("state");
    if (
      provider.protocol !== "https:" ||
      provider.username ||
      provider.password ||
      !Number.isFinite(deadline) ||
      !state
    ) {
      throw new Error("The provider returned an invalid authorization URL or expiry.");
    }
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(state));
    tab.sessionStorage.setItem(
      consentStateKey,
      [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
    );
    if (signal.aborted || tab.closed) {
      throw new Error("Sign-in was closed. Try again to connect the account.");
    }
    return await new Promise<ConsentResult>((resolve, reject) => {
      channel.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (!data || typeof data !== "object") {
          return;
        }
        const result = data as Partial<ConsentResult>;
        if (
          result.outcome === "saved" &&
          typeof result.sourceId === "string" &&
          result.sourceId.length > 0
        ) {
          resolve({ outcome: "saved", sourceId: result.sourceId });
        } else if (result.outcome === "failed") {
          resolve({
            outcome: "failed",
            ...(typeof result.reason === "string" ? { reason: result.reason } : {}),
          });
        }
      };
      signal.addEventListener(
        "abort",
        () => reject(new Error("Sign-in was cancelled. Try again to connect the account.")),
        { once: true },
      );
      timeout = setTimeout(
        () => reject(new Error("Authorization expired. Try again to connect the account.")),
        Math.max(0, deadline - Date.now()),
      );
      tab.location.replace(provider.href);
      waiting();
    });
  } finally {
    signal.removeEventListener("abort", closeOnAbort);
    clearTimeout(timeout);
    channel.close();
    tab.close();
  }
}

export function scopeLabel(checkbox: HTMLInputElement, scope: string, required = false) {
  const split = scope.lastIndexOf("/") + 1;
  return element(
    "label",
    { className: "plugin-toggle" },
    checkbox,
    element(
      "span",
      {},
      scope.slice(0, split),
      split ? element("wbr") : null,
      scope.slice(split),
      required ? " (required)" : "",
    ),
  );
}

export function scopeChoices(
  template: OAuthTemplate,
  update: (selected: string[] | null | undefined) => void,
  requiredServer?: string,
) {
  const version = template.current;
  const unrestricted = version.scopes.length === 0;
  const offered = unrestricted
    ? (version.observed?.supportedScopes ?? version.observed?.requestedScopes ?? [])
    : version.scopes;
  const fixed = !version.mcp && !unrestricted;
  // The first server's challenge does not apply to the other resources.
  const servers = version.mcpServers;
  const active = servers?.find((server) => server.serverUrl === requiredServer);
  const required = new Set(servers ? active?.requestedScopes : version.observed?.requestedScopes);
  const incompatible =
    !unrestricted && [...required].some((scope) => !version.scopes.includes(scope));
  const scopes = [...new Set([...required, ...offered])];
  const fieldset = element(
    "fieldset",
    { className: "connection-template-fields stack" },
    element("legend", {}, "Permissions for this connection"),
  );
  if (servers) {
    fieldset.append(
      element(
        "p",
        { className: "hint" },
        active
          ? "Keep at least one scope for this server. Clear all scopes for other services you want to omit."
          : "OCE requests the checked scopes at sign-in. Clear all scopes for any service you want to omit.",
      ),
    );
  }
  const choices = scopes.map((scope) => {
    const checkbox = element("input", { type: "checkbox", value: scope });
    checkbox.checked = true;
    checkbox.disabled = fixed || required.has(scope);
    const label = scopeLabel(checkbox, scope, checkbox.disabled);
    const recipients = servers?.filter((server) => server.scopes.includes(scope));
    if (recipients && recipients.length > 1) {
      const description = element(
        "div",
        { id: "scope-recipients-" + crypto.randomUUID(), className: "field-help scope-recipients" },
        `Applies to ${recipients.length} MCP servers`,
        ...recipients.map(({ serverUrl }) => element("span", {}, " ", serverUrl)),
      );
      checkbox.setAttribute("aria-describedby", description.id);
      fieldset.append(element("div", {}, label, description));
    } else {
      fieldset.append(label);
    }
    return checkbox;
  });
  const toggle = button(
    "Unselect all",
    () => {
      const select = choices.some((choice) => !choice.disabled && !choice.checked);
      for (const choice of choices.filter((choice) => !choice.disabled)) {
        choice.checked = select;
      }
      change();
    },
    { size: "sm" },
  );
  if (choices.some((choice) => !choice.disabled)) {
    fieldset.insertBefore(
      element("div", { className: "form-actions" }, toggle),
      fieldset.children[1] ?? null,
    );
  }
  const extra = unrestricted
    ? element("input", { type: "text", spellcheck: "false", autocomplete: "off" })
    : undefined;
  if (extra) {
    fieldset.append(
      field({
        label: "Additional scopes",
        control: extra,
        help: "Separate scope names with spaces. Leave empty to use provider defaults.",
      }),
    );
    extra.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
      }
    });
  }
  if (incompatible) {
    fieldset.append(
      element(
        "p",
        { className: "hint" },
        "The server requires a scope this template does not allow. Ask an administrator to update the scope limit.",
      ),
    );
  }
  const notice = element("p", { className: "hint", role: "status", hidden: true });
  const selectedList = element("ul", {
    className: "mcp-token-recipients",
    "aria-label": "Selected MCP servers",
  });
  if (servers) {
    fieldset.append(
      element(
        "div",
        { className: "hint", "aria-live": "polite" },
        "Each selected MCP server can receive the same token with all granted scopes.",
        selectedList,
      ),
      notice,
    );
  }
  function change() {
    toggle.textContent = choices
      .filter((choice) => !choice.disabled)
      .every((choice) => choice.checked)
      ? "Unselect all"
      : "Select all";
    const selected = [
      ...new Set([
        ...choices.filter((choice) => choice.checked).map((choice) => choice.value),
        ...(extra?.value.trim().split(/\s+/).filter(Boolean) ?? []),
      ]),
    ];
    const invalid = selected.some(
      (scope) => scope.length > 512 || !/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(scope),
    );
    extra?.setCustomValidity(invalid ? "Enter valid OAuth scope names." : "");
    if (servers) {
      // An Agent needs a grant for the server it is attaching. Other services
      // participate only if the account owner selected one of their scopes.
      const recipients = servers.filter((server) =>
        server.scopes.some((scope) => selected.includes(scope)),
      );
      patchChildren(
        selectedList,
        recipients.map(({ serverUrl }) => element("li", {}, serverUrl)),
      );
      const missing = servers.find((server) =>
        recipients.includes(server)
          ? server.requestedScopes.some((scope) => !selected.includes(scope))
          : server === active,
      );
      notice.hidden = !missing;
      if (missing) {
        const needed = missing.requestedScopes.filter((scope) => !selected.includes(scope));
        notice.textContent = needed.length
          ? "Required for " + missing.serverUrl + ": " + needed.join(", ")
          : "Select at least one scope for " + missing.serverUrl + ".";
        update(null);
        return;
      }
    }
    update(
      fixed
        ? undefined
        : incompatible ||
            invalid ||
            (!unrestricted && selected.length === 0) ||
            [...required].some((scope) => !selected.includes(scope))
          ? null
          : selected,
    );
  }
  fieldset.addEventListener("input", change);
  change();
  return fieldset;
}
