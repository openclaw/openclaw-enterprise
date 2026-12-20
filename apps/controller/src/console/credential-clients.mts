import type {
  CredentialClient,
  GitHubAppRegistration,
  Namespace,
} from "@openclaw-enterprise/contracts";
import { refusedAsNonAdministrator, requestFailure } from "./api-client.mjs";
import { button, element, field, validateFields } from "./dom.mjs";
import { oauthCatalog } from "./oauth-catalog.mjs";
import { oauthDeleteButton } from "./oauth-deletion.mjs";
import { openGitHubAccess, type GitHubDiscovery } from "./github-app-access.mjs";
import type { ConsolePageContext } from "./page-context.mjs";
import {
  availabilityLabel,
  availableInNamespace,
  oauthFailure,
  openCredentialClientRegistration,
  privateKeyFile,
  readPrivateKey,
} from "./oauth-client-registration.mjs";

type Context = Pick<ConsolePageContext, "request" | "isCurrent">;

export async function loadCredentialClients(context: Pick<ConsolePageContext, "request">) {
  const { data, meta } = (await context.request("/credential-clients", {
    installationAdministration: "required",
    expectedStatus: 200,
    includeMeta: true,
  })) as {
    data: CredentialClient[];
    meta: {
      githubAppRegistration?: GitHubAppRegistration;
      githubDiscovery?: GitHubDiscovery;
      jwtBearerScopes?: ("namespace" | "installation")[];
      githubAppScopes?: ("namespace" | "installation")[];
    };
  };
  if (!Array.isArray(data)) {
    throw new Error("Invalid Client catalog response.");
  }
  return {
    clients: data,
    githubApp: meta.githubAppRegistration,
    githubDiscovery: meta.githubDiscovery,
    jwtBearerScopes: meta.jwtBearerScopes ?? [],
    scopes: meta.githubAppScopes ?? [],
  };
}

function issuerDetails(client: CredentialClient) {
  if (client.kind === "oauth2-signing") {
    return element(
      "div",
      {},
      client.issuer,
      element(
        "details",
        {},
        element("summary", {}, "Template version " + client.connectionTemplateVersion),
        element("div", { className: "resource-id" }, client.connectionTemplateId),
        client.subject ? element("div", {}, "Subject: " + client.subject) : null,
        client.keyId ? element("div", {}, "Key ID: " + client.keyId) : null,
      ),
    );
  }
  const github = client.kind === "github-app";
  const identity = github ? client.appId : client.issuer;
  if (!client.allowedTokenUrls.length) {
    return element(
      "div",
      {},
      identity,
      element(
        "p",
        { className: "hint" },
        github && client.installations
          ? "No GitHub installations approved. Review installations to grant access."
          : github
            ? "Register a new client for the configured GitHub installation before deploying."
            : "This client has no allowed token URLs. Retire dependent Sources, delete this client and register it again to connect or renew accounts.",
      ),
    );
  }
  const urls = element(
    "details",
    {},
    element(
      "summary",
      {},
      `${github ? "Allowed installation token URLs" : "Allowed token URLs"} (${client.allowedTokenUrls.length})`,
    ),
    ...client.allowedTokenUrls.map((url) => element("div", {}, url)),
  );
  return element(
    "div",
    {},
    identity,
    github && client.installations
      ? element(
          "div",
          {},
          client.installations.map((item) => item.accountLogin).join(", ") ||
            "No approved installations",
        )
      : null,
    urls,
  );
}

export function renderCredentialClients(
  context: Context,
  namespaces: readonly Namespace[],
  currentNamespace: string | null,
) {
  const create = button("Register client", () => edit(), { tone: "primary", size: "sm" });
  const { section, list, notice, showRows } = oauthCatalog("Credential clients", create, "Client", [
    "Type",
    "Issuer or App ID",
    "Availability",
    "Authentication",
  ]);
  section.classList.add("credential-client-catalog");
  let catalog: Awaited<ReturnType<typeof loadCredentialClients>>;
  async function refresh(message?: string) {
    create.disabled = true;
    list.replaceChildren();
    notice.textContent = "Loading credential clients…";
    try {
      const loaded = await loadCredentialClients(context);
      if (!context.isCurrent()) {
        return;
      }
      catalog = loaded;
      const visible = catalog.clients.filter((item) =>
        availableInNamespace(item, currentNamespace),
      );
      showRows(
        visible.map((item) => {
          const scope = availabilityLabel(item, namespaces);
          const github = item.kind === "github-app";
          const actions = [];
          if (github && item.installations) {
            actions.push(
              button(
                "Manage repositories",
                () =>
                  openGitHubAccess(
                    context,
                    section,
                    item,
                    namespaces,
                    catalog.githubDiscovery,
                    () => void refresh(),
                  ),
                {
                  size: "sm",
                  "aria-label": "Manage repositories for " + item.displayName,
                },
              ),
            );
          }
          if (
            item.kind === "oauth2-signing" ||
            (github && !!item.installations) ||
            (item.allowedTokenUrls.length > 0 &&
              (github || item.tokenEndpointAuthMethod !== "none"))
          ) {
            actions.push(rotationButton(item));
          }
          actions.push(
            oauthDeleteButton(context, "credential client", item, scope, refresh, create),
          );
          return {
            name: item.displayName,
            details: [
              { "github-app": "GitHub App", oauth2: "OAuth 2.0", "oauth2-signing": "JWT Bearer" }[
                item.kind
              ],
              issuerDetails(item),
              scope,
              item.kind === "oauth2"
                ? element("code", {}, item.tokenEndpointAuthMethod)
                : "Signing key",
            ],
            actions,
          };
        }),
      );
      notice.textContent =
        message ??
        (visible.length ? "" : "No credential clients are available for this selection.");
      create.disabled = false;
    } catch (cause) {
      if (!context.isCurrent()) {
        return;
      }
      if (refusedAsNonAdministrator(cause)) {
        section.remove();
        return;
      }
      notice.textContent = oauthFailure(cause, "the credential client list");
      list.append(button("Reload clients", () => void refresh(), { size: "sm" }));
    }
  }

  function edit() {
    const { githubApp, githubDiscovery, scopes } = catalog;
    openCredentialClientRegistration(context, {
      parent: section,
      namespaces,
      ...(githubApp && { githubApp }),
      ...(githubDiscovery && { githubDiscovery }),
      githubAppScopes: scopes,
      currentNamespace,
      onRegistration(client) {
        void refresh(client ? "Registered " + client.displayName + "." : undefined);
        if (client?.kind === "github-app" && client.installations) {
          openGitHubAccess(
            context,
            section,
            client,
            namespaces,
            githubDiscovery,
            () => void refresh(),
            true,
          );
        }
      },
    });
  }

  function rotationButton(client: CredentialClient) {
    return button("Rotate", () => rotate(client), {
      size: "sm",
      "aria-label": "Rotate " + client.displayName,
    });
  }

  function rotate(client: CredentialClient) {
    const signing = client.kind !== "oauth2";
    const title = {
      "github-app": "Rotate GitHub App key",
      "oauth2-signing": "Rotate JWT Bearer key",
      oauth2: "Rotate OAuth client secret",
    }[client.kind];
    const dialog = element("dialog", {
      className: "dialog dialog--framed",
      "aria-label": title,
    });
    const form = element("form", { id: "credential-client-rotation", novalidate: "" });
    const status = element("p", { className: "hint", role: "status" });
    const value = signing
      ? privateKeyFile("client-rotation-private-key")
      : element("input", { type: "password", required: true, autocomplete: "new-password" });
    const valueField = field({
      label: signing ? "New private key file" : "New client secret",
      control: value,
      help: {
        "github-app":
          "OCC verifies the replacement key with GitHub. New tokens use the key without a restart.",
        "oauth2-signing":
          "TokenService verifies the replacement key at the approved token URL. To change the key ID, register a new client.",
        oauth2: "Subsequent OAuth exchanges use the replacement secret.",
      }[client.kind],
    });
    const cancel = button("Cancel", () => dialog.close());
    const confirm = button("Rotate", () => undefined, {
      tone: "primary",
      type: "submit",
      form: form.id,
    });
    let pending = false;
    let uncertain = false;
    let message: string | undefined;
    form.append(
      element("p", {}, client.displayName),
      element("p", { className: "resource-id" }, client.id),
      valueField,
      status,
    );
    dialog.append(
      element("header", { className: "dialog-header" }, element("h2", {}, title)),
      element("div", { className: "dialog-body" }, form),
      element("div", { className: "dialog-actions" }, cancel, confirm),
    );
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void submit();
    });
    dialog.addEventListener("cancel", (event) => {
      if (pending) {
        event.preventDefault();
      }
    });
    dialog.addEventListener(
      "close",
      () => {
        value.value = "";
        dialog.remove();
        if ((message || uncertain) && context.isCurrent()) {
          void refresh(message);
        }
      },
      { once: true },
    );
    section.append(dialog);
    dialog.showModal();
    value.focus();

    async function submit() {
      if (pending || uncertain || !validateFields([value])) {
        return;
      }
      pending = true;
      cancel.disabled = confirm.disabled = true;
      try {
        const privateKey = signing ? await readPrivateKey(value) : undefined;
        if (signing && privateKey === undefined) {
          return;
        }
        value.disabled = true;
        status.textContent = "Rotating…";
        await context.request("/credential-clients/" + encodeURIComponent(client.id) + "/rotate", {
          method: "POST",
          expectedStatus: 200,
          installationAdministration: "required",
          body: signing
            ? { kind: client.kind, privateKey }
            : { kind: "oauth2", clientSecret: value.value },
        });
        if (!dialog.open || !context.isCurrent()) {
          return;
        }
        message = "Rotated " + client.displayName + ".";
        dialog.close();
      } catch (cause) {
        const code = requestFailure(cause).status;
        uncertain = code === undefined || code >= 500 || code === 408;
        status.textContent = oauthFailure(cause, "client rotation");
      } finally {
        value.value = "";
        pending = false;
        value.disabled = confirm.disabled = uncertain;
        cancel.disabled = false;
      }
    }
  }
  void refresh();
  return section;
}
