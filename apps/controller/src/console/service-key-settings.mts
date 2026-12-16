import type { ConsolePageContext } from "./page-context.mjs";
import { INSTALLATION_ADMINISTRATION, requestFailure, responseFields } from "./api-client.mjs";
import {
  button,
  dismissOnBackdrop,
  element,
  field,
  mayReturnFocus,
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

export function renderServiceKeySettings(context: Context) {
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
  const principal = element("input", { type: "text", required: true, autocomplete: "off" });
  const namespace = element("input", { type: "text", autocomplete: "off" });
  const find = button("Load keys", () => {}, { type: "submit" });
  const lookup = element(
    "form",
    {},
    field({ label: "ServicePrincipal ID", control: principal }),
    field({
      label: "Namespace ID",
      control: namespace,
      help: "Leave blank for an Installation ServicePrincipal.",
    }),
    element("div", { className: "form-actions" }, find),
  );
  section.append(lookup, feedback, results);
  section.hidden = true;
  let canManage = true;
  let activeDialog: HTMLDialogElement | null = null;
  let reading = false;
  let writing = false;
  let keys: KeyMetadata[] = [];

  const current = () => canManage && context.isCurrent();
  function hideManagement() {
    canManage = false;
    activeDialog?.close();
    activeDialog?.replaceChildren();
    section.hidden = true;
    results.replaceChildren();
  }
  context.onAdministrationEnded?.(hideManagement);

  lookup.addEventListener("input", () => {
    results.replaceChildren();
    feedback.replaceChildren();
  });
  validateOnSubmit(lookup);
  lookup.addEventListener("submit", (event) => {
    event.preventDefault();
    const namespaceId = namespace.value.trim();
    void loadKeys({
      servicePrincipalId: principal.value,
      ...(namespaceId ? { namespaceId } : {}),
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

  async function loadKeys(target: Target, offset = 0, notice?: string) {
    if (!current() || reading || !target.servicePrincipalId) {
      return;
    }
    reading = true;
    principal.disabled = namespace.disabled = find.disabled = true;
    results.replaceChildren();
    feedback.replaceChildren(statusBlock("info", null, "Loading service API keys…"));
    if (!offset) {
      keys = [];
    }
    const query = new URLSearchParams({ servicePrincipalId: target.servicePrincipalId });
    if (target.namespaceId) {
      query.set("namespaceId", target.namespaceId);
    }
    if (offset) {
      query.set("offset", String(offset));
    }
    try {
      // A refusal for this principal does not settle Installation administration.
      const data = responseFields(await context.request(`${keysPath}?${query}`));
      if (!current()) {
        return;
      }
      const { nextOffset } = data;
      if (
        data.available !== true ||
        !Array.isArray(data.keys) ||
        (nextOffset !== undefined &&
          (typeof nextOffset !== "number" ||
            !Number.isSafeInteger(nextOffset) ||
            nextOffset <= offset))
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
      showKeys(target, nextOffset);
    } catch (error) {
      if (current()) {
        const { status, serverMessage } = requestFailure(error);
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
      principal.disabled = namespace.disabled = find.disabled = false;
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

  function showKeys(target: Target, nextOffset?: number) {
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
        nextOffset ? button("Load more keys", () => void loadKeys(target, nextOffset)) : null,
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
        void loadKeys(key, 0, `Revoked ${key.name}.`);
      },
    });
  }

  void checkAvailability();
  return { section, writing: () => writing };
}
