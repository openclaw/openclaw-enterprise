import type { Namespace } from "@openclaw-enterprise/contracts";
import type { ConsolePageContext } from "./page-context.mjs";
import {
  INSTALLATION_ADMINISTRATION,
  requestErrorDetails,
  requestFailure,
  responseFields,
} from "./api-client.mjs";
import {
  button,
  dismissOnBackdrop,
  element,
  field,
  mayReturnFocus,
  setFieldError,
  statusBlock,
  validateOnSubmit,
} from "./dom.mjs";

type Context = Pick<ConsolePageContext, "request" | "isCurrent" | "onAdministrationEnded">;
interface Target {
  servicePrincipalId: string;
  namespaceId?: string;
}
interface KeyMetadata extends Target {
  id: string;
  name: string;
  expiresAt: string;
}

const keysPath = "/api/auth/service-keys";

function keyMetadata(value: unknown, target: Target): KeyMetadata {
  const { id, name, expiresAt, namespaceId, servicePrincipalId } = responseFields(value);
  if (
    typeof id !== "string" ||
    !id ||
    typeof name !== "string" ||
    !name ||
    typeof expiresAt !== "string" ||
    !Number.isFinite(Date.parse(expiresAt)) ||
    servicePrincipalId !== target.servicePrincipalId ||
    namespaceId !== target.namespaceId
  ) {
    throw new Error("Unexpected service key metadata");
  }
  return {
    id,
    name,
    expiresAt,
    servicePrincipalId: target.servicePrincipalId,
    ...(target.namespaceId === undefined ? {} : { namespaceId: target.namespaceId }),
  };
}

function keyDownload(metadata: KeyMetadata, key: string) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify({ data: { ...metadata, key } }, null, 2)], {
      type: "application/json",
    }),
  );
  const link = element("a", { href: url, download: `occ-service-key-${metadata.id}.json` });
  link.click();
  // The browser consumes the attachment URL after the click returns.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function renderServiceKeySettings(
  context: Context,
  namespaces: readonly Pick<Namespace, "id" | "name">[],
) {
  const section = element(
    "section",
    {
      className: "card service-key-settings",
      "aria-labelledby": "service-key-settings-title",
    },
    element("h2", { id: "service-key-settings-title" }, "Service API keys"),
  );
  const feedback = element("div");
  const results = element("div");
  const option = (value: string, label: string) => element("option", { value }, label);
  const scope = element(
    "select",
    { id: "service-key-scope", required: true },
    option("", "Choose a scope"),
    ...[...namespaces]
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
      .map(({ id, name }) =>
        option(
          id,
          namespaces.some((entry) => entry.id !== id && entry.name === name)
            ? `${name} (${id})`
            : name,
        ),
      ),
    option("installation", "Installation"),
    option("manual", "Enter a Namespace ID"),
  );
  const namespace = element("input", {
    id: "service-key-namespace-id",
    type: "text",
    required: true,
    "data-trim": true,
    autocomplete: "off",
  });
  const namespaceField = field({ label: "Namespace ID", control: namespace });
  const choice = element("select", { id: "service-key-principal", required: true });
  const choiceField = field({
    label: "ServicePrincipal",
    control: choice,
    help: "Keys use this identity’s IAM grants. Options show direct IAM roles when available.",
  });
  const search = element("input", {
    id: "service-key-search",
    type: "search",
    autocomplete: "off",
  });
  const searchField = field({ label: "Search ServicePrincipals by role or ID", control: search });
  const principal = element("input", {
    id: "service-key-principal-id",
    type: "text",
    required: true,
    "data-trim": true,
    autocomplete: "off",
  });
  const principalField = field({
    label: "ServicePrincipal ID",
    control: principal,
    help: "Paste the ID of the existing identity whose IAM grants the keys will use.",
  });
  const discoveryStatus = element("p", { role: "status", className: "hint" });
  const find = element("button", { type: "submit" }, "Load keys");
  const lookup = element(
    "form",
    {},
    field({
      label: "Scope",
      control: scope,
      help: "Choose the Namespace or Installation that owns the ServicePrincipal.",
    }),
    namespaceField,
    discoveryStatus,
    searchField,
    choiceField,
    principalField,
    element("div", { className: "form-actions" }, find),
  );
  section.append(lookup, feedback, results);
  section.hidden = true;
  let canManage = true;
  let activeDialog: HTMLDialogElement | null = null;
  let reading = false;
  let writing = false;
  let keys: KeyMetadata[] = [];

  let principalIds: string[] = [];
  let roleNames = new Map<string, Set<string>>();
  let discovering = false;
  let discovery: AbortController | undefined;

  const current = () => canManage && context.isCurrent();
  function hideManagement() {
    canManage = false;
    discovery?.abort();
    activeDialog?.close();
    activeDialog?.replaceChildren();
    section.hidden = true;
    results.replaceChildren();
  }
  context.onAdministrationEnded?.(hideManagement);

  function updateLookup() {
    discoveryStatus.hidden = !discoveryStatus.textContent;
    namespaceField.hidden = scope.value !== "manual";
    choiceField.hidden = principalIds.length === 0;
    searchField.hidden = principalIds.length < 2;
    principalField.hidden =
      !scope.value || discovering || (!choiceField.hidden && choice.value !== "manual");
    scope.disabled = reading;
    namespace.disabled = reading || namespaceField.hidden;
    choice.disabled = reading || choiceField.hidden;
    search.disabled = reading || searchField.hidden;
    principal.disabled = reading || principalField.hidden;
    find.disabled = reading || discovering;
  }

  function clearLookupResult() {
    setFieldError(namespace, null);
    setFieldError(principal, null);
    setFieldError(choice, null);
    results.replaceChildren();
    feedback.replaceChildren();
  }

  function updateChoices(selected = choice.value) {
    const query = search.value.trim().toLocaleLowerCase();
    const matches = principalIds.flatMap((id) => {
      const roles = [...(roleNames.get(id) ?? [])];
      if (![id, ...roles].some((text) => text.toLocaleLowerCase().includes(query))) {
        return [];
      }
      const label = roles.length ? `${roles.slice(0, 2).join(", ")} · ${id}` : id;
      return [option(`id:${id}`, label)];
    });
    choice.replaceChildren(
      option("", matches.length ? "Choose a ServicePrincipal" : "No matching ServicePrincipals"),
      ...matches,
      option("manual", "Enter an ID instead"),
    );
    choice.value = Array.from(choice.options).some((item) => item.value === selected)
      ? selected
      : "";
    updateLookup();
  }

  async function discoverPrincipals(namespaceId: string, signal: AbortSignal) {
    const path = `/namespaces/${encodeURIComponent(namespaceId)}/iam`;
    const relevant = () => current() && !signal.aborted;
    discovering = true;
    discoveryStatus.textContent = "Loading ServicePrincipals…";
    updateLookup();
    try {
      const data = await context.request(`${path}/service-principals`, { signal });
      if (!relevant()) {
        return;
      }
      if (!Array.isArray(data)) {
        throw new Error("Expected a ServicePrincipal list");
      }
      principalIds = [
        ...new Set(
          data.flatMap((value) => {
            const item = responseFields(value);
            return typeof item.id === "string" && item.id && item.namespaceId === namespaceId
              ? [item.id]
              : [];
          }),
        ),
      ].sort();
      discoveryStatus.textContent = principalIds.length
        ? ""
        : "No ServicePrincipals were listed for this Namespace.";
      updateChoices(principalIds.length === 1 ? `id:${principalIds[0]}` : "");
    } catch (error) {
      if (!relevant()) {
        return;
      }
      if (requestFailure(error).status === 403) {
        void recheckAdministration();
      }
      discoveryStatus.textContent = "Could not list ServicePrincipals. Enter an existing ID.";
    } finally {
      if (relevant()) {
        discovering = false;
        updateLookup();
      }
    }
    if (!relevant() || !principalIds.length) {
      return;
    }
    // These standard Namespace IAM reads give the picker context. Key authorization still uses
    // the selected ServicePrincipal and the server's current effective grants.
    const [roles, bindings] = await Promise.allSettled([
      context.request(`${path}/roles`, { signal }),
      context.request(`${path}/access-bindings`, { signal }),
    ]);
    if (!relevant()) {
      return;
    }
    if (
      roles.status !== "fulfilled" ||
      bindings.status !== "fulfilled" ||
      !Array.isArray(roles.value) ||
      !Array.isArray(bindings.value)
    ) {
      return;
    }
    const names = new Map<string, string>();
    for (const value of roles.value) {
      const role = responseFields(value);
      if (
        role.namespaceId === namespaceId &&
        typeof role.id === "string" &&
        typeof role.name === "string" &&
        role.name
      ) {
        names.set(role.id, role.name);
      }
    }
    const byPrincipal = new Map(principalIds.map((id) => [id, new Set<string>()]));
    for (const value of bindings.value) {
      const binding = responseFields(value);
      if (
        binding.namespaceId === namespaceId &&
        binding.subjectKind === "identity" &&
        typeof binding.subjectId === "string" &&
        typeof binding.roleId === "string"
      ) {
        const name = names.get(binding.roleId);
        if (name) {
          byPrincipal.get(binding.subjectId)?.add(name);
        }
      }
    }
    roleNames = byPrincipal;
    updateChoices();
  }

  scope.addEventListener("change", () => {
    clearLookupResult();
    discovery?.abort();
    discovering = false;
    principalIds = [];
    roleNames.clear();
    choice.replaceChildren();
    principal.value = namespace.value = search.value = discoveryStatus.textContent = "";
    updateLookup();
    if (namespaces.some(({ id }) => id === scope.value)) {
      discovery = new AbortController();
      void discoverPrincipals(scope.value, discovery.signal);
    }
  });
  namespace.addEventListener("input", clearLookupResult);
  principal.addEventListener("input", clearLookupResult);
  choice.addEventListener("change", () => {
    clearLookupResult();
    updateLookup();
  });
  search.addEventListener("input", () => {
    const selected = choice.value;
    updateChoices();
    if (selected !== choice.value) {
      clearLookupResult();
    }
  });
  updateLookup();
  validateOnSubmit(lookup);
  lookup.addEventListener("submit", (event) => {
    event.preventDefault();
    if (discovering) {
      return;
    }
    const namespaceId = scope.value === "manual" ? namespace.value.trim() : scope.value;
    void loadKeys({
      servicePrincipalId: principalField.hidden ? choice.value.slice(3) : principal.value,
      ...(scope.value === "installation" ? {} : { namespaceId }),
    });
  });

  async function checkAvailability() {
    feedback.replaceChildren();
    try {
      const data = responseFields(await context.request(keysPath, INSTALLATION_ADMINISTRATION));
      if (!current() || data.available === false) {
        return;
      }
      if (data.available !== true) {
        throw new Error("Unexpected service key availability");
      }
      lookup.hidden = false;
      section.hidden = false;
    } catch (error) {
      if (current() && requestFailure(error).status !== 403) {
        lookup.hidden = true;
        section.hidden = false;
        feedback.replaceChildren(
          statusBlock("danger", null, "Could not check service key management availability.", [
            button("Retry", () => void checkAvailability()),
          ]),
        );
      }
    }
  }

  async function loadKeys(target: Target, cursor?: string, notice?: string) {
    if (!current() || reading || !target.servicePrincipalId) {
      return;
    }
    reading = true;
    updateLookup();
    results.replaceChildren();
    feedback.replaceChildren(statusBlock("info", null, "Loading service API keys…"));
    if (cursor === undefined) {
      keys = [];
    }
    const query = new URLSearchParams({ servicePrincipalId: target.servicePrincipalId });
    if (target.namespaceId) {
      query.set("namespaceId", target.namespaceId);
    }
    if (cursor !== undefined) {
      query.set("cursor", cursor);
    }
    let invalidField: HTMLInputElement | HTMLSelectElement | undefined;
    try {
      // A refusal for this principal does not settle Installation administration.
      const data = responseFields(await context.request(`${keysPath}?${query}`));
      if (!current()) {
        return;
      }
      const { nextCursor } = data;
      if (
        data.available !== true ||
        !Array.isArray(data.keys) ||
        (nextCursor !== undefined &&
          (typeof nextCursor !== "string" || nextCursor.length === 0 || nextCursor === cursor))
      ) {
        throw new Error("Unexpected service key list");
      }
      const loaded = new Map(keys.map((key) => [key.id, key]));
      for (const value of data.keys) {
        const key = keyMetadata(value, target);
        loaded.set(key.id, key);
      }
      keys = [...loaded.values()];
      feedback.replaceChildren(...(notice ? [statusBlock("success", null, notice)] : []));
      showKeys(target, nextCursor);
    } catch (error) {
      if (current()) {
        const { status, serverMessage } = requestFailure(error);
        if (status === 400 && cursor === undefined) {
          const invalidNamespace =
            !namespaceField.hidden &&
            requestErrorDetails(error).some(({ path }) => path === "/namespaceId");
          invalidField = invalidNamespace ? namespace : principalField.hidden ? choice : principal;
          feedback.replaceChildren();
          setFieldError(
            invalidField,
            invalidNamespace
              ? "Enter a valid Namespace ID."
              : "Choose a ServicePrincipal that belongs to the selected scope.",
          );
          return;
        }
        if (status === 403) {
          void recheckAdministration();
        }
        feedback.replaceChildren(
          statusBlock(
            "danger",
            null,
            status === 400 || status === 403
              ? (serverMessage ?? "You cannot manage keys for this ServicePrincipal.")
              : "Could not load service API keys. Try Load keys again.",
          ),
        );
      }
    } finally {
      reading = false;
      updateLookup();
      invalidField?.focus();
    }
  }

  async function recheckAdministration() {
    try {
      const data = responseFields(await context.request(keysPath, INSTALLATION_ADMINISTRATION));
      if (current() && data.available === false) {
        hideManagement();
      }
    } catch (error) {
      if (current() && requestFailure(error).status === 403) {
        hideManagement();
      }
    }
  }

  function showKeys(target: Target, nextCursor?: string) {
    const issue = button("Issue service API key", () => issueKey(target, issue), {
      tone: "primary",
    });
    const entries = keys.map((key) => {
      const expired = Date.parse(key.expiresAt) <= Date.now();
      const revoke = button("Revoke", () => revokeKey(key, revoke), {
        "aria-label": `Revoke ${key.name}`,
      });
      return element(
        "li",
        {},
        element(
          "div",
          {},
          element("strong", {}, key.name),
          element("div", {}, element("code", {}, key.id)),
          element(
            "div",
            { className: "hint" },
            `${expired ? "Expired" : "Expires"} ${new Date(key.expiresAt).toLocaleString()}`,
          ),
        ),
        revoke,
      );
    });
    results.append(
      element("h3", {}, "Keys for this ServicePrincipal"),
      entries.length
        ? element("ul", { className: "service-key-list" }, ...entries)
        : element("p", { className: "hint" }, "No service API keys found."),
      element(
        "div",
        { className: "form-actions" },
        nextCursor ? button("Load more keys", () => void loadKeys(target, nextCursor)) : null,
        issue,
      ),
    );
  }

  function keyAction(options: {
    opener: HTMLButtonElement;
    title: string;
    fields: HTMLElement[];
    label: string;
    tone: "primary" | "danger";
    save: (dialog: HTMLDialogElement) => Promise<void>;
  }) {
    const { opener, title, fields, label, tone, save } = options;
    const back = button("Cancel", () => dialog.close());
    const submit = button(label, () => {}, { type: "submit", tone });
    const outcome = element("div");
    const form = element(
      "form",
      {},
      element("div", { className: "dialog-body" }, ...fields, outcome),
      element("div", { className: "dialog-actions" }, back, submit),
    );
    const dialog = element(
      "dialog",
      {
        className: "dialog dialog--framed",
        "aria-labelledby": "service-key-dialog-title",
      },
      element(
        "header",
        { className: "dialog-header" },
        element("h2", { id: "service-key-dialog-title" }, title),
      ),
      form,
    );
    dismissOnBackdrop(dialog);
    dialog.addEventListener("cancel", (event) => {
      if (writing) {
        event.preventDefault();
      }
    });
    dialog.addEventListener(
      "close",
      () => {
        const returnFocus = mayReturnFocus(dialog);
        dialog.replaceChildren();
        dialog.remove();
        activeDialog = null;
        if (returnFocus && current()) {
          (opener.isConnected ? opener : find).focus();
        }
      },
      { once: true },
    );
    validateOnSubmit(form);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (writing || !current()) {
        return;
      }
      void perform();
    });
    async function perform() {
      writing = true;
      submit.disabled = back.disabled = true;
      outcome.replaceChildren(statusBlock("info", null, "Saving…"));
      let retry = false;
      try {
        await save(dialog);
      } catch (error) {
        if (!current()) {
          return;
        }
        const { status, serverMessage } = requestFailure(error);
        retry = status === 400;
        if (status === 403) {
          void recheckAdministration();
        }
        if (!retry) {
          results.replaceChildren();
        }
        outcome.replaceChildren(
          statusBlock(
            "danger",
            null,
            retry
              ? (serverMessage ?? "Check the key details and try again.")
              : status === 403
                ? "Your permissions changed. Close this dialog and load the keys again."
                : "The key change could not be confirmed. Close this dialog and load the keys before trying again.",
          ),
        );
      } finally {
        writing = false;
        back.disabled = false;
        submit.disabled = !retry;
      }
    }
    activeDialog = dialog;
    section.append(dialog);
    dialog.showModal();
  }

  function issueKey(target: Target, opener: HTMLButtonElement) {
    const name = element("input", { type: "text", required: true, autocomplete: "off" });
    const days = element("input", { type: "number", min: 1, max: 365, value: 30, required: true });
    keyAction({
      opener,
      title: "Issue service API key",
      label: "Issue key",
      tone: "primary",
      fields: [
        field({ label: "Key name", control: name, help: "Use 1 to 32 characters." }),
        field({ label: "Lifetime (days)", control: days, help: "Choose 1 to 365 days." }),
      ],
      async save(dialog) {
        const submittedName = name.value;
        const issued = responseFields(
          await context.request(keysPath, {
            method: "POST",
            expectedStatus: 201,
            body: { ...target, name: submittedName, expiresIn: days.valueAsNumber * 86400 },
          }),
        );
        if (!current()) {
          return;
        }
        const metadata = keyMetadata(issued, target);
        const { key } = issued;
        if (metadata.name !== submittedName || typeof key !== "string" || !key) {
          throw new Error("Unexpected service key receipt");
        }
        const download = button("Download key file", () => keyDownload(metadata, key), {
          tone: "primary",
        });
        dialog.replaceChildren(
          element(
            "header",
            { className: "dialog-header" },
            element("h2", { id: "service-key-dialog-title" }, "Service API key issued"),
          ),
          element(
            "div",
            { className: "dialog-body" },
            element(
              "p",
              {},
              `Download the key for ${metadata.name} before closing this dialog. Keep the file private.`,
            ),
            element(
              "p",
              {},
              "Point ",
              element("code", {}, "OCC_SERVICE_KEY_FILE"),
              " to the downloaded JSON file.",
            ),
          ),
          element(
            "div",
            { className: "dialog-actions" },
            button("Done", () => dialog.close()),
            download,
          ),
        );
        download.focus();
        void loadKeys(target);
      },
    });
  }

  function revokeKey(key: KeyMetadata, opener: HTMLButtonElement) {
    keyAction({
      opener,
      title: "Revoke service API key",
      label: "Revoke key",
      tone: "danger",
      fields: [
        element("p", {}, key.name, " · ", element("code", {}, key.id)),
        element("p", {}, "Clients using this key will lose access on their next request."),
      ],
      async save(dialog) {
        const data = responseFields(
          await context.request(`${keysPath}/${encodeURIComponent(key.id)}`, { method: "DELETE" }),
        );
        if (!current()) {
          return;
        }
        if (data.id !== key.id || data.revoked !== true) {
          throw new Error("Unexpected service key revocation receipt");
        }
        dialog.close();
        void loadKeys(key, undefined, `Revoked ${key.name}.`);
      },
    });
  }

  void checkAvailability();
  return { section, writing: () => writing };
}
