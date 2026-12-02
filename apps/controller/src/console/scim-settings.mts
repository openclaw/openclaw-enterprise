import type { ScimConfigurationStatus } from "@openclaw-enterprise/contracts";
import type { ConsolePageContext } from "./page-context.mjs";
import {
  INSTALLATION_ADMINISTRATION,
  requestFailure,
  responseFields,
  refusedAsNonAdministrator,
} from "./api-client.mjs";
import { button, element, mayReturnFocus, setUnavailable, statusBlock } from "./dom.mjs";

type Context = Pick<ConsolePageContext, "request" | "isCurrent">;
const operations = {
  enable: { path: "enable", message: "SCIM is enabled." },
  disable: { path: "disable", message: "SCIM is disabled." },
  issue: { path: "token/issue", message: "A new bearer token is active." },
  rotate: { path: "token/rotate", message: "A new bearer token is active." },
  revoke: { path: "token/revoke", message: "The bearer token is revoked." },
  "groups.enable": {
    path: "groups/enable",
    message: "Group provisioning is enabled. Run a full group sync in your identity provider.",
  },
  "groups.disable": {
    path: "groups/disable",
    message: "Group provisioning is disabled. Members keep their access.",
  },
  "enrollment.restore": {
    path: "enrollment/restore",
    message: "Sign-in enrollment rules are restored.",
  },
};
type Operation = keyof typeof operations;
type Notice = { tone: "info" | "success" | "warning" | "danger"; text: string };

const reasons = new Set([
  "missing_source",
  "missing_oidc",
  "missing_recovery",
  "provider_mismatch",
  "mode_mismatch",
]);

function boundedString(value: unknown, maximum = 2048): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum;
}

function configurationStatus(value: unknown): ScimConfigurationStatus | null {
  const status = responseFields(value);
  const token = responseFields(status.token);
  const capabilities = responseFields(status.capabilities);
  const availability = responseFields(status.availability);
  const oidc = status.oidc === null ? null : responseFields(status.oidc);
  if (
    typeof status.configured !== "boolean" ||
    typeof status.enabled !== "boolean" ||
    typeof status.enrollmentBlocked !== "boolean" ||
    !(
      status.lastOperation === null ||
      (typeof status.lastOperation === "string" && Object.hasOwn(operations, status.lastOperation))
    ) ||
    !Number.isSafeInteger(status.version) ||
    (status.version as number) < 0 ||
    !boundedString(status.baseUrl) ||
    !(status.sourceId === null || boundedString(status.sourceId, 200)) ||
    !(status.providerId === null || boundedString(status.providerId, 200)) ||
    typeof token.active !== "boolean" ||
    !Number.isSafeInteger(token.generation) ||
    (token.generation as number) < 0 ||
    capabilities.users !== true ||
    typeof capabilities.groups !== "boolean" ||
    (status.enabled && !status.enrollmentBlocked) ||
    (!status.enabled && (capabilities.groups || token.active)) ||
    !(
      availability.available === true ||
      (availability.available === false &&
        typeof availability.reason === "string" &&
        reasons.has(availability.reason))
    ) ||
    !(
      oidc === null ||
      (boundedString(oidc.displayName, 200) &&
        boundedString(oidc.issuer) &&
        boundedString(oidc.clientId, 512))
    ) ||
    (!status.configured &&
      (status.enabled ||
        status.version !== 0 ||
        status.lastOperation !== null ||
        status.enrollmentBlocked ||
        status.sourceId !== null ||
        status.providerId !== null ||
        token.active ||
        token.generation !== 0)) ||
    (status.configured && (status.sourceId === null || status.providerId === null))
  ) {
    return null;
  }
  return value as ScimConfigurationStatus;
}

function confirmsChange(
  status: ScimConfigurationStatus,
  previous: ScimConfigurationStatus,
  operation: Operation,
) {
  const issued = operation === "issue" || operation === "rotate";
  const revoked = operation === "revoke" || (operation === "disable" && previous.token.active);
  const enabled = operation === "enable" || (operation !== "disable" && previous.enabled);
  const groups =
    enabled &&
    (operation === "groups.enable" ||
      (operation !== "groups.disable" && previous.capabilities.groups));
  return (
    status.version === previous.version + 1 &&
    status.lastOperation === operation &&
    status.configured &&
    (!previous.configured ||
      (status.sourceId === previous.sourceId && status.providerId === previous.providerId)) &&
    status.enabled === enabled &&
    status.enrollmentBlocked === (operation !== "enrollment.restore") &&
    status.capabilities.groups === groups &&
    status.token.generation === previous.token.generation + (issued || revoked ? 1 : 0) &&
    status.token.active === (issued || (!revoked && previous.token.active)) &&
    (status.availability.available ||
      !(issued || operation === "enable" || operation === "groups.enable"))
  );
}

function reconcile(
  status: ScimConfigurationStatus,
  previous: ScimConfigurationStatus,
  operation: Operation,
  httpStatus: number | undefined,
): Notice {
  if (
    status.version < previous.version ||
    (status.version > previous.version && status.lastOperation === null) ||
    (status.version === previous.version &&
      (status.configured !== previous.configured ||
        status.lastOperation !== previous.lastOperation ||
        status.enabled !== previous.enabled ||
        status.enrollmentBlocked !== previous.enrollmentBlocked ||
        status.token.generation !== previous.token.generation ||
        status.token.active !== previous.token.active ||
        status.capabilities.groups !== previous.capabilities.groups)) ||
    (previous.configured &&
      (status.sourceId !== previous.sourceId || status.providerId !== previous.providerId))
  ) {
    throw new Error("Could not verify the SCIM configuration history");
  }
  if (httpStatus === 403 && status.version === previous.version) {
    return {
      tone: "warning",
      text: "Permission denied. Ask an administrator with full access to this installation to make this change.",
    };
  }
  const conflict = httpStatus === 409;
  if (!conflict && confirmsChange(status, previous, operation)) {
    if (operation === "issue" || operation === "rotate") {
      return {
        tone: "warning",
        text: "A new token is active, but its value is unavailable. Rotate it and update your identity provider.",
      };
    }
    return { tone: "success", text: operations[operation].message };
  }
  return {
    tone: "warning",
    text: conflict
      ? "SCIM configuration changed. Review the latest status before trying again."
      : "Could not confirm the change. Review the latest status before issuing another request.",
  };
}

function unavailableReason(status: ScimConfigurationStatus): string | null {
  if (status.availability.available) {
    return null;
  }
  const messages = {
    missing_source: "Configure a SCIM source in the control plane before enabling SCIM.",
    missing_oidc: "Configure OIDC sign-in in the control plane before enabling SCIM.",
    missing_recovery: "Configure a working recovery administrator before enabling SCIM.",
    provider_mismatch:
      "The configured identity provider differs from this directory. Ask an installation operator to resolve the provider configuration.",
    mode_mismatch:
      "The selected SCIM identity mode differs from this directory. Ask an installation operator to resolve the source configuration.",
  };
  return messages[status.availability.reason];
}

async function copyInput(input: HTMLInputElement, value: string, feedback: HTMLElement) {
  try {
    await navigator.clipboard.writeText(value);
    feedback.textContent = "Copied.";
  } catch {
    input.type = "text";
    input.focus();
    input.select();
    feedback.textContent = "Selected. Copy the value with your browser.";
  }
}

function showBearer(parent: HTMLElement, bearer: string, opener: HTMLElement | null) {
  let value = bearer;
  const input = element("input", {
    type: "password",
    readonly: true,
    autocomplete: "off",
    spellcheck: "false",
    className: "scim-token-input",
    "aria-label": "SCIM bearer token",
  });
  input.value = value;
  const feedback = element("p", { role: "status", className: "hint" });
  const visibility = button(
    "Show token",
    () => {
      const visible = input.type === "password";
      input.type = visible ? "text" : "password";
      visibility.textContent = visible ? "Hide token" : "Show token";
      visibility.setAttribute("aria-pressed", String(visible));
    },
    { "aria-pressed": "false" },
  );
  const dialog = element(
    "dialog",
    { className: "dialog dialog--framed scim-token-dialog", "aria-labelledby": "scim-token-title" },
    element(
      "header",
      { className: "dialog-header" },
      element("h2", { id: "scim-token-title" }, "SCIM bearer token"),
      element("p", {}, "Copy this token into your identity provider’s provisioning settings."),
    ),
    element(
      "div",
      { className: "dialog-body" },
      input,
      element(
        "p",
        { className: "hint" },
        "This token is shown only now. After closing this dialog, rotate the token to obtain a new copy.",
      ),
      element(
        "div",
        { className: "scim-actions" },
        visibility,
        button("Copy token", () => void copyInput(input, value, feedback), { tone: "primary" }),
      ),
      feedback,
    ),
  );
  dialog.append(
    element(
      "div",
      { className: "dialog-actions" },
      button("Done", () => dialog.close()),
    ),
  );
  dialog.addEventListener(
    "close",
    () => {
      const returnFocus = mayReturnFocus(dialog);
      value = "";
      input.value = "";
      dialog.remove();
      if (returnFocus && opener?.isConnected) {
        opener.focus();
      }
    },
    { once: true },
  );
  parent.append(dialog);
  dialog.showModal();
}

export function renderScimSettings(context: Context) {
  const section = element("section", { className: "card scim-administration" });
  let current: ScimConfigurationStatus | null = null;
  let pending = false;
  let loading = true;
  let generation = 0;
  let forbidden = false;
  let notice: Notice | null = null;
  let unconfirmed: {
    previous: ScimConfigurationStatus;
    operation: Operation;
    httpStatus: number | undefined;
  } | null = null;

  function render() {
    section.replaceChildren(
      element("h2", {}, "Directory provisioning (SCIM)"),
      element("p", {}, "Manage user and group provisioning for this installation."),
    );
    if (notice) {
      section.append(statusBlock(notice.tone, "SCIM", notice.text));
    }
    if (loading) {
      section.append(element("p", { role: "status" }, "Loading SCIM configuration…"));
      return;
    }
    if (!current) {
      section.append(button("Reload SCIM configuration", () => void load()));
      return;
    }
    const status = current;
    const reason = unavailableReason(status);
    let label = "Not configured";
    if (status.configured) {
      label = status.enabled ? "Enabled" : "Disabled";
    }
    section.append(
      element("p", { className: "scim-status", role: "status" }, label),
      element(
        "dl",
        { className: "scim-details" },
        element("dt", {}, "Identity provider"),
        element("dd", {}, status.oidc?.displayName ?? "Not configured"),
        element("dt", {}, "Group provisioning"),
        element("dd", {}, status.capabilities.groups ? "On" : "Off"),
        element("dt", {}, "Bearer token"),
        element(
          "dd",
          {},
          status.token.active ? "Active · Generation " + status.token.generation : "Not active",
        ),
      ),
    );
    const prerequisite = reason ? statusBlock("warning", "Setup required", reason) : null;
    if (prerequisite) {
      prerequisite.id = "scim-prerequisite";
      section.append(prerequisite);
    }
    const endpoint = element("input", {
      type: "text",
      readonly: true,
      value: status.baseUrl,
      className: "scim-endpoint",
      "aria-label": "SCIM endpoint",
    });
    const copied = element("span", { role: "status", className: "hint" });
    section.append(
      element("h3", {}, "Provisioning connection"),
      element(
        "p",
        { className: "hint" },
        "Use this endpoint and an active bearer token in your identity provider.",
      ),
      element(
        "div",
        { className: "scim-endpoint-row" },
        endpoint,
        button("Copy endpoint", () => void copyInput(endpoint, status.baseUrl, copied)),
        copied,
      ),
    );
    if (status.oidc) {
      section.append(
        element(
          "details",
          { className: "scim-provider-details" },
          element("summary", {}, "Identity provider details"),
          element(
            "dl",
            { className: "scim-details" },
            element("dt", {}, "Issuer"),
            element("dd", {}, element("code", {}, status.oidc.issuer)),
            element("dt", {}, "Client ID"),
            element("dd", {}, element("code", {}, status.oidc.clientId)),
            ...(status.sourceId
              ? [
                  element("dt", {}, "Directory source"),
                  element("dd", {}, element("code", {}, status.sourceId)),
                ]
              : []),
          ),
        ),
      );
    }
    const enable = button(
      status.enabled ? "Disable SCIM" : "Enable SCIM",
      () => void mutate(status.enabled ? "disable" : "enable"),
      {
        tone: status.enabled ? "secondary" : "primary",
        "data-scim-toggle": "true",
      },
    );
    setUnavailable(
      enable,
      pending || (!status.enabled && reason !== null),
      pending ? null : prerequisite,
    );
    if (!status.enabled && reason === null) {
      const warning = statusBlock(
        "warning",
        "Access changes immediately",
        "While SCIM is enabled, unprovisioned users cannot sign in or use existing sessions through this provider. Only the recovery administrator can use password sessions. You cannot transfer recovery.",
      );
      warning.id = "scim-enable-warning";
      enable.setAttribute("aria-describedby", warning.id);
      section.append(warning);
    }
    const actions = element("div", { className: "scim-actions" }, enable);
    if (status.enabled) {
      const tokenAction = status.token.active ? "rotate" : "issue";
      const tokenButton = button(
        status.token.active ? "Rotate bearer token" : "Generate bearer token",
        () => void mutate(tokenAction),
        {
          tone: status.token.active ? "secondary" : "primary",
          "data-scim-token-action": "true",
        },
      );
      setUnavailable(tokenButton, pending || reason !== null, pending ? null : prerequisite);
      actions.append(tokenButton);
      if (status.token.active) {
        const revoke = button("Revoke bearer token", () => void mutate("revoke"), {
          tone: "danger",
        });
        revoke.disabled = pending;
        actions.append(revoke);
      }
    }
    const reload = button("Reload status", () => void load());
    reload.disabled = pending;
    actions.append(reload);
    section.append(actions);
    if (pending) {
      section.append(element("p", { role: "status" }, "Saving SCIM configuration…"));
    }
    if (status.enabled) {
      const groups = status.capabilities.groups;
      const toggle = button(
        groups ? "Disable group provisioning" : "Enable group provisioning",
        () => void mutate(groups ? "groups.disable" : "groups.enable"),
        { "data-scim-groups-toggle": "true" },
      );
      setUnavailable(
        toggle,
        pending || (!groups && reason !== null),
        pending ? null : prerequisite,
      );
      section.append(
        element(
          "p",
          { className: "hint" },
          "Tokens have no expiration. Rotation, revocation or disabling SCIM immediately invalidates the token. Provisioning stops until you configure a new token in your identity provider.",
        ),
        element("h3", {}, "Group provisioning"),
        element(
          "p",
          { className: "hint" },
          "The first sync matches new and retained groups by name. A full sync replaces local memberships and gives members the group’s permissions. Disabling group provisioning or deleting a group in the directory preserves current access.",
        ),
        element("div", { className: "scim-actions" }, toggle),
      );
    } else {
      section.append(
        element(
          "p",
          { className: "hint" },
          status.configured
            ? "To resume provisioning, enable SCIM, generate a token and run a full sync. Enable groups separately."
            : "Enable SCIM to provision users. Group provisioning is optional.",
        ),
      );
    }
    if (!status.enabled && status.enrollmentBlocked) {
      const restore = button("Restore sign-in enrollment", () => void mutate("enrollment.restore"));
      setUnavailable(restore, pending || reason !== null, pending ? null : prerequisite);
      section.append(
        element("h3", {}, "Sign-in enrollment"),
        element(
          "p",
          { className: "hint" },
          "Enrollment remains off. Restoring this provider’s rules can create accounts and grant group access at sign-in.",
        ),
        element("div", { className: "scim-actions" }, restore),
      );
    } else if (status.enabled) {
      section.append(
        element(
          "p",
          { className: "hint" },
          "SCIM turns off sign-in enrollment. Disabling SCIM also stops group sync. Enrollment stays off until you restore it.",
        ),
      );
    } else {
      section.append(
        element(
          "p",
          { className: "hint" },
          "Enabling SCIM turns off this provider’s rules for creating accounts and granting group access at sign-in.",
        ),
      );
    }
  }

  async function load() {
    const attempt = ++generation;
    loading = true;
    notice = null;
    render();
    try {
      const result = await context.request("/api/auth/scim", INSTALLATION_ADMINISTRATION);
      const status = configurationStatus(result);
      if (!status) {
        throw new Error("Invalid SCIM configuration response");
      }
      if (attempt === generation && context.isCurrent()) {
        if (unconfirmed) {
          notice = reconcile(
            status,
            unconfirmed.previous,
            unconfirmed.operation,
            unconfirmed.httpStatus,
          );
          unconfirmed = null;
        }
        current = status;
      }
    } catch (cause) {
      if (attempt !== generation || !context.isCurrent()) {
        return;
      }
      current = null;
      if (refusedAsNonAdministrator(cause)) {
        forbidden = true;
        section.replaceChildren();
        section.remove();
        return;
      }
      notice = {
        tone: "danger",
        text: unconfirmed
          ? "The outcome is unknown. Reload to check the recorded change before trying again."
          : "Could not load SCIM configuration. Reload to try again.",
      };
    } finally {
      if (attempt === generation && context.isCurrent() && !forbidden) {
        loading = false;
        render();
      }
    }
  }

  async function mutate(operation: Operation) {
    if (!current || pending || loading || unconfirmed) {
      return;
    }
    const previous = current;
    pending = true;
    notice = null;
    render();
    try {
      const result = responseFields(
        await context.request("/api/auth/scim/" + operations[operation].path, {
          ...INSTALLATION_ADMINISTRATION,
          method: "POST",
          body: { expectedVersion: previous.version },
        }),
      );
      const status = configurationStatus(result.status);
      const issued = operation === "issue" || operation === "rotate";
      if (
        !status ||
        !confirmsChange(status, previous, operation) ||
        (!issued && Object.hasOwn(result, "bearer")) ||
        (issued &&
          (typeof result.bearer !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(result.bearer)))
      ) {
        throw new Error("Unconfirmed SCIM mutation");
      }
      if (!context.isCurrent()) {
        return;
      }
      current = status;
      notice = { tone: "success", text: operations[operation].message };
      pending = false;
      render();
      if (issued && typeof result.bearer === "string") {
        showBearer(
          section,
          result.bearer,
          section.querySelector<HTMLElement>("[data-scim-token-action]"),
        );
      }
    } catch (cause) {
      if (!context.isCurrent()) {
        return;
      }
      unconfirmed = { previous, operation, httpStatus: requestFailure(cause).status };
      pending = false;
      await load();
    } finally {
      if (context.isCurrent()) {
        pending = false;
      }
    }
  }

  void load();
  return section;
}
