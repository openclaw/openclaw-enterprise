import type { ConnectionTemplate, Namespace } from "@openclaw-enterprise/contracts";
import { requestFailure, responseFields } from "./api-client.mjs";
import {
  readCredentialSourceMetadata,
  type CredentialSourceSummary,
} from "./credential-source-metadata.mjs";
import { button, element, setUnavailable, statusBlock, validateFields } from "./dom.mjs";
import { createDeviceLogin, type DeviceLogin } from "./agents/device-login.mjs";
import { templateChoiceLabel } from "./connection-templates.mjs";
import { isBrowserOAuthTemplate } from "./credential-consent.mjs";
import type { NamespacePageContext } from "./namespaces.mjs";
import type { ConsolePageContext } from "./page-context.mjs";
import {
  createFailure,
  createSourceDialog,
  createSourceForm,
  prepareOAuthSource,
  type SourceDialog,
} from "./credential-source-dialog.mjs";
import { createCredentialSourceActions } from "./credential-source-actions.mjs";

type Context = NamespacePageContext &
  Pick<ConsolePageContext, "drafts"> & {
    namespaceId: string;
    namespace: Pick<Namespace, "name" | "status"> | undefined;
    items: unknown;
    onInventoryAccessRefused(cause: unknown): void;
  };

type InventorySource =
  | CredentialSourceSummary
  | {
      id: string;
      name: string;
      type: string;
      state: "registering" | "ready" | "deleting";
      ownerCapability: "credential_proxy";
    };
const sourceTypeLabel = new Map<string, string>([
  ["static", "Static"],
  ["gcp-workload-identity", "Google workload identity"],
  ["oauth2-refresh-token", "OAuth refresh token"],
  ["github-app-installation", "GitHub App installation"],
]);
const sourceStateLabel: Record<InventorySource["state"], string> = {
  registering: "Registering",
  ready: "Ready",
  deleting: "Deleting",
};
const CONFLICT_RECOVERY = "source-create-conflict";
const DEVICE_LOGIN_RECOVERY = "source-device-login";

function sourceOrigin(source: InventorySource) {
  if ("ownerCapability" in source) {
    return "—";
  }
  if (source.repositoryToken) {
    return "GitHub repository token";
  }
  if (source.modelPreset) {
    return source.modelPreset === "openai" ? "OpenAI API key" : "Codex PAT";
  }
  if (source.oauthConsentKind === "builtin_codex") {
    return "Codex OAuth";
  }
  if (source.serviceAccountEmail) {
    return source.serviceAccountEmail;
  }
  if (source.connectionTemplateId) {
    return `Template: ${source.connectionTemplateId}`;
  }
  return source.type === "static" ? "Static credential" : "—";
}

function readInventorySource(value: unknown, namespaceId: string): InventorySource | null {
  const managed = readCredentialSourceMetadata(value, namespaceId);
  if (managed) {
    return managed;
  }
  const data = responseFields(value);
  const ref = responseFields(data.ref);
  if (
    data.ownerCapability !== "credential_proxy" ||
    typeof data.id !== "string" ||
    !data.id ||
    data.namespaceId !== namespaceId ||
    typeof data.name !== "string" ||
    !data.name ||
    typeof data.type !== "string" ||
    !data.type ||
    (data.state !== "registering" && data.state !== "ready" && data.state !== "deleting") ||
    ref.kind !== "credential_source" ||
    ref.id !== data.id ||
    ref.namespaceId !== namespaceId ||
    Object.keys(ref).length !== 3
  ) {
    return null;
  }
  return {
    id: data.id,
    name: data.name,
    type: data.type,
    state: data.state,
    ownerCapability: "credential_proxy",
  };
}

function sourceList(value: unknown, namespaceId: string) {
  if (!Array.isArray(value)) {
    throw new Error("Invalid Credential Source list");
  }
  const items: InventorySource[] = [];
  let unavailable = 0;
  for (const entry of value) {
    const summary = readInventorySource(entry, namespaceId);
    if (summary === null) {
      unavailable += 1;
    } else {
      items.push(summary);
    }
  }
  return { items, unavailable };
}

function usableTemplates(value: unknown, namespaceId: string): ConnectionTemplate[] {
  if (!Array.isArray(value)) {
    throw new Error("Invalid connection template list");
  }
  return value.flatMap((entry) => {
    const template = responseFields(entry);
    const current = responseFields(template.current);
    if (!["static", "oauth", "gcp-workload-identity"].includes(String(current.mode))) {
      return [];
    }
    if (
      typeof template.id !== "string" ||
      !template.id ||
      typeof template.displayName !== "string" ||
      !template.displayName ||
      (template.namespaceId !== undefined && template.namespaceId !== namespaceId)
    ) {
      throw new Error("Invalid connection template metadata");
    }
    return [entry as ConnectionTemplate];
  });
}

export function renderCredentialSources(context: Context) {
  const path = `/namespaces/${encodeURIComponent(context.namespaceId)}/credential-sources`;
  const templatePath = `/namespaces/${encodeURIComponent(context.namespaceId)}/connection-templates`;
  const sources = sourceList(context.items, context.namespaceId);
  let dialog: HTMLDialogElement | null = null;
  let pending = false;
  let consentAttempt: AbortController | null = null;
  let device: ReturnType<typeof createDeviceLogin> | null = null;
  let deviceBusy = false;
  let deviceState = (context.drafts.get(DEVICE_LOGIN_RECOVERY) as DeviceLogin | undefined) ?? null;
  const captureDevice = () => deviceState ?? undefined;
  context.drafts.track(DEVICE_LOGIN_RECOVERY, captureDevice);
  let notice: HTMLElement | null = null;
  const list = element("div");
  const feedback = element("div", { role: "status", tabindex: "-1" });
  let deviceNotice: HTMLElement | null = null;
  function updateDeviceNotice() {
    deviceNotice?.remove();
    deviceNotice = null;
    if (!deviceState || deviceState.status === "ready") {
      return;
    }
    deviceNotice = statusBlock(
      "warning",
      "Codex sign-in pending",
      deviceState.status === "start_unconfirmed"
        ? "The sign-in start could not be confirmed. Ask an Installation administrator to investigate before starting another sign-in."
        : "Select Create Credential Source to resume or cancel the pending sign-in.",
    );
    feedback.append(deviceNotice);
  }
  const sourceActions = createCredentialSourceActions({
    context,
    onChanged: async (message) => {
      try {
        const inventory = sourceList(await context.request(path), context.namespaceId);
        sources.items = inventory.items;
        sources.unavailable = inventory.unavailable;
        renderList();
        feedback.replaceChildren(statusBlock("success", null, message));
        feedback.focus();
      } catch (cause) {
        const { status } = requestFailure(cause);
        if (status === 401) {
          context.onExpired();
        } else if (status === 400 || status === 403 || status === 404) {
          context.onInventoryAccessRefused(cause);
        } else {
          feedback.replaceChildren(
            statusBlock(
              "warning",
              null,
              `${message} The inventory could not be refreshed. Select Refresh to check it.`,
            ),
          );
        }
      }
    },
  });
  updateDeviceNotice();
  const conflictName = context.drafts.get(CONFLICT_RECOVERY);
  if (typeof conflictName === "string") {
    if (sources.items.some((source) => source.name === conflictName)) {
      context.drafts.forget(CONFLICT_RECOVERY);
    } else {
      feedback.append(
        statusBlock(
          "warning",
          "Check the credential owner before retrying",
          `The Source "${conflictName}" is not in your readable inventory. The credential owner may already hold its value. Ask an operator to check the owner before trying again.`,
        ),
      );
    }
  }
  const create = button("Create Credential Source", () => void openCreate(), { tone: "primary" });
  const toolbar = element("div", { className: "collection-toolbar" }, create);
  if (context.namespace?.status !== "ready") {
    notice = element(
      "p",
      { className: "muted", id: "sources-not-ready" },
      "Credential Sources can be created after this Namespace is ready.",
    );
    setUnavailable(create, true, notice);
  }
  context.view.replaceChildren(
    element(
      "p",
      { className: "hint" },
      "Credential values are private. Agent access and deployment are separate steps.",
    ),
    toolbar,
    ...(notice ? [notice] : []),
    feedback,
    list,
  );
  context.holdWhileWriting({
    writing: () => pending || deviceBusy || sourceActions.writing(),
    held: () => {
      feedback.replaceChildren(
        statusBlock("info", null, "Wait for the current request to finish before leaving."),
      );
    },
    released: () => {
      closeDialog();
      sourceActions.close();
    },
  });

  function renderList() {
    const rows = sources.items;
    const actions = new Map(
      rows.flatMap((source) => {
        if ("ownerCapability" in source) {
          return [];
        }
        const controls = sourceActions.forSource(source);
        return controls ? [[source.id, controls] as const] : [];
      }),
    );
    if (!rows.length) {
      list.replaceChildren(
        element(
          "section",
          { className: "state-panel" },
          element(
            "h2",
            {},
            sources.unavailable ? "Source metadata unavailable" : "No readable Credential Sources",
          ),
          element(
            "p",
            {},
            sources.unavailable
              ? "Returned Sources could not be shown because their public metadata was unsupported or incomplete."
              : "Credential Sources shared with you in this Namespace appear here.",
          ),
        ),
      );
    } else {
      list.replaceChildren(
        element(
          "section",
          { className: "resource-list oauth-catalog credential-source-catalog" },
          element(
            "h2",
            { className: "resource-list-header secret-list-heading" },
            "Credential Sources ",
            element("span", { className: "badge" }, String(rows.length)),
          ),
          element(
            "table",
            { className: "oauth-catalog-table", "aria-label": "Credential Sources" },
            element(
              "thead",
              {},
              element(
                "tr",
                {},
                ...[
                  "Name",
                  "Source ID",
                  "Type",
                  "Preset or Template",
                  "State",
                  ...(actions.size ? ["Actions"] : []),
                ].map((label) => element("th", { scope: "col" }, label)),
              ),
            ),
            element(
              "tbody",
              {},
              ...rows.map((source) =>
                element(
                  "tr",
                  {},
                  element("th", { scope: "row" }, source.name),
                  element(
                    "td",
                    { "data-label": "Source ID" },
                    element("code", { className: "resource-id" }, source.id),
                  ),
                  element(
                    "td",
                    { "data-label": "Type" },
                    sourceTypeLabel.get(source.type) ?? source.type,
                  ),
                  element("td", { "data-label": "Preset or Template" }, sourceOrigin(source)),
                  element(
                    "td",
                    {},
                    element(
                      "span",
                      { className: "badge" },
                      "reconnectRequired" in source && source.reconnectRequired
                        ? "Reconnect required"
                        : sourceStateLabel[source.state],
                    ),
                  ),
                  ...(actions.size
                    ? [
                        element(
                          "td",
                          { "data-label": "Actions" },
                          ...(actions.get(source.id) ? [actions.get(source.id)!] : []),
                        ),
                      ]
                    : []),
                ),
              ),
            ),
          ),
        ),
      );
      if (sources.unavailable) {
        list.append(
          element(
            "p",
            { className: "muted", role: "status" },
            "Some returned Sources could not be shown because their public metadata was unsupported or incomplete.",
          ),
        );
      }
    }
  }

  function closeDialog() {
    if (consentAttempt) {
      consentAttempt.abort();
      return;
    }
    if (pending || deviceBusy || !dialog) {
      return;
    }
    deviceState = device?.capture() ?? deviceState;
    device?.setActive(false);
    dialog.close();
  }

  async function openCreate() {
    if (create.getAttribute("aria-disabled") === "true" || dialog) {
      return;
    }
    const modal = createSourceDialog(
      context.view,
      `${context.namespace?.name ?? context.namespaceId} / Credentials`,
      closeDialog,
      () => {
        if (dialog === current) {
          dialog = null;
        }
        if (context.isCurrent()) {
          create.focus();
        }
      },
    );
    const { current, body } = modal;
    dialog = current;
    body.append(
      element("p", { role: "status" }, "Checking Source creation access and available templates…"),
    );
    try {
      const response = responseFields(await context.request(templatePath, { includeMeta: true }));
      const templates = usableTemplates(response.data, context.namespaceId);
      const repositoryTokenEnrollment =
        responseFields(response.meta).repositoryTokenEnrollment === true;
      if (dialog !== current || !current.open || !context.isCurrent()) {
        return;
      }
      renderForm(modal, templates, false, repositoryTokenEnrollment);
    } catch (cause) {
      if (dialog !== current || !current.open || !context.isCurrent()) {
        return;
      }
      const failure = requestFailure(cause);
      if (failure.status === 401) {
        context.onExpired();
        return;
      }
      if (failure.status !== 403) {
        renderForm(modal, [], true);
        return;
      }
      body.replaceChildren(
        statusBlock("danger", "Source creation unavailable", createFailure(cause)),
      );
      const denial = element(
        "p",
        { className: "muted", role: "status", id: "source-create-denied" },
        createFailure(cause),
      );
      toolbar.after(denial);
      setUnavailable(create, true, denial);
    }
  }

  async function refreshCreated(sourceId: string, description: string) {
    let listed = false;
    let refreshed = false;
    try {
      const inventory = sourceList(await context.request(path), context.namespaceId);
      sources.items = inventory.items;
      sources.unavailable = inventory.unavailable;
      listed = inventory.items.some((item) => item.id === sourceId);
      refreshed = true;
      renderList();
    } catch (cause) {
      const { status } = requestFailure(cause);
      if (status === 401) {
        context.onExpired();
        return;
      }
      if (status === 400 || status === 403 || status === 404) {
        context.onInventoryAccessRefused(cause);
        return;
      }
    }
    feedback.replaceChildren(statusBlock("success", "Credential Source created", description));
    if (!listed) {
      feedback.append(
        statusBlock(
          "warning",
          null,
          refreshed
            ? "The created Source is not in your readable inventory. Ask an administrator for exact Source read access before reusing it."
            : "The Source was created, but the readable inventory could not be refreshed. Select Refresh to check it.",
        ),
      );
    }
  }

  function renderForm(
    modal: SourceDialog,
    templates: ConnectionTemplate[],
    templateDiscoveryFailed = false,
    repositoryTokenEnrollment = false,
  ) {
    const { current, cancel } = modal;
    const { choice, form, submit, details, result, reset, showSourceFields } = createSourceForm(
      context,
      modal,
      {
        templates: templates.map((template) => ({
          id: template.id,
          displayName: templateChoiceLabel(template, templates, true),
        })),
        templateDiscoveryFailed,
        repositoryTokenEnrollment,
        onBusy(busy) {
          pending = busy;
        },
        onCreated: (source) =>
          refreshCreated(
            source.id,
            `${source.name} is ready. Agent access and deployment are separate steps.`,
          ),
        onBlocked(sourceName, cause) {
          const failure = requestFailure(cause);
          const denied = failure.status === 403;
          if (failure.status === 409) {
            const capture = () => sourceName;
            context.drafts.track(CONFLICT_RECOVERY, capture);
            context.drafts.unsavedWhen(CONFLICT_RECOVERY, () => false);
            context.drafts.record(CONFLICT_RECOVERY, capture);
          }

          const notice = element(
            "p",
            {
              className: "muted",
              role: "status",
              id: denied ? "source-create-denied" : "source-create-unknown",
            },
            denied
              ? createFailure(cause)
              : "Refresh Credential Sources to check the inventory before creating another Source.",
          );
          toolbar.after(notice);
          setUnavailable(create, true, notice);
        },
      },
    );
    let submitSelection: (() => Promise<void>) | undefined;
    const selectedTemplate = () =>
      templates.find((template) => `template:${template.id}` === choice.value);
    function renderCodexLogin() {
      const hint =
        "This sign-in needs Agent create and Credential Source create in this Namespace.";
      const control = createDeviceLogin({
        context,
        initial: deviceState,
        hint,
        onStateChange(login, busy) {
          deviceState = login;
          updateDeviceNotice();
          deviceBusy = busy;
          choice.disabled = busy || (login !== null && login.status !== "start_unconfirmed");
          cancel.disabled = busy;
          context.drafts.record(DEVICE_LOGIN_RECOVERY, captureDevice);
        },
        onChange(source) {
          if (source && !pending) {
            pending = true;
            void refreshCreated(
              source.id,
              "Codex OAuth sign-in completed. Agent access and deployment are separate steps.",
            ).finally(() => {
              pending = false;
              control.setActive(false);
              if (device === control) {
                device = null;
              }
              deviceState = null;
              context.drafts.record(DEVICE_LOGIN_RECOVERY, captureDevice);
              closeDialog();
            });
          }
        },
      });
      device = control;
      details.append(device.section);
    }

    function selectionChanged() {
      reset();
      submitSelection = undefined;
      device?.setActive(false);
      device = null;
      details.replaceChildren();
      result.replaceChildren();
      submit.hidden = !choice.value || choice.value === "builtin:codex-oauth";
      submit.textContent = "Create Source";
      const template = selectedTemplate();
      if (!choice.value) {
        return;
      }
      if (choice.value === "builtin:codex-oauth") {
        renderCodexLogin();
        return;
      }
      const mode = template?.current.mode ?? "static";
      if (mode === "static" || mode === "gcp-workload-identity") {
        submitSelection = showSourceFields(mode, template?.id);
        return;
      }
      if (!template || !isBrowserOAuthTemplate(template)) {
        return;
      }
      submitSelection = prepareOAuthSource(context, template, {
        details,
        submit,
        result,
        onPending(active) {
          // Release the form only after the cancelled attempt has settled.
          if (consentAttempt?.signal.aborted && current.open) {
            modal.close();
          }
          consentAttempt = active;
          pending = !!active;
          choice.disabled = pending;
        },
        async onConnected(sourceId) {
          await refreshCreated(
            sourceId,
            "Sign-in completed and the Credential Source was created.",
          );
          modal.close();
        },
      });
    }
    choice.addEventListener("change", selectionChanged);
    if (deviceState) {
      choice.value = "builtin:codex-oauth";
      selectionChanged();
    }
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (pending || submit.disabled || dialog !== current || !validateFields([choice])) {
        return;
      }
      await submitSelection?.();
    });
  }

  renderList();
}
