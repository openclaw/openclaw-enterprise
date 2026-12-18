import { requestFailure, responseFields } from "../api-client.mjs";
import { button, element, setText } from "../dom.mjs";
import type { AgentAccessContext } from "./credential-access.mjs";
import { message } from "./list.mjs";

const warning =
  "Gateway managed mode restricts administrative changes by default. OCE deployments can overwrite changes made while managed mode is off.";

type UnsupportedReason = "not-enabled" | "configuration" | "compute";

type Availability =
  | {
      status: "available";
      url: string;
      mode: "admin" | "chat";
      sessionMode?: "host-only-exchange";
    }
  | { status: "unsupported"; reason?: UnsupportedReason }
  | { status: "disabled" | "denied" | "stopped" | "unavailable" };

function readAvailability(value: unknown): Availability {
  const { status, url, mode, sessionMode, reason } = responseFields(value);
  switch (status) {
    case "available":
      if (typeof url === "string" && url && (mode === "admin" || mode === "chat")) {
        return {
          status,
          url,
          mode,
          ...(sessionMode === "host-only-exchange" ? { sessionMode } : {}),
        };
      }
      break;
    case "unsupported":
      return reason === "not-enabled" || reason === "configuration" || reason === "compute"
        ? { status, reason }
        : { status };
    case "disabled":
    case "denied":
    case "stopped":
    case "unavailable":
      return { status };
  }
  throw new Error("Invalid native administration access response");
}

// An Agent created with Enable browser chat unchecked deploys and serves, but has no browser
// UI. The page names that setting; only a caller who cannot edit the Configuration is told to
// ask someone who can (finding 3168). An unknown permission answer addresses an editor.
function unsupportedText(reason: UnsupportedReason | undefined, canEdit: boolean) {
  if (reason === "not-enabled") {
    const settings = canEdit
      ? "Save the browser chat settings in its draft Configuration."
      : "Ask someone who can edit its Configuration to turn on browser chat.";
    return `Browser chat is off for this Agent. ${settings} If the current version uses staged managed credentials or the draft adds a staged managed model credential, an operator must stop the Agent and wait for shutdown. Then someone with deploy permission can deploy the draft.`;
  }
  return canEdit
    ? "Browser access is not supported by this Agent’s current version. Check the browser chat settings in its Configuration and its Compute support, then deploy a supported version."
    : "Browser access is not supported by this Agent’s current version. Ask someone who can edit its Configuration to check browser access and Compute support, then deploy a supported version.";
}

function unavailableText(availability: Availability, canEdit: boolean) {
  switch (availability.status) {
    case "denied":
      return "Your account no longer has native access to this Agent. Ask an administrator to restore access, then refresh.";
    case "disabled":
      return "Native admin UI access is disabled. Ask an administrator to enable it, then refresh.";
    case "stopped":
      return "Start this Agent before opening its browser UI.";
    case "unsupported":
      return unsupportedText(availability.reason, canEdit);
    case "unavailable":
      return "Browser access is unavailable because no version of this Agent is serving: a deployment is in progress or has failed. Check Deployment activity, then refresh access.";
    default:
      return "Browser access is unavailable.";
  }
}

export function renderNativeAdminAccess(
  context: Omit<AgentAccessContext, "namespaceId"> & {
    deniedReads?: {
      has(path: string): boolean;
      remember(path: string): void;
      forget?(path: string): void;
    };
  },
  path: string,
  // The caller's latest advisory Agent operate/administer answer; undefined when unknown.
  browserAccessAllowed?: () => Promise<boolean | undefined>,
  options?: {
    retryDenied?: boolean;
    showDenied?: boolean;
    versionLabel?(): string;
    recovery?(availability: Availability): HTMLElement | null;
    // False when the caller may not save the Agent's Configuration; undefined when unknown.
    configurationEditable?(): boolean | undefined;
    compact?(): boolean;
  },
) {
  const showDenied = options?.showDenied ?? false;
  const statusPath = `${path}/native-admin`;
  const status = element(
    "p",
    { id: "native-admin-availability", className: "hint", role: "status" },
    "Checking access…",
  );
  const error = element("p", { id: "native-admin-error", className: "error", role: "alert" });
  const target = element("p", { id: "native-admin-target", className: "native-admin-target" });
  // aria-disabled, not disabled: the control stays in the Tab order, so a keyboard user reaches
  // the reason it describes (finding 2714). It has no action.
  const unavailable = button("Open Agent UI", () => {}, {
    tone: "primary",
    className: "agent-ui-unavailable",
    "aria-disabled": "true",
    hidden: true,
    "aria-describedby": `${status.id} ${error.id}`,
  });
  const recovery = element("div", { className: "native-admin-recovery" });
  const launch = element(
    "a",
    {
      className: "button button--primary agent-ui-launch",
      target: "_blank",
      rel: "noopener noreferrer",
      "aria-describedby": "native-admin-target native-admin-scope",
      hidden: true,
    },
    "Open Agent UI",
    element("span", { "aria-hidden": "true" }, "↗"),
  );
  const reload = button("Refresh access", () => void load({ retryDenied: failed || showDenied }), {
    className: "overview-text-button",
  });
  const scope = element(
    "p",
    { id: "native-admin-scope" },
    "Full Agent administration, including conversations and accessible credentials.",
  );
  const caution = element("p", { id: "native-admin-warning" }, warning);
  const section = element(
    "section",
    { className: "native-admin-access", "aria-label": "Agent browser access" },
    target,
    scope,
    caution,
    status,
    error,
    reload,
    recovery,
  );

  let current: Availability | undefined;
  let compact = false;
  let launching = false;
  launch.addEventListener("click", (event) => {
    if (current?.status !== "available" || current.sessionMode !== "host-only-exchange") {
      return;
    }
    event.preventDefault();
    if (!launching) {
      void openBoundSession();
    }
  });

  async function openBoundSession() {
    const target = `occ-native-${crypto.randomUUID()}`;
    const popup = window.open("about:blank", target);
    if (!popup) {
      error.textContent = "Allow popups for this console, then open the Agent again.";
      section.hidden = false;
      return;
    }
    launching = true;
    error.textContent = "";
    section.hidden = false;
    status.hidden = false;
    status.textContent = "Opening a secure Agent session…";
    let receive: ((event: MessageEvent) => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const intent = responseFields(
        await context.request(`${statusPath}/launch`, { method: "POST", body: {} }),
      );
      const { origin, intentId, landingUrl } = intent;
      if (
        typeof origin !== "string" ||
        typeof intentId !== "string" ||
        typeof landingUrl !== "string" ||
        new URL(landingUrl).origin !== origin
      ) {
        throw new Error("Invalid native administration launch response");
      }
      if (!context.isCurrent()) {
        popup.close();
        return;
      }
      const challenge = await new Promise<string>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Launch expired. Open the Agent again.")), 60000);
        receive = (event) => {
          if (
            event.origin !== origin ||
            event.source !== popup ||
            event.data?.intentId !== intentId
          ) {
            return;
          }
          if (event.data.type === "occ-native-ready") {
            popup.postMessage({ type: "occ-native-challenge", intentId }, origin);
          } else if (
            event.data.type === "occ-native-bound" &&
            typeof event.data.challenge === "string" &&
            /^[A-Za-z0-9_-]{43}$/.test(event.data.challenge)
          ) {
            resolve(event.data.challenge);
          }
        };
        window.addEventListener("message", receive);
        popup.location.replace(landingUrl);
      });
      if (receive) {
        window.removeEventListener("message", receive);
      }
      clearTimeout(timer);
      if (!context.isCurrent()) {
        popup.close();
        return;
      }
      const exchange = responseFields(
        await context.request(`${statusPath}/confirm`, {
          method: "POST",
          body: { intentId, challenge },
        }),
      );
      if (!context.isCurrent()) {
        popup.close();
        return;
      }
      const redemption = new URL(String(exchange.redeemUrl));
      if (
        exchange.intentId !== intentId ||
        typeof exchange.exchange !== "string" ||
        redemption.origin !== origin ||
        redemption.pathname !== "/__occ/native-admin/redeem" ||
        redemption.search ||
        redemption.hash
      ) {
        throw new Error("Launch could not be confirmed. Open the Agent again.");
      }
      const form = element("form", {
        method: "POST",
        action: redemption.href,
        target,
        hidden: true,
      });
      for (const [name, value] of Object.entries({
        intentId,
        exchange: exchange.exchange,
      })) {
        form.append(element("input", { type: "hidden", name, value }));
      }
      document.body.append(form);
      form.submit();
      form.remove();
      status.textContent =
        "Agent session opened. If access expires, open it again from this console.";
    } catch (cause) {
      popup.close();
      if (context.isCurrent()) {
        error.textContent = message(requestFailure(cause));
        status.textContent = "Open the Agent again to start a fresh launch.";
      }
    } finally {
      clearTimeout(timer);
      if (receive) {
        window.removeEventListener("message", receive);
      }
      launching = false;
    }
  }

  // A failed read other than a denial keeps the card, its error and Refresh visible.
  let failed = false;
  let pending = false;
  // A refocus can revoke a mode while a previously denied status is being retried.
  let retryModes: Set<"admin" | "chat"> | undefined;
  // A refresh that arrives during a read may predate the change it reports; read once more.
  let rereadAfterPending = false;

  function permitsRetry(availability?: Availability) {
    if (!retryModes) {
      return true;
    }
    return availability?.status === "available"
      ? retryModes.has(availability.mode)
      : retryModes.size > 0;
  }

  function hideAccess() {
    current = undefined;
    failed = false;
    status.textContent = "";
    error.textContent = "";
  }

  function updateControls() {
    // aria-disabled, not disabled: disabling the focused button drops keyboard focus to the page.
    // load() already ignores activation while a read is pending.
    reload.setAttribute("aria-disabled", String(pending));
    // The launch link and the unavailable button take turns in one place. A swap would hide the
    // one with focus and drop focus to the page, so the other takes it (finding 2880).
    compact = options?.compact?.() === true;
    const focused = [launch, unavailable, reload].find(
      (control) => control === document.activeElement,
    );
    const url = !pending && current?.status === "available" ? current.url : undefined;
    launch.hidden = url === undefined;
    if (url === undefined) {
      launch.removeAttribute("href");
    } else {
      launch.href =
        current?.status === "available" && current.sessionMode === "host-only-exchange" ? "#" : url;
    }
    scope.hidden = compact || launch.hidden;
    const chat = current?.status === "available" && current.mode === "chat";
    const launchLabel = chat ? "Open chat" : "Open Agent UI";
    launch.replaceChildren(
      document.createTextNode(launchLabel),
      element("span", { "aria-hidden": "true" }, "↗"),
    );
    setText(unavailable, launchLabel);
    setText(
      scope,
      chat
        ? "Chat with this Agent and manage its conversations. Conversations use the Agent’s shared workspace."
        : "Full Agent administration, including conversations and accessible credentials.",
    );
    caution.hidden = launch.hidden || chat;
    const description = [target, scope, caution]
      .filter((node) => (node === target ? !compact && !launch.hidden : !node.hidden))
      .map((node) => node.id)
      .join(" ");
    if (description) {
      launch.setAttribute("aria-describedby", description);
    } else {
      launch.removeAttribute("aria-describedby");
    }
    status.hidden = !launch.hidden || compact;
    reload.hidden = compact && !failed;
    section.hidden = compact
      ? !failed && !error.textContent && !launching && caution.hidden
      : !failed &&
        (current === undefined ||
          (!showDenied && (current.status === "disabled" || current.status === "denied")));
    unavailable.hidden = compact || section.hidden || !launch.hidden;
    const replacement = focused === launch ? unavailable : launch;
    if (focused?.hidden && !replacement.hidden) {
      replacement.focus({ preventScroll: true });
    }
    target.hidden = compact || launch.hidden;
    updateTarget();
    const nextRecovery = current && launch.hidden ? options?.recovery?.(current) : null;
    // An unchanged recovery link keeps focus if the reader moved there during the access read.
    const shownRecovery = recovery.firstElementChild;
    if (nextRecovery ? !nextRecovery.isEqualNode(shownRecovery) : shownRecovery !== null) {
      recovery.replaceChildren(...(nextRecovery ? [nextRecovery] : []));
    }
  }
  function updateTarget() {
    // Deployment polls call this too; an unchanged line is left untouched.
    setText(
      target,
      `Opens selected version · ${options?.versionLabel?.() ?? "current version"} in a new tab.`,
    );
  }

  async function load({ retryDenied = false } = {}) {
    if (!context.isCurrent() || pending) {
      return;
    }
    // A 403 is audited. Passive updates must neither retry it nor hide a failed manual retry.
    const denied = context.deniedReads?.has(statusPath);
    if (denied && !retryDenied) {
      current = showDenied ? { status: "denied" } : undefined;
      status.textContent = showDenied ? unavailableText({ status: "denied" }, true) : "";
      updateControls();
      return;
    }
    pending = true;
    retryModes = denied ? new Set(["admin", "chat"]) : undefined;
    error.textContent = "";
    status.textContent = "Checking access…";
    updateControls();
    try {
      // An unknown answer permits a first read. Retrying a denial needs operate or administer.
      const allowed = await browserAccessAllowed?.();
      if (!context.isCurrent()) {
        return;
      }
      // The recovery panel has no Agent detail permissions. Its explicit Refresh
      // asks the server to authorize native access again.
      if (!permitsRetry() || allowed === false || (denied && !showDenied && allowed !== true)) {
        hideAccess();
        return;
      }
      const result = await context.request(statusPath);
      if (!context.isCurrent()) {
        return;
      }
      const availability = readAvailability(result);
      if (!permitsRetry(availability)) {
        hideAccess();
        return;
      }
      current = availability;
      if (denied) {
        context.deniedReads?.forget?.(statusPath);
      }
      failed = false;
      if (current.status === "available") {
        status.textContent = "Browser access is available for this Agent’s current version.";
      } else if (current.status === "disabled" || current.status === "denied") {
        status.textContent = showDenied
          ? unavailableText(current, options?.configurationEditable?.() !== false)
          : "";
      } else {
        status.textContent = unavailableText(current, options?.configurationEditable?.() !== false);
      }
    } catch (cause) {
      if (!context.isCurrent()) {
        return;
      }
      const { status: failureStatus } = requestFailure(cause);
      if (failureStatus === 401) {
        context.onExpired();
        return;
      }
      if (failureStatus === 403) {
        context.deniedReads?.remember(statusPath);
      }
      if (!permitsRetry()) {
        hideAccess();
        return;
      }
      failed = failureStatus !== 403;
      current = showDenied && failureStatus === 403 ? { status: "denied" } : undefined;
      status.textContent = current?.status === "denied" ? unavailableText(current, true) : "";
      error.textContent = failureStatus === 403 ? "" : message(cause);
    } finally {
      if (context.isCurrent()) {
        retryModes = undefined;
        pending = false;
        updateControls();
        if (rereadAfterPending) {
          rereadAfterPending = false;
          void load();
        }
      }
    }
  }

  // Reread once after a serving change or a change to the available launch mode.
  function refresh() {
    if (pending) {
      rereadAfterPending = true;
      return;
    }
    void load();
  }

  return {
    section,
    launch,
    unavailable,
    updateTarget,
    updatePresentation() {
      if (compact !== (options?.compact?.() === true)) {
        updateControls();
      }
    },
    ready: load({ retryDenied: options?.retryDenied ?? false }),
    applyPermissions({ administer, operate }: { administer: boolean; operate: boolean }) {
      launch.inert = !administer && !operate;
      const modeRevoked =
        compact &&
        current?.status === "available" &&
        (current.mode === "admin" ? !administer : !operate);
      if (modeRevoked) {
        hideAccess();
        updateControls();
      }
      // The Controller offers admin first. A revoked mode needs a new status response.
      if (!administer) {
        retryModes?.delete("admin");
      }
      if (administer || !operate) {
        retryModes?.delete("chat");
      }
      if (modeRevoked && (administer || operate)) {
        refresh();
      }
    },
    refresh,
  };
}
