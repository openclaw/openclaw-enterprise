import type {
  CredentialClient,
  GitHubAppClient,
  GitHubAppRegistration,
  Namespace,
  OAuthClient,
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
  sameTokenUrls,
} from "./oauth-client-registration.mjs";

type Context = Pick<ConsolePageContext, "request" | "isCurrent">;

const clientTypes: Record<CredentialClient["kind"], string> = {
  oauth2: "OAuth 2.0",
  "github-app": "GitHub App",
  "oauth2-client-credentials": "OAuth 2.0 (inference only)",
};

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
    scopes: meta.githubAppScopes ?? [],
  };
}

function issuerDetails(client: CredentialClient) {
  const github = client.kind === "github-app";
  const identity = github ? client.appId : client.issuer;
  const profile =
    client.kind === "oauth2-client-credentials"
      ? element("div", {}, "Issuer profile · ", client.issuerProfile)
      : null;
  if (!client.allowedTokenUrls.length) {
    return element(
      "div",
      {},
      identity,
      profile,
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
    profile,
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
            (github && (!!item.installations || item.allowedTokenUrls.length > 0)) ||
            (item.kind === "oauth2" &&
              item.allowedTokenUrls.length > 0 &&
              item.tokenEndpointAuthMethod !== "none")
          ) {
            actions.push(rotationButton(item));
          }
          actions.push(
            oauthDeleteButton(context, "credential client", item, scope, refresh, create),
          );
          return {
            name: item.displayName,
            details: [
              clientTypes[item.kind],
              issuerDetails(item),
              scope,
              github ? "Signing key" : element("code", {}, item.tokenEndpointAuthMethod),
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
      onClose(client) {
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

  function rotationButton(client: GitHubAppClient | OAuthClient) {
    return button("Rotate", () => rotate(client), {
      size: "sm",
      "aria-label": "Rotate " + client.displayName,
    });
  }

  function rotate(client: GitHubAppClient | OAuthClient) {
    const github = client.kind === "github-app";
    const title = github ? "Rotate GitHub App key" : "Rotate OAuth client secret";
    const dialog = element("dialog", {
      className: "dialog dialog--framed",
      "aria-label": title,
    });
    const form = element("form", { id: "credential-client-rotation", novalidate: "" });
    const status = element("p", { className: "hint", role: "status" });
    const value = github
      ? privateKeyFile("client-rotation-private-key")
      : element("input", { type: "password", required: true, autocomplete: "new-password" });
    const valueField = field({
      label: github ? "New private key file" : "New client secret",
      control: value,
      help: github
        ? "OCC verifies the replacement key with GitHub. New tokens use the key without a restart."
        : "Subsequent OAuth exchanges use the replacement secret.",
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
        const privateKey = github ? await readPrivateKey(value) : undefined;
        if (github && privateKey === undefined) {
          return;
        }
        value.disabled = true;
        status.textContent = "Rotating…";
        const result = (await context.request(
          "/credential-clients/" + encodeURIComponent(client.id) + "/rotate",
          {
            method: "POST",
            installationAdministration: "required",
            body: github
              ? { kind: "github-app", privateKey }
              : { kind: "oauth2", clientSecret: value.value },
          },
        )) as CredentialClient;
        if (!dialog.open || !context.isCurrent()) {
          return;
        }
        if (
          result.id !== client.id ||
          result.kind !== client.kind ||
          result.displayName !== client.displayName ||
          result.namespaceId !== client.namespaceId ||
          (client.kind === "github-app" &&
            (result.kind !== "github-app" ||
              result.appId !== client.appId ||
              !sameTokenUrls(result.allowedTokenUrls, client.allowedTokenUrls))) ||
          (client.kind === "oauth2" &&
            (result.kind !== "oauth2" ||
              result.issuer !== client.issuer ||
              !sameTokenUrls(result.allowedTokenUrls, client.allowedTokenUrls) ||
              result.clientId !== client.clientId ||
              result.tokenEndpointAuthMethod !== client.tokenEndpointAuthMethod))
        ) {
          throw Error("Unconfirmed client rotation");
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
