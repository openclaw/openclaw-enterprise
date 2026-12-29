import type { BackendSummary, Namespace } from "@openclaw-enterprise/contracts";
import { NAMESPACE_UNAVAILABLE } from "./agents/access-reasons.mjs";
import { button, element, focusSaveOutcome, requestIdLine, setUnavailable } from "./dom.mjs";
import {
  connectionTemplatesPage,
  credentialClientsPage,
  modelProvidersPage,
  namespacePage,
  type createNavigation,
  type pages,
} from "./navigation.mjs";

interface Account {
  name: string;
  email: string;
}

export interface ShellState {
  debug: boolean;
  session: { user: Account } | null;
  namespaces: readonly Namespace[];
  namespaceId: string | null;
  observabilityUrl: string | null;
  installationAdmin: boolean;
  namespaceAdmissionPending?: boolean;
  recovery?: boolean;
  page?: { agentId: string; creating?: never } | { creating: true; agentId?: never } | null;
}

type Navigation = ReturnType<typeof createNavigation>;
type ShellOptions = Pick<Navigation, "route" | "pageUrl" | "navigate"> & {
  app: HTMLElement;
  pages: typeof pages;
  loadPage(options?: { fromRefresh: true }): void;
  logout(): void;
};

type LeaveGuard = (options?: {
  pendingOnly?: true;
  refresh?: true;
  focusFeedback?: (feedback: HTMLElement) => void;
}) => boolean;

export function brandContents(placement: "navigation" | "sign-in") {
  const displayName =
    document.querySelector<HTMLMetaElement>('meta[name="occ-console-display-name"]')?.content ??
    "OpenClaw Enterprise";
  const mascot = "/console/oce-mascot.png";
  const src =
    document.querySelector<HTMLMetaElement>('meta[name="occ-console-logo"]')?.content ?? mascot;
  const size = placement === "navigation" ? "48" : "40";
  const image = element("img", { src, alt: "", width: size, height: size });
  const logo =
    placement === "navigation" && src === mascot
      ? element(
          "picture",
          { className: "brand-mascot" },
          element("source", {
            media: "(forced-colors: none)",
            srcset: "/console/oce-mascot-inverse.png",
          }),
          image,
        )
      : image;
  return [logo, element("span", { className: "brand-name", title: displayName }, displayName)];
}

// The page panel's sentence that says why no Namespace can be selected. The header's disabled
// selector is described by it (finding D749); the panel renders below the header afterwards.
export const NAMESPACE_ACCESS_REASON_ID = "namespace-access-reason";

export function panel(
  target: HTMLElement,
  title: string | HTMLElement,
  description: string,
  actionLabel?: string,
  action?: () => void,
  requestId?: string | null,
) {
  target.replaceChildren(
    element(
      "section",
      { className: "state-panel", role: "status" },
      element("h2", {}, title),
      element("p", {}, description),
      requestId ? requestIdLine(requestId) : null,
      action ? button(actionLabel, action) : null,
    ),
  );
}

export function loadingPanel(target: HTMLElement, description: string) {
  panel(target, element("span", { className: "progress-label" }, "Loading…"), description);
}

function menuItems(menu: HTMLElement) {
  return [
    ...menu.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]'),
  ].filter((item) => item.closest('[role="menu"]') === menu && !item.closest("[hidden]"));
}

function enableMenuKeys(menu: HTMLElement, close: () => void) {
  menu.addEventListener("keydown", (event) => {
    if (!(event.target instanceof Element) || event.target.closest('[role="menu"]') !== menu) {
      return;
    }
    const items = menuItems(menu);
    const index = items.findIndex((item) => item === document.activeElement);
    let next: number | undefined;
    if (event.key === "ArrowDown") {
      next = (index + 1) % items.length;
    }
    if (event.key === "ArrowUp") {
      next = (index - 1 + items.length) % items.length;
    }
    if (event.key === "Home") {
      next = 0;
    }
    if (event.key === "End") {
      next = items.length - 1;
    }
    if (next !== undefined && items.length) {
      event.preventDefault();
      items[next]?.focus();
    }
    if (event.key === "Escape" || event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  });
  menu.addEventListener("focusin", (event) => {
    for (const item of menuItems(menu)) {
      item.tabIndex = item === event.target ? 0 : -1;
    }
  });
}

export function sorted<T extends { id: string; name?: string }>(items: readonly T[]) {
  return [...items].sort(
    (a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id) || a.id.localeCompare(b.id),
  );
}

const backendTypes = {
  github: "GitHub",
  chatgpt: "ChatGPT",
  openshell: "OpenShell",
} satisfies Record<BackendSummary["type"], string>;

// Initials for the account avatar: the first letters of the first and last words of the
// name, or of the email when the account has no name.
export function initials(user: Partial<Account> | null | undefined) {
  const words = (user?.name ?? "").trim().split(/\s+/).filter(Boolean);
  const letters = words
    .filter((_, index) => index === 0 || index === words.length - 1)
    .map((word) => [...word][0]);
  return (letters.join("") || [...(user?.email ?? "")][0] || "?").toUpperCase();
}

export function createShell({
  app,
  pages,
  route,
  pageUrl,
  navigate,
  loadPage,
  logout,
}: ShellOptions) {
  let session: ShellState["session"] = null;
  let namespaces: readonly Namespace[] = [];
  let namespaceId: string | null = null;
  let observabilityUrl: string | null = null;
  // The shown shell's Observability link, if any.
  let observabilityLink: HTMLAnchorElement | null = null;
  let menuControls: ReturnType<typeof createAccountMenus> | null = null;
  let drawerControls: {
    shell: HTMLElement;
    sidebar: HTMLElement;
    toggle: HTMLButtonElement;
    close(focus?: boolean): void;
  } | null = null;
  let namespaceSelect: HTMLSelectElement | null = null;
  let namespaceAdmissionPending = true;
  // Whether the shown page refuses to be left yet; it then says why (finding 1902).
  let refuseLeave: LeaveGuard = () => false;
  const mobileLayout = window.matchMedia("(max-width: 760px)");

  function focusLeaveFeedback(feedback: HTMLElement) {
    // The drawer makes the page inert. Close it without returning focus to its toggle.
    if (drawerControls?.shell.classList.contains("drawer-open")) {
      drawerControls.close(false);
    }
    focusSaveOutcome(document.body, [], feedback);
  }

  mobileLayout.addEventListener("change", (event) => {
    // The account menu of the layout being left is hidden; close it so it doesn't reappear open.
    menuControls?.close();
    if (!event.matches) {
      drawerControls?.close(false);
    }
  });

  function externalLinkIcon() {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "external-link-icon");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute(
      "d",
      "M15 3h6v6m0-6L10 14m11-1v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6",
    );
    svg.append(path);
    return svg;
  }

  // Navigation and drawer controls share a 24-unit drawing grid.
  function lineIcon(d: string) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "line-icon");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.append(path);
    return svg;
  }

  // A second action sits beside the first, for example Sign out next to Retry: this panel has
  // no account menu (finding 1894).
  function publicPanel(
    title: string,
    description: string,
    actionLabel?: string,
    action?: () => void,
    secondary?: { label: string; action: () => void },
  ) {
    menuControls = null;
    drawerControls = null;
    const primary = action ? button(actionLabel, action) : null;
    app.replaceChildren(
      element(
        "main",
        { className: "auth" },
        element("p", { className: "brand" }, ...brandContents("sign-in")),
        element("h1", {}, title),
        element("p", { role: "status", className: "muted" }, description),
        secondary
          ? element(
              "div",
              { className: "status-actions" },
              primary,
              button(secondary.label, secondary.action),
            )
          : primary,
      ),
    );
  }

  function accountControl({
    id,
    rootClass,
    toggle,
    menuFirst,
  }: {
    id: string;
    rootClass: string;
    toggle: HTMLButtonElement;
    menuFirst: boolean;
  }) {
    const account = element("div", { className: rootClass });
    const menu = element("div", {
      className: "menu",
      id,
      role: "menu",
      "aria-label": "Account",
      hidden: "",
    });
    toggle.setAttribute("aria-haspopup", "menu");
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-controls", id);
    toggle.addEventListener("click", () => (menu.hidden ? openAccount() : closeAccount()));
    function closeAccount(focus = true) {
      menu.hidden = true;
      toggle.setAttribute("aria-expanded", "false");
      if (focus) {
        toggle.focus();
      }
    }
    function openAccount(focus = true) {
      menu.hidden = false;
      toggle.setAttribute("aria-expanded", "true");
      if (focus) {
        menuItems(menu)[0]?.focus();
      }
    }
    toggle.addEventListener("keydown", (event) => {
      if (["ArrowDown", "ArrowUp"].includes(event.key)) {
        event.preventDefault();
        openAccount();
      }
    });
    enableMenuKeys(menu, closeAccount);
    menu.append(
      button(
        "Settings",
        () => {
          if (refuseLeave({ focusFeedback: focusLeaveFeedback })) {
            // Restore the toggle only if the guard left focus in the menu.
            closeAccount(menu.contains(document.activeElement));
            return;
          }
          navigate("settings");
        },
        { role: "menuitem", tabindex: "-1" },
      ),
      button("Sign out", () => void logout(), { role: "menuitem", tabindex: "-1" }),
    );
    account.append(...(menuFirst ? [menu, toggle] : [toggle, menu]));
    account.addEventListener("focusout", (event) => {
      if (event.relatedTarget instanceof Node && !account.contains(event.relatedTarget)) {
        closeAccount(false);
      }
    });
    return { account, close: () => closeAccount(false) };
  }

  function createAccountMenus(user: Account) {
    const name = user?.name || user?.email || "Account";
    // The sidebar's account row: avatar, name and email. At phone width the sidebar is the
    // navigation drawer, so the top bar's avatar opens its own copy of the menu.
    const toggle = element(
      "button",
      { type: "button", className: "account-toggle" },
      element("span", { className: "account-avatar", "aria-hidden": "true" }, initials(user)),
      element(
        "span",
        { className: "account-text" },
        element("span", { className: "account-name" }, name),
        // Flex items drop this space visually; it keeps the name and email apart in the
        // button's accessible name.
        user?.email && user.email !== name ? " " : null,
        user?.email && user.email !== name
          ? element("span", { className: "account-email" }, user.email)
          : null,
      ),
      element("span", { className: "account-chevron", "aria-hidden": "true" }, "⌃"),
    );
    const avatar = element(
      "button",
      { type: "button", className: "topbar-avatar", "aria-label": `Account: ${name}` },
      element("span", { className: "account-avatar", "aria-hidden": "true" }, initials(user)),
    );
    const side = accountControl({
      id: "account-menu",
      rootClass: "account",
      toggle,
      menuFirst: true,
    });
    const top = accountControl({
      id: "account-menu-top",
      rootClass: "topbar-account",
      toggle: avatar,
      menuFirst: false,
    });
    return {
      side,
      top,
      contains: (node: Node | null) => side.account.contains(node) || top.account.contains(node),
      close: () => {
        side.close();
        top.close();
      },
    };
  }

  // A reader with no Namespace sees a panel whose sentence says why the selector is disabled
  // (finding D749). Only a shown panel in the selector's own shell describes it: on any other
  // page, such as Backends, or while a new shell is still being built, the selector names no
  // reason that is not there. While that panel shows, the selector stays in the Tab order,
  // described by it (finding 2936); otherwise it is natively disabled, even with focus.
  function describeNamespaceSelector(select: HTMLSelectElement) {
    const unavailable = namespaceAdmissionPending || !session || namespaces.length === 0;
    const reason =
      session && !namespaceAdmissionPending && namespaces.length === 0
        ? // The page view may still be detached from the document while it renders.
          (select.closest(".shell")?.querySelector<HTMLElement>(`#${NAMESPACE_ACCESS_REASON_ID}`) ??
          null)
        : null;
    setUnavailable(select, unavailable && reason !== null, reason);
    if (unavailable && reason === null) {
      select.disabled = true;
    }
  }

  function updateNamespaceSelector(select: HTMLSelectElement) {
    const readable = namespaceAdmissionPending ? [] : namespaces;
    describeNamespaceSelector(select);
    select.replaceChildren();
    if (!readable.some((item) => item.id === namespaceId)) {
      // Once this session knows the Namespace list, admission names the selection instead of
      // flashing "Checking access…"; the choices stay hidden until access is confirmed.
      let placeholder = namespaceAdmissionPending
        ? (namespaces.find((item) => item.id === namespaceId)?.name ?? "Checking access…")
        : "Checking access…";
      if (session && !namespaceAdmissionPending) {
        // The page's panel names the missing access; the disabled selector only says it is empty
        // (finding 2371). Its "Namespace" label already names the kind, so the compact control
        // fits the whole word (finding 2423).
        placeholder = namespaceId === null ? "None" : "Unavailable";
      }
      select.append(element("option", { value: "", disabled: true, selected: true }, placeholder));
    }
    for (const item of readable) {
      select.append(
        element("option", { value: item.id, selected: item.id === namespaceId }, item.name),
      );
    }
  }

  // The page header's selector is compact (UX spec 3.2): one 32 px control whose label sits
  // inside it as a muted prefix. The Namespace recovery panel keeps the full-size field.
  function namespaceSelector(label = "Namespace", { compact = false } = {}) {
    const select = element("select", { id: "namespace-selector" });
    namespaceSelect = select;
    updateNamespaceSelector(select);
    select.addEventListener("change", () => {
      if (
        namespaceAdmissionPending ||
        select !== namespaceSelect ||
        !namespaces.some((item) => item.id === select.value)
      ) {
        return;
      }
      // A page that cannot be left yet keeps its Namespace and says why (finding 1902).
      if (refuseLeave({ focusFeedback: focusLeaveFeedback })) {
        select.value = namespaceId ?? "";
        return;
      }
      navigate(route().feature, select.value);
    });
    return element(
      "div",
      {
        className: compact
          ? "namespace-selector namespace-selector--compact"
          : "namespace-selector",
      },
      element("label", { for: "namespace-selector" }, label),
      select,
    );
  }

  function copyIcon() {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "copy-icon");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const back = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    for (const [name, value] of Object.entries({ x: 9, y: 9, width: 12, height: 12, rx: 2 })) {
      back.setAttribute(name, String(value));
    }
    const front = document.createElementNS("http://www.w3.org/2000/svg", "path");
    front.setAttribute("d", "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1");
    svg.append(back, front);
    return svg;
  }

  // If the clipboard is unavailable, select the ID when the reader is still at the copy action.
  function agentIdentity(agentId: string) {
    const id = element("span", { className: "resource-id", title: "Agent ID" }, agentId);
    const feedback = element("span", { className: "page-meta-copied" });
    const status = element("span", { role: "status" }, feedback);
    const isIdSelection = (selection: Selection | null) =>
      selection !== null &&
      selection.rangeCount === 1 &&
      id.contains(selection.anchorNode) &&
      id.contains(selection.focusNode) &&
      selection.toString() === agentId;
    let clearFeedback: number | undefined;
    let latestCopy = 0;
    const copy = button(
      "",
      async () => {
        const attempt = ++latestCopy;
        clearTimeout(clearFeedback);
        feedback.textContent = "";

        // The Selection is live; remember its positions before waiting for the clipboard.
        const focus = document.activeElement;
        const { anchorNode, anchorOffset, focusNode, focusOffset, rangeCount } =
          document.getSelection() ?? {};
        let copied = false;
        try {
          if (typeof navigator.clipboard?.writeText === "function") {
            await navigator.clipboard.writeText(agentId);
            copied = true;
          }
        } catch {
          // Fall back to manual copying when the browser rejects the write.
        }
        if (attempt !== latestCopy || !id.isConnected) {
          return;
        }
        if (copied) {
          feedback.textContent = "Copied";
          clearFeedback = window.setTimeout(() => {
            feedback.textContent = "";
          }, 2000);
          return;
        }

        const selection = document.getSelection();
        if (isIdSelection(selection)) {
          feedback.textContent = "Copy selection";
          return;
        }

        // Text controls can keep a selection outside the document Selection, including on click.
        const focusIsEditable =
          focus instanceof HTMLInputElement ||
          focus instanceof HTMLTextAreaElement ||
          (focus instanceof HTMLElement && focus.isContentEditable);
        if (
          selection &&
          document.activeElement === focus &&
          !focusIsEditable &&
          selection.rangeCount <= 1 &&
          selection.rangeCount === rangeCount &&
          selection.anchorNode === anchorNode &&
          selection.anchorOffset === anchorOffset &&
          selection.focusNode === focusNode &&
          selection.focusOffset === focusOffset
        ) {
          selection.selectAllChildren(id);
          if (isIdSelection(selection)) {
            feedback.textContent = "Copy selection";
            return;
          }
        }
        feedback.textContent = "Copy the ID manually";
      },
      {
        tone: "ghost",
        size: "sm",
        className: "page-meta-copy",
        "aria-label": "Copy Agent ID",
        title: "Copy Agent ID",
      },
    );
    copy.style.flexShrink = "0";
    copy.append(copyIcon());
    return element(
      "span",
      { className: "page-meta-id" },
      element("span", { className: "page-meta-id-controls" }, id, copy),
      status,
    );
  }

  // ← Agents on an Agent's page and on Create Agent. A page that cannot be left yet (an open
  // draft editor, a write in flight) keeps the reader and says why (findings 1902, 1937).
  function backToAgents() {
    const back = element(
      "a",
      { href: pageUrl("agents"), className: "button button--ghost button--sm page-back" },
      "← Agents",
    );
    back.addEventListener("click", (event) => {
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      event.preventDefault();
      if (refuseLeave({ focusFeedback: focusLeaveFeedback })) {
        return;
      }
      navigate("agents");
    });
    return back;
  }

  function updateNamespaces(readable: readonly Namespace[], { preservePageScope = false } = {}) {
    if (!namespaceSelect?.isConnected) {
      return;
    }
    if (
      !namespaceAdmissionPending &&
      readable.length === namespaces.length &&
      readable.every(
        (item, index) => item.id === namespaces[index]?.id && item.name === namespaces[index].name,
      )
    ) {
      return;
    }
    namespaces = readable;
    namespaceAdmissionPending = false;
    updateNamespaceSelector(namespaceSelect);
    if (preservePageScope) {
      return;
    }
    const scope = app.querySelector(".content .scope");
    if (scope && namespacePage(route().feature, false)) {
      scope.textContent = `Namespace · ${readable.find((item) => item.id === namespaceId)?.name ?? "No available selection"}`;
    }
  }

  function renderShell(feature: keyof typeof pages, state: ShellState) {
    ({
      session,
      namespaces,
      namespaceId,
      observabilityUrl,
      namespaceAdmissionPending = true,
    } = state);
    // An Agent's page ({ agentId }) or Create Agent ({ creating: true }): ← Agents above the
    // title, and the ID and Namespace in a meta row under it (UX spec 3.2).
    const subpage = feature === "agents" && state.page ? state.page : null;
    // A page held during a navigation shows Namespace recovery only if it already did.
    const recovery = state.recovery ?? true;
    const focused = document.activeElement;
    // After admission the reader can Tab to the header's selector while the page read runs.
    const focusedNamespace =
      focused === namespaceSelect && namespaceSelect?.closest(".page-header")
        ? namespaceSelect.value
        : null;
    namespaceSelect = null;
    // Moving the retained menu into the new sidebar detaches it; give focus back afterwards.
    const menuFocus =
      focused instanceof HTMLElement && menuControls?.contains(focused) ? focused : null;
    // Like the menu, a mobile drawer opened between a page load's two renders stays open.
    // After reset() or publicPanel(), or in a render without a session, it starts closed.
    const drawerOpen =
      Boolean(session) &&
      mobileLayout.matches &&
      Boolean(drawerControls?.shell.classList.contains("drawer-open"));
    const drawerFocus =
      drawerOpen && !menuFocus && drawerControls?.sidebar.contains(focused) ? focused : null;
    // The closed drawer's toggle is outside the sidebar but belongs to the same load.
    const drawerToggleFocused = !drawerOpen && focused === drawerControls?.toggle;
    // Focus the person moved to a sidebar control during a load stays on it through the load's
    // later renders (loading, then the page). reset() runs as each load starts, so the first
    // render keeps none.
    const sidebarFocus =
      !drawerOpen && !menuFocus && drawerControls?.sidebar.contains(focused) ? focused : null;
    // A load renders a preview, then the page. Reuse its menus so one opened in between stays
    // usable. Navigation, publicPanel() and a render without a session start with closed menus.
    menuControls = session ? (menuControls ?? createAccountMenus(session.user)) : null;
    const nav = element("nav", { className: "nav", "aria-label": "Main navigation" });
    function followPage(link: HTMLAnchorElement, name: keyof typeof pages) {
      link.addEventListener("click", (event) => {
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        ) {
          return;
        }
        event.preventDefault();
        // A page waiting on a write stays and says why, as ← Agents does (finding 1937). On a
        // phone the drawer closes, so the reason is not hidden behind it.
        if (refuseLeave({ pendingOnly: true, focusFeedback: focusLeaveFeedback })) {
          if (drawerControls?.shell.classList.contains("drawer-open")) {
            drawerControls.close();
          }
          return;
        }
        navigate(name);
      });
    }
    const credentialSection =
      feature === connectionTemplatesPage || feature === credentialClientsPage;
    const icons = {
      agents:
        "M12 3v3M4 9a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3z M9 11v2m6-2v2M2 12v3m20-3v3",
      plugins: "M8 3h8v4a3 3 0 1 1 0 6v4h-4a3 3 0 1 1-6 0H3v-5a3 3 0 1 0 0-6V3z",
      [modelProvidersPage]: "M4 4h16v6H4zM4 14h16v6H4zM7 7h.01M7 17h.01",
      credentials: "M15 14a6 6 0 1 0-5-5l-7 7v5h5v-3h3v-3l1.5-1.5Q14 14 15 14z M17 7h.01",
      namespaces: "m3 7 9-5 9 5-9 5z M3 12l9 5 9-5M3 17l9 5 9-5",
    };
    for (const name of [
      "agents",
      "plugins",
      modelProvidersPage,
      "credentials",
      "namespaces",
    ] as const) {
      const link = element(
        "a",
        {
          href: pageUrl(name),
          "data-nav": name,
          ...(feature === name || (credentialSection && name === "credentials")
            ? { "aria-current": "page" }
            : {}),
        },
        lineIcon(icons[name]),
        pages[name],
      );
      followPage(link, name);
      nav.append(link);
    }
    observabilityLink = null;
    if (session && observabilityUrl) {
      observabilityLink = element(
        "a",
        {
          href: observabilityUrl,
          target: "_blank",
          rel: "noopener noreferrer",
        },
        lineIcon("M2 12h5l3-8 4 16 3-8h5"),
        "Observability",
        externalLinkIcon(),
      );
      nav.append(observabilityLink);
    }
    const revision =
      document.querySelector<HTMLMetaElement>('meta[name="occ-build-revision"]')?.content ?? "";
    const knownRevision = /^[a-f0-9]{40}$/.test(revision);
    const debug = state.debug;
    const diagnostics =
      debug && session
        ? element(
            "section",
            {
              className: "runtime-debug",
              "aria-label": "Build and runtime images",
            },
            element("h2", {}, "Debug"),
            element("p", {}, "OCE commit"),
            element("code", {}, knownRevision ? revision : "Unavailable (development build)"),
          )
        : null;
    const sidebar = element(
      "aside",
      { className: "sidebar", id: "navigation-drawer" },
      element(
        "p",
        { className: "brand" },
        ...brandContents("navigation"),
        debug
          ? element(
              "span",
              {
                className: "occ-version",
                title: knownRevision
                  ? `Control plane commit ${revision}`
                  : "Control plane build revision unavailable",
              },
              knownRevision ? revision.slice(0, 8) : "dev",
            )
          : null,
      ),
      nav,
      diagnostics,
      menuControls?.side.account,
    );
    const main = element("main", { className: "content", id: "main" });
    const selected = namespaces.find((item) => item.id === namespaceId);
    const providerAdmin = feature === modelProvidersPage && state.installationAdmin;
    const namespaceScoped = namespacePage(feature, state.installationAdmin) !== null;
    const scope =
      credentialSection || namespaceScoped
        ? `Namespace · ${selected?.name ?? (session && !namespaceAdmissionPending ? "No available selection" : "Checking access")}`
        : feature === "plugins" && selected
          ? "Installation and selected Namespace"
          : feature === "settings"
            ? "Your account"
            : feature === "backends"
              ? "Installation-wide · Experimental"
              : "Installation-wide";

    const scopeSelector =
      feature === "namespaces" || feature === "settings" || providerAdmin
        ? null
        : namespaceSelector("Namespace", { compact: true });
    // Refresh rebuilds the page: one whose write must finish here stays and says why.
    const refresh = button(
      "Refresh",
      () => void (refuseLeave({ refresh: true }) || loadPage({ fromRefresh: true })),
      {
        tone: "ghost",
        size: "sm",
      },
    );
    refresh.disabled = true;
    const heading = element(
      "h1",
      { tabindex: "-1" },
      subpage?.agentId ? "Agent details" : pages[feature],
    );
    const actions = element(
      "div",
      { className: "page-actions" },
      subpage ? null : scopeSelector,
      feature === "settings" ? null : refresh,
    );
    const header = subpage
      ? element(
          "header",
          {
            className: `page-header page-header--subpage ${subpage.agentId ? "page-header--agent" : "page-header--create"}`,
          },
          backToAgents(),
          heading,
          actions,
          element(
            "div",
            { className: "page-meta" },
            subpage.agentId ? agentIdentity(subpage.agentId) : null,
            scopeSelector,
          ),
        )
      : element(
          "header",
          { className: "page-header" },
          element(
            "div",
            { className: "page-title" },
            heading,
            element("p", { className: "scope" }, scope),
          ),
          actions,
        );
    const view = element("div", { "aria-live": "polite", "aria-busy": "true" });
    main.append(header);
    if (feature === "credentials" || credentialSection) {
      const sections = element("nav", {
        className: "credential-tabs",
        "aria-label": "Credential sections",
      });
      const tabs = [
        ["credentials", "Credentials"],
        [connectionTemplatesPage, "Connection templates"],
        [credentialClientsPage, "Credential clients"],
      ] as const;
      for (const [name, label] of tabs) {
        if (
          (name === connectionTemplatesPage || name === credentialClientsPage) &&
          !state.installationAdmin
        ) {
          continue;
        }
        const link = element(
          "a",
          {
            href: pageUrl(name),
            "data-nav": name,
            ...(feature === name ? { "aria-current": "page" } : {}),
          },
          label,
        );
        followPage(link, name);
        sections.append(link);
      }
      main.append(sections);
    }
    if (recovery && session && !namespaceScoped && namespaceId !== null && !selected) {
      if (feature === "namespaces" && namespaces.length) {
        main.append(
          element(
            "section",
            { className: "state-panel namespace-recovery", role: "status" },
            element("h2", {}, "Namespace unavailable"),
            // The reason Agents and Credentials give for the same unreadable ID (finding 2956).
            element("p", {}, `${NAMESPACE_UNAVAILABLE}. Choose another Namespace.`),
            namespaceSelector("Choose a valid Namespace"),
          ),
        );
      } else if (scopeSelector) {
        // Switch Namespace focuses the header's selector: Settings has none, so it offers none.
        main.append(
          element(
            "p",
            { className: "scope" },
            "Namespace unavailable. ",
            button("Switch Namespace", switchNamespace),
          ),
        );
      }
    }
    main.append(view);
    const mobileToggle = button(lineIcon("M4 6h16M4 12h16M4 18h16"), () => openDrawer(), {
      className: "mobile-toggle",
      "aria-label": "Open navigation",
      "aria-controls": "navigation-drawer",
      "aria-expanded": "false",
    });
    // The phone top bar: navigation toggle, wordmark, and the account avatar.
    const topbar = element(
      "div",
      { className: "topbar" },
      mobileToggle,
      element("p", { className: "brand brand--bar" }, ...brandContents("navigation")),
      menuControls?.top.account,
    );
    const wrapper = element("div", {}, topbar, main);
    const shell = element("div", { className: "shell" }, sidebar, wrapper);
    function closeDrawer(focus = true) {
      shell.classList.remove("drawer-open");
      main.inert = false;
      mobileToggle.setAttribute("aria-expanded", "false");
      if (focus) {
        mobileToggle.focus();
      }
    }
    function openDrawer(focus = true) {
      menuControls?.top.close();
      shell.classList.add("drawer-open");
      main.inert = true;
      mobileToggle.setAttribute("aria-expanded", "true");
      if (focus) {
        nav.querySelector("a")?.focus();
      }
    }
    sidebar.prepend(
      button(lineIcon("M6 6l12 12M18 6L6 18"), () => closeDrawer(), {
        className: "drawer-close",
        "aria-label": "Close navigation",
      }),
    );
    shell.append(
      button("Close navigation overlay", () => closeDrawer(), {
        className: "scrim",
        tabindex: "-1",
      }),
    );
    drawerControls = { shell, sidebar, toggle: mobileToggle, close: closeDrawer };
    app.replaceChildren(shell);
    if (drawerOpen) {
      // Focus moves to the same control in the new drawer; close if it has none.
      const target = drawerFocus && sameControl(drawerFocus, sidebar);
      if (drawerFocus && !target) {
        closeDrawer();
      } else {
        // Focus left on the page body would stay outside the drawer, behind inert content.
        openDrawer(!target && !menuFocus && document.activeElement === document.body);
        target?.focus({ preventScroll: true });
      }
    }
    if (sidebarFocus) {
      sameControl(sidebarFocus, sidebar)?.focus({ preventScroll: true });
    }
    if (
      drawerToggleFocused &&
      session &&
      mobileLayout.matches &&
      !document.hidden &&
      document.hasFocus() &&
      document.activeElement === document.body
    ) {
      mobileToggle.focus({ preventScroll: true });
    }
    if (menuFocus) {
      menuFocus.focus({ preventScroll: true });
      // If focus can't return (the menu is hidden), don't leave it open out of sight.
      if (document.activeElement !== menuFocus) {
        menuControls?.close();
      }
    }
    if (focusedNamespace && document.activeElement === document.body) {
      const replacement = scopeSelector?.querySelector("select");
      if (replacement?.value === focusedNamespace && !replacement.disabled) {
        replacement.focus({ preventScroll: true });
      }
    }
    return { view, refresh, diagnostics, scopeSelector, actions };
  }

  function sameControl(node: Element, root: HTMLElement) {
    // Match a nav link by its feature: its href gains ?namespace= once the Namespaces load.
    // Other links (Observability) keep the href comparison.
    const nav = node.getAttribute("data-nav");
    return (
      [...root.querySelectorAll<HTMLElement>(node.localName)].find(
        (candidate) =>
          candidate.className === node.className &&
          (nav
            ? candidate.getAttribute("data-nav") === nav
            : candidate.getAttribute("href") === node.getAttribute("href")) &&
          candidate.textContent === node.textContent,
      ) ?? null
    );
  }

  function renderRows(view: HTMLElement, feature: "backends", items: readonly BackendSummary[]) {
    if (!items.length) {
      panel(
        view,
        "No backends configured",
        "No experimental Backends are configured for this Installation.",
        "Refresh",
        () => void loadPage(),
      );
      return;
    }
    const list = element("ul", { className: "collection", "aria-label": pages[feature] });
    for (const item of sorted(items)) {
      list.append(
        element(
          "li",
          { className: "card resource" },
          element(
            "div",
            {},
            element("p", { className: "resource-name" }, element("span", {}, item.id)),
          ),
          element("span", { className: "badge" }, backendTypes[item.type] ?? item.type),
        ),
      );
    }
    view.replaceChildren(list);
  }

  function switchNamespace() {
    namespaceSelect?.focus();
  }

  document.addEventListener("pointerdown", (event) => {
    for (const control of [menuControls?.side, menuControls?.top]) {
      if (control && event.target instanceof Node && !control.account.contains(event.target)) {
        control.close();
      }
    }
  });
  // A load render can replace a pressed primary navigation link before release, so the browser
  // cannot dispatch its click to that link. Activate only its replacement in the shown sidebar.
  const primaryNavLink = ".sidebar .nav a[data-nav]";
  let pressedLink: HTMLAnchorElement | null = null;
  app.addEventListener(
    "mousedown",
    (event) => {
      pressedLink =
        event.isTrusted &&
        event.button === 0 &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey &&
        event.target instanceof Element
          ? event.target.closest<HTMLAnchorElement>(primaryNavLink)
          : null;
    },
    { capture: true },
  );
  app.addEventListener("mouseleave", () => {
    pressedLink = null;
  });
  app.addEventListener("mouseup", (event) => {
    const pressed = pressedLink;
    pressedLink = null;
    const sidebar = drawerControls?.sidebar;
    const released =
      event.target instanceof Element
        ? event.target.closest<HTMLAnchorElement>(primaryNavLink)
        : null;
    if (
      !pressed ||
      pressed.isConnected ||
      !sidebar ||
      !released ||
      !event.isTrusted ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      sameControl(pressed, sidebar) !== released
    ) {
      return;
    }
    const suppressDuplicate = (click: MouseEvent) => {
      if (click.isTrusted) {
        click.preventDefault();
        click.stopImmediatePropagation();
      }
    };
    released.addEventListener("click", suppressDuplicate, true);
    setTimeout(() => released.removeEventListener("click", suppressDuplicate, true));
    released.click();
  });
  document.addEventListener("keydown", (event) => {
    if (!drawerControls?.shell.classList.contains("drawer-open")) {
      return;
    }
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      drawerControls.close();
    }
    if (event.key === "Tab") {
      const items = [...drawerControls.sidebar.querySelectorAll<HTMLElement>("a,button")].filter(
        (node) => !node.closest("[hidden]") && node.getClientRects().length,
      );
      if (event.shiftKey && document.activeElement === items[0]) {
        event.preventDefault();
        items.at(-1)?.focus();
      }
      if (!event.shiftKey && document.activeElement === items.at(-1)) {
        event.preventDefault();
        items[0]?.focus();
      }
    }
  });
  return {
    publicPanel,
    renderShell,
    renderRows,
    switchNamespace,
    updateNamespaces,
    // The page view calls this once it shows (or replaces) the no-Namespace panel.
    describeNamespaceSelector() {
      if (namespaceSelect) {
        describeNamespaceSelector(namespaceSelect);
      }
    },
    // The shown shell's control, outside its page view, that matches one from an earlier
    // render: the same sidebar link or button, Namespace selector, Refresh, heading or navigation
    // toggle. A new shell's account menus start closed, so their items give way to their toggle (the
    // account row, or the top bar's avatar). At
    // phone width its navigation drawer starts closed too, so every control from the open drawer
    // gives way to the drawer's toggle (finding 1680).
    matchingControl(node: Element) {
      const shell = app.querySelector<HTMLElement>(":scope > .shell");
      if (!shell) {
        return null;
      }
      if (
        mobileLayout.matches &&
        node.closest(".sidebar") &&
        !shell.classList.contains("drawer-open")
      ) {
        return shell.querySelector<HTMLButtonElement>(".mobile-toggle");
      }
      if (node.closest(".account")) {
        return shell.querySelector<HTMLButtonElement>(".account-toggle");
      }
      if (node.closest(".topbar-account")) {
        return shell.querySelector<HTMLButtonElement>(".topbar-avatar");
      }
      // The sidebar, toggle and header precede the page view, so their match is found first.
      return sameControl(node, shell);
    },
    // The shown page learned that the caller does not administer the Installation, whose
    // administrators alone get the link (finding D760).
    dropAdministrationLinks() {
      for (const page of [connectionTemplatesPage, credentialClientsPage]) {
        app.querySelector(`.credential-tabs [data-nav="${page}"]`)?.remove();
      }
      observabilityUrl = null;
      observabilityLink?.remove();
      observabilityLink = null;
    },
    focusLeaveFeedback,
    setLeaveGuard(guard: LeaveGuard) {
      refuseLeave = guard;
    },
    reset() {
      document
        .querySelectorAll<HTMLDialogElement>("dialog[open]")
        .forEach((dialog) => dialog.close());
      menuControls = null;
      drawerControls = null;
      namespaceSelect = null;
      session = null;
      namespaces = [];
      namespaceId = null;
      observabilityUrl = null;
      namespaceAdmissionPending = true;
    },
  };
}
