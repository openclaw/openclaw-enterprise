import type {
  AgentPluginCredentialSlot,
  ConnectionTemplate,
  OAuthClient,
} from "@openclaw-enterprise/contracts";
import { openConnectionTemplateEditor } from "../connection-templates.mjs";
import { pluginTemplateExamples, templateServers } from "../mcp-template-editor.mjs";
import type { TemplateDraft } from "../connection-template-draft.mjs";
import { requestFailure } from "../api-client.mjs";
import {
  authorizeInNewTab,
  isBrowserOAuthTemplate,
  consentFailureMessage,
  consentSetupProblem,
  scopeChoices,
  type ConsentStart,
  type OAuthTemplate,
} from "../credential-consent.mjs";
import { button, dismissOnBackdrop, element, field, mayReturnFocus } from "../dom.mjs";
import { connectionTemplatesPage } from "../navigation.mjs";
import { namespacePath } from "./list.mjs";
import type { PluginDiscoveryContext } from "./plugin-discovery.mjs";

export type PluginAccountSlot = AgentPluginCredentialSlot;

function compatibleTemplate(
  slot: PluginAccountSlot,
  template: ConnectionTemplate,
): template is OAuthTemplate {
  if (!isBrowserOAuthTemplate(template)) {
    return false;
  }
  const version = template.current;
  if (slot.recipient?.mode === "manual") {
    // OCC matches the current Template against the slot’s credentialed requests.
    return version.oauthMetadata.setup === "manual";
  }
  if (slot.serverUrl) {
    return (
      version.oauthMetadata.setup === "mcp_discovery" &&
      templateServers(version).some((server) => server.serverUrl === slot.serverUrl) &&
      (!slot.issuers?.length || slot.issuers.includes(version.oauthMetadata.issuer))
    );
  }
  if (!slot.issuers?.includes(version.oauthMetadata.issuer)) {
    return false;
  }
  const recipient = slot.recipient;
  if (recipient?.mode === "mcp_discovery") {
    return (
      version.oauthMetadata.setup === "mcp_discovery" &&
      templateServers(version).some(
        (server) =>
          server.serverUrl === recipient.serverUrl && server.resource === recipient.resource,
      )
    );
  }
  return true;
}

export interface SlotConnection {
  readonly grantOnCreate?: boolean;
  feedback?(slot: PluginAccountSlot): { message: string; retry?: boolean } | undefined;
  report(slot: PluginAccountSlot, message: string, retry?: boolean): void;
  clearPendingFeedback?(): void;
  unavailable?(slot: PluginAccountSlot): string | undefined;
  refreshSlot(
    slot: PluginAccountSlot,
    isCurrent: () => boolean,
  ): Promise<PluginAccountSlot | undefined>;
  attach(
    slot: PluginAccountSlot,
    sourceId: string,
    stage: (sourceId: string) => boolean,
    isCurrent: () => boolean,
  ): Promise<string | undefined>;
}
const pendingConsents = new WeakMap<
  SlotConnection,
  { controller: AbortController; canStage: () => boolean; resetControl?: () => void }
>();

// A lost catalog invalidates the return to this draft, but the user can finish in the provider tab.
export function retirePluginConsent(connections: SlotConnection) {
  const pending = pendingConsents.get(connections);
  if (pending) {
    pendingConsents.delete(connections);
    connections.clearPendingFeedback?.();
    pending.resetControl?.();
  }
}

// Retire on the edit itself, even if the user later switches back to the original account.
export function retireChangedPluginConsent(connections: SlotConnection) {
  const pending = pendingConsents.get(connections);
  if (pending && !pending.canStage()) {
    retirePluginConsent(connections);
  }
}

export function pluginConnectionControl(
  context: PluginDiscoveryContext,
  slot: PluginAccountSlot,
  connections: SlotConnection,
  stage: (sourceId: string) => boolean,
  canStage: () => boolean = () => true,
) {
  if (slot.recipient?.mode !== "manual" && !slot.issuers?.length && !slot.serverUrl) {
    return null;
  }
  const feedback = connections.feedback?.(slot);
  const notice = element("p", { className: "hint", role: "status" }, feedback?.message ?? "");
  const root = element("div", { className: "stack" }, notice);
  let attempt: AbortController | undefined;
  const connectLabel = "Connect account";
  const open = button(feedback?.retry ? "Try again" : connectLabel, () => choose(), {
    size: "sm",
  });
  const createAllowed = context.installationAdmin === true;
  const server =
    slot.recipient?.mode === "mcp_discovery" ? slot.recipient.serverUrl : slot.serverUrl;
  const pluginExamples = pluginTemplateExamples(slot.pluginId, server);
  function createTemplate(example?: TemplateDraft, pickerDialog?: HTMLDialogElement) {
    if (context.installationAdmin !== true) {
      return;
    }
    const refresh = (id?: string) => {
      if (root.isConnected && context.isCurrent()) {
        pickerDialog?.close();
        choose(id);
      }
    };
    openConnectionTemplateEditor(context, {
      parent: pickerDialog ?? root,
      namespaces: [context.namespace ?? { id: context.namespaceId, name: context.namespaceId }],
      currentNamespace: context.namespaceId,
      modes: ["oauth"],
      examples: pluginExamples,
      example,
      ...(server && !example && { prefill: { mcpServerUrl: server } }),
      onSaved: (saved) => refresh(saved.id),
      onUnconfirmed: () => refresh(),
    });
  }
  const actions = element("div", { className: "plugin-connection-actions" }, open);
  if (createAllowed) {
    actions.append(
      button(
        "Create connection template",
        () => createTemplate(pluginExamples.length === 1 ? pluginExamples[0] : undefined),
        { size: "sm" },
      ),
    );
  }
  root.prepend(actions);

  const pending = pendingConsents.get(connections);
  if (pending && feedback?.retry && connections.clearPendingFeedback) {
    // Each redraw replaces this control. Reset the current one without detaching the dialog opener.
    pending.resetControl = () => {
      notice.textContent = "";
      open.textContent = connectLabel;
    };
  }
  function choose(createdId?: string) {
    pendingConsents.get(connections)?.controller.abort();
    retirePluginConsent(connections);
    attempt?.abort();
    attempt = undefined;
    const unavailable = connections.unavailable?.(slot);
    if (unavailable) {
      connections.report(slot, unavailable);
      return;
    }
    const dialog = element("dialog", {
      className: "dialog dialog--framed plugin-consent-dialog",
      "aria-label": "Connect an account",
    });
    const content = element("div", { className: "stack" });
    const status = element(
      "p",
      { className: "hint", role: "status" },
      "Loading compatible templates…",
    );
    const refresh = () =>
      button(
        "Refresh templates",
        () => {
          dialog.close();
          choose();
        },
        { size: "sm" },
      );
    const cancel = button("Cancel", () => dialog.close());
    const connect = button(
      connections.grantOnCreate ? "Connect account" : "Connect and attach",
      () => void start(),
      { tone: "primary" },
    );
    connect.disabled = true;
    let transferred = false;
    dialog.append(
      element(
        "div",
        { className: "dialog-header" },
        element("p", {}, slot.label),
        element("h2", {}, "Connect an account"),
      ),
      element("div", { className: "dialog-body" }, content, status),
      element("div", { className: "dialog-actions" }, cancel, connect),
    );
    dismissOnBackdrop(dialog);
    dialog.addEventListener(
      "close",
      () => {
        if (!transferred) {
          attempt?.abort();
        }
        const restore = mayReturnFocus(dialog);
        dialog.remove();
        if (restore && open.isConnected) {
          open.focus();
        }
      },
      { once: true },
    );
    root.append(dialog);
    dialog.showModal();
    let selected: OAuthTemplate | undefined;
    let selectedClient: OAuthClient | undefined;
    let selectedScopes: string[] | null | undefined;
    const filter =
      slot.recipient?.mode === "manual"
        ? "?" + new URLSearchParams({ pluginId: slot.pluginId, slotId: slot.id })
        : "";
    void context
      .request(`${namespacePath(context.namespaceId)}/connection-templates${filter}`, {
        readOnly: true,
      })
      .then(
        (answer) => {
          if (!dialog.open || !dialog.isConnected || !Array.isArray(answer)) {
            return;
          }
          const templates = (answer as ConnectionTemplate[]).filter(
            (template): template is OAuthTemplate => compatibleTemplate(slot, template),
          );
          content.replaceChildren();
          if (!templates.length && !createAllowed) {
            status.textContent =
              "No compatible OAuth template is available. Ask an Installation administrator to create one.";
            content.append(refresh());
            return;
          }
          const picker = element(
            "select",
            { "aria-label": `Connection template for ${slot.label}` },
            element("option", { value: "" }, "Choose a template"),
          );
          if (templates.length) {
            picker.append(
              element(
                "optgroup",
                { label: "Existing templates" },
                ...templates.map((template) =>
                  element(
                    "option",
                    { value: template.id },
                    template.displayName + (consentSetupProblem(template) ? " (setup needed)" : ""),
                  ),
                ),
              ),
            );
          }
          if (createAllowed) {
            picker.append(
              element(
                "optgroup",
                { label: "Create from plugin" },
                ...pluginExamples.map((draft, i) =>
                  element("option", { value: "example:" + i }, draft.displayName),
                ),
                element(
                  "option",
                  { value: "create" },
                  server ? "Discover from MCP" : "Create manually",
                ),
              ),
            );
          }
          const clientArea = element("div");
          const scopeArea = element("div");
          content.append(
            field({ label: "Connection template", control: picker }),
            clientArea,
            scopeArea,
          );
          let selectionNumber = 0;
          const updateConnect = () => {
            connect.disabled = !selectedClient || selectedScopes === null;
          };
          function showSetup(template: OAuthTemplate, problem?: string) {
            const admin = context.installationAdmin === true;
            status.textContent =
              problem ??
              (admin
                ? `No eligible OAuth client. Choose Register client on the ${template.displayName} row, then refresh here.`
                : "No eligible OAuth client. Ask an Installation administrator to register one for this issuer and token URL.");
            if (admin) {
              const settings = new URL(`/console/${connectionTemplatesPage}`, location.origin);
              settings.searchParams.set("namespace", context.namespaceId);
              if (problem) {
                settings.searchParams.set("edit", template.id);
              }
              const link = element(
                "a",
                { href: settings.href, target: "_blank", rel: "noopener noreferrer" },
                problem ? "Edit connection template" : "Open connection templates",
              );
              clientArea.append(element("p", {}, link));
            }
            clientArea.append(refresh());
          }
          async function select() {
            const number = ++selectionNumber;
            selected = templates.find((template) => template.id === picker.value);
            selectedClient = undefined;
            selectedScopes = undefined;
            clientArea.replaceChildren();
            scopeArea.replaceChildren();
            updateConnect();
            if (!selected) {
              status.textContent = "";
              return;
            }
            const template = selected;
            const problem = consentSetupProblem(template);
            if (problem) {
              showSetup(template, problem);
              return;
            }
            scopeArea.append(
              scopeChoices(
                template,
                (scopes) => {
                  selectedScopes = scopes;
                  updateConnect();
                },
                server,
              ),
            );
            status.textContent = "Loading eligible OAuth clients…";
            try {
              const clients = (await context.request(
                `${namespacePath(context.namespaceId)}/connections/oauth-clients?connectionTemplateId=${encodeURIComponent(template.id)}`,
                { readOnly: true },
              )) as OAuthClient[];
              if (!dialog.open || number !== selectionNumber) {
                return;
              }
              if (!Array.isArray(clients) || !clients.length) {
                showSetup(template);
                return;
              }
              const clientPicker = element(
                "select",
                { "aria-label": `OAuth client for ${slot.label}` },
                ...clients.map((client) =>
                  element("option", { value: client.id }, client.displayName),
                ),
              );
              clientPicker.value = clients[0]!.id;
              selectedClient = clients[0];
              clientPicker.addEventListener("change", () => {
                selectedClient = clients.find((client) => client.id === clientPicker.value);
                updateConnect();
              });
              clientArea.append(field({ label: "OAuth client", control: clientPicker }));
              status.textContent = "";
              updateConnect();
            } catch (cause) {
              if (dialog.open && number === selectionNumber) {
                status.textContent = connectionError(cause);
              }
            }
          }
          picker.addEventListener("change", () => {
            const value = picker.value;
            if (value === "create" || value.startsWith("example:")) {
              picker.value = selected?.id ?? "";
              const draft =
                value === "create"
                  ? undefined
                  : pluginExamples[Number(value.slice("example:".length))];
              createTemplate(draft, dialog);
              return;
            }
            void select();
          });
          const initial = createdId
            ? templates.find((template) => template.id === createdId)
            : templates.length === 1
              ? templates[0]
              : undefined;
          if (initial) {
            picker.value = initial.id;
            void select();
          } else {
            status.textContent = createdId
              ? "Template saved, but it does not match this plugin. Review the template settings."
              : templates.length
                ? ""
                : "No compatible templates yet. Choose a creation option above.";
            if (!templates.length) {
              content.append(refresh());
            }
          }
          picker.focus();
        },
        (cause) => {
          status.textContent = connectionError(cause);
        },
      );
    async function start() {
      if (
        !dialog.isConnected ||
        !selected ||
        !selectedClient ||
        connect.disabled ||
        selectedScopes === null
      ) {
        return;
      }
      attempt?.abort();
      attempt = new AbortController();
      const active = attempt;
      pendingConsents.set(connections, { controller: active, canStage });
      // The form survives a picker redraw, but Start over replaces it within the same view.
      const form = connect.form;
      const isCurrent = () =>
        pendingConsents.get(connections)?.controller === active &&
        canStage() &&
        !active.signal.aborted &&
        context.isCurrent() &&
        (!form || form.isConnected);
      connect.disabled = true;
      let accountSaved = false;
      try {
        const result = await authorizeInNewTab(
          () =>
            context.request(`${namespacePath(context.namespaceId)}/connections`, {
              method: "POST",
              signal: active.signal,
              body: {
                connectionTemplateId: selected!.id,
                expectedTemplateVersion: selected!.current.version,
                oauthClientId: selectedClient!.id,
                ...(selectedScopes === undefined ? {} : { selectedScopes }),
              },
            }) as Promise<ConsentStart>,
          active.signal,
          () => {
            transferred = true;
            dialog.close();
            if (!isCurrent()) {
              return;
            }
            connections.report(
              slot,
              "Finish sign-in in the new tab. If you closed it, try again.",
              true,
            );
          },
        );
        if (!isCurrent()) {
          return;
        }
        if (result.outcome === "failed") {
          connections.report(
            slot,
            consentFailureMessage(result.reason) ||
              "Authorization did not finish. Try again to connect the account.",
            true,
          );
          return;
        }
        accountSaved = true;
        const freshSlot = await connections.refreshSlot(slot, isCurrent);
        if (!isCurrent()) {
          return;
        }
        if (!freshSlot?.sources.some((source) => source.id === result.sourceId)) {
          connections.report(
            slot,
            "The account was saved but is not available for this plugin slot. Refresh the editor and check the account.",
          );
          return;
        }
        const message = await connections.attach(freshSlot, result.sourceId, stage, isCurrent);
        // A saved Agent attachment can already have sent its PATCH. Always report that outcome.
        if (message !== undefined && (!connections.grantOnCreate || isCurrent())) {
          connections.report(slot, message);
        }
      } catch (cause) {
        if (isCurrent()) {
          if (accountSaved) {
            connections.report(
              slot,
              "The account was saved, but OCE could not confirm this plugin slot. Refresh the editor and check the existing account before attaching it.",
            );
          } else if (dialog.open) {
            status.textContent = connectionError(cause);
            if (requestFailure(cause).status === 409) {
              content.replaceChildren(refresh());
              connect.remove();
            } else {
              connect.textContent = "Try again";
            }
          } else {
            connections.report(slot, connectionError(cause), true);
          }
        }
      } finally {
        if (attempt === active) {
          attempt = undefined;
          connect.disabled = false;
        }
        if (pendingConsents.get(connections)?.controller === active) {
          pendingConsents.delete(connections);
        }
      }
    }
  }
  return root;
}

function connectionError(cause: unknown) {
  const failure = requestFailure(cause);
  if (failure.status === 401) {
    return "Your session expired. Sign in before connecting an account.";
  }
  if (failure.status === 403) {
    return "You need permission to create credentials in this Namespace to connect an account.";
  }
  if (failure.status === 409 && failure.code === "RESOURCE_CONFLICT") {
    return "Check the connection settings. Refresh the templates and try again.";
  }
  if (cause instanceof Error && !failure.status) {
    return cause.message;
  }
  return "Could not start or finish the connection. Check the connection template and try again.";
}
