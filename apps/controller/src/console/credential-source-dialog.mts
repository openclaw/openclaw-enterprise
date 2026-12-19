import type { ConnectionTemplate, OAuthClient } from "@openclaw-enterprise/contracts";
import {
  authorizeInNewTab,
  consentFailureMessage,
  consentSetupProblem,
  scopeChoices,
  type OAuthTemplate,
  type ConsentStart,
} from "./credential-consent.mjs";
import { loadCredentialClients } from "./credential-clients.mjs";
import { availableInNamespace } from "./oauth-client-registration.mjs";
import { namedDenial, requestFailure, responseFields } from "./api-client.mjs";
import {
  readCredentialSourceMetadata,
  type CredentialSourceSummary,
} from "./credential-source-metadata.mjs";
import {
  button,
  dismissOnBackdrop,
  element,
  field,
  isUnavailable,
  statusBlock,
  validateFields,
} from "./dom.mjs";
import { namespaceNameProblem, type NamespacePageContext } from "./namespaces.mjs";
import { credentialValueControl } from "./credential-value.mjs";

type Context = Pick<NamespacePageContext, "request" | "isCurrent" | "onExpired"> & {
  namespaceId: string;
};

export type SourceEnrollmentTemplate = Pick<ConnectionTemplate, "id" | "displayName" | "current">;
type RegistrationType = "static" | "gcp-workload-identity" | "oauth2-jwt-bearer";

type SourcePickerOptions = {
  anchor: HTMLSelectElement;
  preset?: "openai" | "codex-pat" | undefined;
  template?: SourceEnrollmentTemplate | undefined;
  initialName?: string | undefined;
  deliveryHint?: string | HTMLElement;
  isCurrent?(): boolean;
  beforeCreateKey?(): Promise<void>;
  onCreated(source: CredentialSourceSummary): void;
  onUnconfirmed(name: string): void;
  onBusy?(busy: boolean): void;
};

const CREATE_DENIED =
  "Creating a Credential Source needs Credential Source create in this Namespace. Ask an Installation administrator for access.";

export function createFailure(cause: unknown): string {
  const { status } = requestFailure(cause);
  if (status === 403) {
    return namedDenial(cause) ?? CREATE_DENIED;
  }
  if (status === 501) {
    return "The selected credential owner does not support this operation.";
  }
  if (status === 503) {
    return "A required dependency is unavailable and the request outcome is unknown. Close this dialog and select Refresh to check the Source inventory before submitting again.";
  }
  if (status === 429) {
    return "The request was rate limited. Try again later.";
  }
  if (status === 400 || status === 404) {
    return "The Source was refused. Check the name, value, and selected preset or Template.";
  }
  if (status === 409) {
    return "The request outcome is unknown. The credential owner may already hold the value. Close this dialog and select Refresh to check the Source inventory. If the Source is absent, ask an operator to check the credential owner before trying again.";
  }
  return "The request outcome is unknown. Close this dialog and select Refresh to check the Source inventory before submitting again.";
}

export function createSourceDialog(
  target: HTMLElement,
  caption: string,
  closeDialog: () => void,
  onClose: () => void,
) {
  const current = element("dialog", {
    className: "dialog dialog--framed secret-dialog",
    "aria-labelledby": "source-dialog-title",
  });
  const heading = element(
    "h2",
    { id: "source-dialog-title", tabindex: "-1" },
    "Create Credential Source",
  );
  const body = element("div", { className: "dialog-body" });
  const cancel = button("Cancel", closeDialog);
  const actions = element("div", { className: "dialog-actions" }, cancel);
  current.append(
    element("header", { className: "dialog-header" }, element("p", {}, caption), heading),
    body,
    actions,
  );
  current.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeDialog();
  });
  dismissOnBackdrop(current);
  current.addEventListener(
    "close",
    () => {
      for (const input of current.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
        "input, textarea",
      )) {
        input.value = "";
      }
      current.remove();
      onClose();
    },
    { once: true },
  );
  target.append(current);
  current.showModal();
  heading.focus();

  function close() {
    current.close();
    // A picker can reopen before the queued close event. Detach the old form
    // now so the next submit button targets its own form.
    current.remove();
  }

  return { current, heading, body, actions, cancel, close };
}

export type SourceDialog = ReturnType<typeof createSourceDialog>;

export function createSourceForm(
  context: Context,
  { current, heading, body, actions, cancel, close }: SourceDialog,
  options: {
    templates?: readonly { id: string; displayName: string }[];
    templateDiscoveryFailed?: boolean;
    picker?: SourcePickerOptions;
    onBusy(busy: boolean): void;
    onCreated(source: CredentialSourceSummary): void | Promise<void>;
    onBlocked(name: string, cause: unknown): void;
  },
) {
  const { picker, templates = [], templateDiscoveryFailed } = options;
  let pending = false;
  let submissionBlocked = false;
  const choice = element(
    "select",
    { id: "credential-source-choice", required: true },
    element("option", { value: "" }, "Choose a preset or Template"),
    element(
      "optgroup",
      { label: "Built-in presets" },
      element("option", { value: "model:openai" }, "OpenAI API key"),
      element("option", { value: "model:codex-pat" }, "Codex PAT"),
      element("option", { value: "builtin:codex-oauth" }, "Codex OAuth"),
      element("option", { value: "plain" }, "Static credential"),
    ),
    ...(templates.length
      ? [
          element(
            "optgroup",
            { label: "Connection Templates" },
            ...templates.map((template) =>
              element("option", { value: `template:${template.id}` }, template.displayName),
            ),
          ),
        ]
      : []),
  );
  const name = element("input", {
    id: "credential-source-name",
    required: true,
    autocomplete: "off",
    "data-trim": "",
  });
  if (picker) {
    if (picker.template) {
      choice.value = `template:${picker.template.id}`;
    } else {
      choice.value = picker.preset ? `model:${picker.preset}` : "plain";
    }
    choice.disabled = true;
    name.value = picker.initialName ?? "";
  }
  name.addEventListener("input", () => name.setCustomValidity(namespaceNameProblem(name.value)));
  const { value, reveal, multiline, reset } = credentialValueControl("credential-source-value");
  const valueField = field({
    label: "Credential value",
    control: value,
    className: "secret-value-field",
    help: multiline ? "Spaces kept; line breaks normalized." : "Enter a single-line value.",
  });
  value.before(reveal);
  const account = element("input", {
    id: "credential-source-service-account",
    type: "email",
    required: true,
    autocomplete: "off",
    placeholder: "vertex@project.iam.gserviceaccount.com",
  });
  const accountField = field({
    label: "Google service account email",
    control: account,
    help: "Only Installation administrators can create this Source. Grant the API workload identity access to impersonate this account.",
  });
  const valueHint = element(
    "p",
    { className: "hint" },
    picker
      ? "This Source stays in Credentials even if you cancel setup. You cannot read the value back."
      : "The value is write-only and cannot be read back.",
  );
  const fieldArea = element("div");
  const sourceFields = element(
    "div",
    { className: "stack" },
    field({ label: "Source name", control: name }),
    fieldArea,
    picker?.deliveryHint ? element("div", { className: "hint" }, picker.deliveryHint) : null,
    valueHint,
  );
  const details = element("div", { className: "stack" });
  const result = element("div", { role: "status" });
  const form = element(
    "form",
    { id: "credential-source-form", novalidate: "" },
    field({ label: "Preset or Connection Template", control: choice }),
    details,
  );
  const submit = element(
    "button",
    { type: "submit", form: form.id, className: "button button--primary" },
    "Create Source",
  );
  submit.hidden = true;
  actions.append(submit);
  body.replaceChildren(
    ...(templateDiscoveryFailed
      ? [
          statusBlock(
            "warning",
            "Templates unavailable",
            "Unable to discover Templates. You can still try a built-in preset; the API checks authorization and support.",
            [],
            { role: null },
          ),
        ]
      : []),
    form,
    result,
  );
  if (!picker && document.activeElement === heading) {
    choice.focus();
  }

  let signingClient: HTMLSelectElement | undefined;
  function updateSubmit(disabled = false) {
    submit.disabled =
      pending ||
      submissionBlocked ||
      disabled ||
      (signingClient !== undefined && !signingClient.value);
  }

  async function loadSigningClients(control: HTMLSelectElement, templateId: string) {
    const hint = element("p", { className: "hint", role: "status" }, "Loading signing clients…");
    fieldArea.replaceChildren(hint);
    try {
      const { clients } = await loadCredentialClients(context);
      if (!hint.isConnected || !active()) {
        return;
      }
      control.append(element("option", { value: "" }, "Choose a signing client"));
      const choices = clients.flatMap((client) => {
        if (
          client.kind !== "oauth2-signing" ||
          client.connectionTemplateId !== templateId ||
          !availableInNamespace(client, context.namespaceId)
        ) {
          return [];
        }
        const subject = client.subject ? " · Subject: " + client.subject : "";
        const label = `${client.displayName} · ${client.issuer}${subject} · Version ${client.connectionTemplateVersion}`;
        return [{ id: client.id, label }];
      });
      for (const { id, label } of choices) {
        const duplicate = choices.some((other) => other.id !== id && other.label === label);
        control.append(element("option", { value: id }, duplicate ? label + " · " + id : label));
      }
      if (!choices.length) {
        hint.textContent =
          "No signing client is available. In Connection templates, choose Register client on this JWT Bearer template.";
        return;
      }
      control.addEventListener("change", () => updateSubmit());
      fieldArea.replaceChildren(
        field({
          label: "Signing client",
          control,
          help: "TokenService uses the private key and template version approved at client registration.",
        }),
      );
    } catch (cause) {
      if (requestFailure(cause).status === 401) {
        context.onExpired();
      } else {
        hint.textContent = "Could not load signing clients. Close this dialog and try again.";
      }
    }
  }

  function showSourceFields(template?: SourceEnrollmentTemplate) {
    // Authorization-code templates open browser consent before reaching this form.
    const mode = template?.current.mode ?? "static";
    const type = mode === "oauth" ? "oauth2-jwt-bearer" : mode;
    signingClient = undefined;
    account.value = "";
    valueHint.hidden = type !== "static";
    details.append(sourceFields);
    if (template && type === "oauth2-jwt-bearer") {
      signingClient = element("select", { required: true });
      void loadSigningClients(signingClient, template.id);
    } else {
      fieldArea.replaceChildren(type === "static" ? valueField : accountField);
    }
    if (template) {
      details.append(
        element("p", { className: "hint" }, "This Source uses the selected Connection Template."),
      );
    }
    updateSubmit();
    return () => createSource(type, template?.id);
  }
  const active = () =>
    current.open &&
    context.isCurrent() &&
    (!picker || (picker.anchor.isConnected && picker.isCurrent?.() !== false));
  async function createSource(type: RegistrationType, templateId?: string) {
    const workloadIdentity = type === "gcp-workload-identity";
    const control = signingClient ?? (workloadIdentity ? account : value);
    if (
      pending ||
      submissionBlocked ||
      !active() ||
      (picker && (isUnavailable(picker.anchor) || picker.anchor.closest("[inert]")))
    ) {
      return;
    }
    const preset =
      choice.value === "model:openai"
        ? "openai"
        : choice.value === "model:codex-pat"
          ? "codex-pat"
          : undefined;
    if ((!preset && !templateId && choice.value !== "plain") || !validateFields([name, control])) {
      return;
    }
    const sourceName = name.value.trim();
    pending = true;
    options.onBusy(true);
    cancel.disabled = true;
    submit.disabled = true;
    name.disabled = true;
    choice.disabled = true;
    control.disabled = true;
    reveal.disabled = true;
    result.replaceChildren(element("p", {}, "Creating Source…"));
    let created = false;
    let submitted = false;
    try {
      // The Agent preflight plans a static key. Other enrollments are checked at Agent save.
      if (type === "static" && picker?.beforeCreateKey) {
        await picker.beforeCreateKey();
        if (!active()) {
          return;
        }
      }
      submitted = true;
      const request = context.request(
        `/namespaces/${encodeURIComponent(context.namespaceId)}/credential-sources`,
        {
          method: "POST",
          expectedStatus: 201,
          body: {
            name: sourceName,
            type,
            ...(templateId && { connectionTemplateId: templateId }),
            ...(preset && { config: { provider_preset: preset } }),
            ...(workloadIdentity && { serviceAccountEmail: account.value.trim() }),
            ...(signingClient && { clientId: signingClient.value }),
            ...(type === "static" && { secret: value.value }),
          },
        },
      );
      value.value = "";
      const response = await request;
      const source = readCredentialSourceMetadata(response, context.namespaceId);
      const returnedPreset = responseFields(responseFields(response).config).provider_preset;
      if (
        !source ||
        source.name !== sourceName ||
        source.type !== type ||
        (signingClient && responseFields(response).credentialClientId !== signingClient.value) ||
        (workloadIdentity && source.serviceAccountEmail !== account.value.trim()) ||
        source.state !== "ready" ||
        source.modelPreset !== preset ||
        returnedPreset !== preset ||
        source.connectionTemplateId !== templateId
      ) {
        throw new Error("Unconfirmed Credential Source creation");
      }
      created = true;

      if (active()) {
        await options.onCreated(source);
      }
    } catch (cause) {
      const failure = requestFailure(cause);
      if (failure.status === 401) {
        context.onExpired();
      } else if (active()) {
        if (!submitted) {
          result.replaceChildren(
            statusBlock(
              "danger",
              "Cannot create Source",
              namedDenial(cause) ??
                (cause instanceof Error
                  ? cause.message
                  : "The credential plan could not be checked."),
            ),
          );
          return;
        }
        value.value = "";
        if (
          type !== "static" &&
          failure.status === 503 &&
          failure.code === "CREDENTIAL_ISSUANCE_FAILED"
        ) {
          result.replaceChildren(
            statusBlock(
              "danger",
              "Source not created",
              workloadIdentity
                ? "Could not obtain a Google access token. Check the workload identity configuration and service account impersonation grant, then try again."
                : "Could not obtain an access token. Check the signing client and JWT Bearer template, then try again.",
            ),
          );
          return;
        }
        result.replaceChildren(statusBlock("danger", "Source not confirmed", createFailure(cause)));
        const outcomeUnknown = ![400, 403, 404, 429, 501].includes(failure.status ?? 0);
        submissionBlocked = outcomeUnknown || failure.status === 403;
        if (submissionBlocked) {
          options.onBlocked(sourceName, cause);
        }
      }
    } finally {
      pending = false;
      options.onBusy(false);
      cancel.disabled = false;
      name.disabled = false;
      choice.disabled = !!picker;
      control.disabled = false;
      reveal.disabled = false;
      if (created) {
        close();
      } else {
        updateSubmit();
      }
    }
  }
  return {
    choice,
    form,
    submit,
    details,
    result,
    reset,
    showSourceFields,
    updateSubmit,
    name,
  };
}

/** The caller has already selected the preset or Template. */
export function openCredentialSourceDialog(context: Context, options: SourcePickerOptions) {
  const { anchor } = options;
  let busy = false;
  // Keep the Source form outside the caller's form and its draft serialization.
  const target = anchor.closest("main") ?? document.body;
  const dialog = createSourceDialog(
    target,
    anchor.labels?.[0]?.textContent ?? "Credentials",
    () => {
      if (!busy) {
        reset();
        dialog.close();
      }
    },
    () => {
      observer.disconnect();
      if (context.isCurrent() && anchor.isConnected && document.activeElement === document.body) {
        anchor.focus();
      }
    },
  );
  dialog.current.dataset.sourcePicker = "";
  const { name, submit, form, showSourceFields, updateSubmit, reset } = createSourceForm(
    context,
    dialog,
    {
      picker: options,
      templates: options.template ? [options.template] : [],
      onCreated: options.onCreated,
      onBusy(pending) {
        busy = pending;
        options.onBusy?.(pending);
      },
      onBlocked(sourceName, cause) {
        const { status } = requestFailure(cause);
        if (status !== 403) {
          options.onUnconfirmed(sourceName);
        }
      },
    },
  );
  // A permission recheck or navigation can invalidate the parent while the modal is open.
  const observer = new MutationObserver(() => {
    if (!anchor.isConnected || options.isCurrent?.() === false) {
      observer.disconnect();
      reset();
      dialog.close();
    } else if (!busy) {
      updateSubmit(isUnavailable(anchor) || Boolean(anchor.closest("[inert]")));
    }
  });
  observer.observe(target, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["inert"],
  });
  observer.observe(anchor, { attributes: true, attributeFilter: ["disabled", "aria-disabled"] });
  submit.hidden = false;
  const submitSelection = showSourceFields(options.template);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitSelection();
  });
  name.focus();
}

/** Credentials and the Agent picker share one consent flow. Replacing a Template removes its client list. */
export function prepareOAuthSource(
  context: Context,
  template: OAuthTemplate,
  options: {
    details: HTMLElement;
    result: HTMLElement;
    submit: HTMLButtonElement;
    onPending(attempt: AbortController | null): void;
    onConnected(sourceId: string): Promise<void>;
  },
) {
  const { details, result, submit } = options;
  let client: HTMLSelectElement | null = null;
  let selectedScopes: string[] | null | undefined;
  const clientArea = element("div");
  const isCurrent = () => clientArea.isConnected && context.isCurrent();
  function updateSubmit() {
    submit.disabled = !client?.value || selectedScopes === null;
  }
  async function renderOAuthTemplate() {
    submit.textContent = "Continue to sign in";
    submit.disabled = true;
    const problem = consentSetupProblem(template);
    if (problem) {
      details.append(element("p", { role: "status" }, problem));
      return;
    }

    const scopes = scopeChoices(template, (selection) => {
      selectedScopes = selection;
      updateSubmit();
    });
    details.append(clientArea, scopes);
    clientArea.append(element("p", { role: "status" }, "Loading compatible Credential Clients…"));
    try {
      const answer = await context.request(
        `/namespaces/${encodeURIComponent(context.namespaceId)}/connections/oauth-clients?connectionTemplateId=${encodeURIComponent(template.id)}`,
      );
      if (!isCurrent()) {
        return;
      }
      if (
        !Array.isArray(answer) ||
        !answer.every(
          (entry) =>
            typeof responseFields(entry).id === "string" &&
            typeof responseFields(entry).displayName === "string",
        )
      ) {
        throw new Error("Invalid Credential Client list");
      }
      const clients = answer as OAuthClient[];
      if (!clients.length) {
        clientArea.replaceChildren(
          element(
            "p",
            { role: "status" },
            "No compatible Credential Client is available. Ask an administrator to register one for this template’s issuer and token URL.",
          ),
        );
        return;
      }
      client = element(
        "select",
        { id: "credential-source-client", required: true },
        element("option", { value: "" }, "Choose a Credential Client"),
        ...clients.map((item) => element("option", { value: item.id }, item.displayName)),
      );
      client.addEventListener("change", updateSubmit);
      clientArea.replaceChildren(field({ label: "Credential Client", control: client }));
      updateSubmit();
    } catch (cause) {
      if (!isCurrent()) {
        return;
      }
      if (requestFailure(cause).status === 401) {
        context.onExpired();
      } else {
        clientArea.replaceChildren(
          statusBlock(
            "danger",
            null,
            requestFailure(cause).status === 403
              ? createFailure(cause)
              : "Could not load compatible Credential Clients. Choose the Template again to retry.",
          ),
        );
      }
    }
  }

  void renderOAuthTemplate();
  return async function startOAuthConsent() {
    if (
      !isCurrent() ||
      submit.disabled ||
      !client ||
      !client.value ||
      selectedScopes === null ||
      !validateFields([client])
    ) {
      return;
    }
    const active = new AbortController();
    options.onPending(active);
    details.inert = true;
    submit.disabled = true;
    result.replaceChildren(element("p", {}, "Opening sign-in…"));
    try {
      const response = await authorizeInNewTab(
        () =>
          context.request(`/namespaces/${encodeURIComponent(context.namespaceId)}/connections`, {
            method: "POST",
            signal: active.signal,
            body: {
              connectionTemplateId: template.id,
              expectedTemplateVersion: template.current.version,
              oauthClientId: client!.value,
              ...(selectedScopes === undefined ? {} : { selectedScopes }),
            },
          }) as Promise<ConsentStart>,
        active.signal,
        () =>
          result.replaceChildren(
            element(
              "p",
              {},
              "Finish sign-in in the new tab. A Source is created only after the callback succeeds.",
            ),
          ),
      );
      if (active.signal.aborted || !isCurrent()) {
        return;
      }
      if (response.outcome === "failed") {
        result.replaceChildren(
          statusBlock(
            "danger",
            "Sign-in did not finish",
            consentFailureMessage(response.reason) ?? "Try signing in again.",
          ),
        );
      } else {
        await options.onConnected(response.sourceId);
      }
    } catch (cause) {
      if (!active.signal.aborted && isCurrent()) {
        const failure = requestFailure(cause);
        if (failure.status === 401) {
          context.onExpired();
        } else {
          result.replaceChildren(
            statusBlock(
              "danger",
              "Sign-in did not finish",
              failure.status === 403
                ? createFailure(cause)
                : (failure.serverMessage ??
                    (cause instanceof Error
                      ? cause.message
                      : "Could not start or finish sign-in.")),
            ),
          );
        }
      }
    } finally {
      details.inert = false;
      options.onPending(null);
      updateSubmit();
    }
  };
}
