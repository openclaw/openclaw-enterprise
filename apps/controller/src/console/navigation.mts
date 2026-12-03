export const connectionTemplatesPage = "credentials/connection-templates";

export const credentialClientsPage = "credentials/credential-clients";

export const pages = Object.freeze({
  agents: "Agents",
  secrets: "Credentials",
  [connectionTemplatesPage]: "Credentials",
  [credentialClientsPage]: "Credentials",
  backends: "Backends",
  namespaces: "Namespaces",
  settings: "Settings",
});

interface LoginIntent {
  kind: "console";
  feature: string;
  namespaceId: string | null;
  revision: string | null;
  tab: string | null;
  /** A Secrets page link's Secret, opened once the page shows (finding 2645). */
  secret?: string | null;
}

export type AgentsLanding = "deletion-status-unavailable";

export type RestoreHistory = (url: string, onReturn?: () => void) => void;

interface NavigationOptions {
  getNamespaceId(): string | null;
  isLoggingOut(): boolean;
  loadPage(options: {
    fromNavigation: boolean;
    openingAgent?: boolean;
    agentsLanding?: AgentsLanding | null;
    restoreHistory?: RestoreHistory;
  }): void;
}

// A page address with trailing slashes names the same page (finding 1906), however many there
// are; `/console/` itself stays. The server answers both alike (console-assets.ts).
function canonicalUrl(href: string) {
  const url = new URL(href);
  url.searchParams.delete("debug");
  if (url.pathname.startsWith("/console/")) {
    url.pathname = `/console/${url.pathname.slice("/console/".length).replace(/\/+$/, "")}`;
  }
  return url.href;
}

export function createNavigation({ getNamespaceId, isLoggingOut, loadPage }: NavigationOptions) {
  // The initial entry is position zero. Keep the position on replaceState, including sign-in,
  // so a refused Back or Forward can return to its starting entry without rewriting history.
  let position: number | null = entryPosition() ?? 0;
  let restoring: { position: number | null; onReturn: (() => void) | undefined } | null = null;
  replaceUrl(canonicalUrl(location.href));

  function route() {
    const url = new URL(location.href);
    const path = url.pathname;
    const feature =
      path === "/console" || path === "/console/" ? "agents" : path.slice("/console/".length);
    const agentPath = /^agents\/(new|agt_[a-f0-9-]+)$/.exec(feature);
    return {
      feature: agentPath ? "agents" : feature,
      agentId: agentPath?.[1] === "new" ? null : agentPath?.[1],
      creating: agentPath?.[1] === "new",
      target: feature + url.search,
      namespace: url.searchParams.get("namespace"),
      url,
    };
  }

  function pageUrl(feature: string, selection = getNamespaceId()) {
    const url = new URL(`/console/${feature}`, location.origin);
    url.searchParams.delete("debug");
    if (selection !== null) {
      url.searchParams.set("namespace", selection);
    }
    return `${url.pathname}${url.search}`;
  }

  // Version links and sign-in can order the same selectors differently.
  // Share the retained view while preserving the original address for navigation.
  function retainedViewKey(address: string) {
    const url = new URL(address, location.origin);
    const { searchParams } = url;
    const prefix = "/console/agents/";
    if (
      url.pathname.startsWith(prefix) &&
      agentId.test(url.pathname.slice(prefix.length)) &&
      searchParams.size === 3 &&
      searchParams.has("namespace") &&
      searchParams.has("revision") &&
      searchParams.has("tab")
    ) {
      searchParams.sort();
      return `${url.pathname}${url.search}`;
    }
    return address;
  }

  // Login destinations are structured routes, never a URL supplied to the login page.
  const resourceSuffix = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
  const agentId = new RegExp(`^agt_${resourceSuffix}$`);
  const namespaceId = new RegExp(`^ns_${resourceSuffix}$`);

  const revisionId = new RegExp(`^rev_${resourceSuffix}$`);
  const secretId = new RegExp(`^sec_${resourceSuffix}$`);
  const agentTabs = new Set([
    "configuration",
    "plugins",
    "channels",
    "repositories",
    "credentials",
    "workspace",
    "policy",
    "deployment",
    "logs",
    "access",
  ]);

  function validIntent(value: unknown): value is LoginIntent | { kind: "native"; key: string } {
    if (typeof value !== "object" || value === null) {
      return false;
    }
    const intent = value as Record<string, unknown>;
    if (intent.kind === "native") {
      return typeof intent.key === "string" && /^[0-9a-f]{32}$/.test(intent.key);
    }
    if (intent.kind !== "console" || typeof intent.feature !== "string") {
      return false;
    }
    const detail = intent.feature.startsWith("agents/") && agentId.test(intent.feature.slice(7));
    return (
      (Object.hasOwn(pages, intent.feature) || intent.feature === "agents/new" || detail) &&
      (intent.namespaceId === null ||
        (typeof intent.namespaceId === "string" && namespaceId.test(intent.namespaceId))) &&
      (intent.revision === null ||
        (detail &&
          typeof intent.revision === "string" &&
          (intent.revision === "draft" || revisionId.test(intent.revision)))) &&
      (intent.tab === null ||
        (detail && typeof intent.tab === "string" && agentTabs.has(intent.tab))) &&
      (intent.secret === undefined ||
        intent.secret === null ||
        (intent.feature === "secrets" &&
          typeof intent.secret === "string" &&
          secretId.test(intent.secret)))
    );
  }

  function captureIntent(value: unknown) {
    if (typeof value !== "string" || !value.startsWith("/console/")) {
      return null;
    }
    const url = new URL(value, location.origin);
    if (url.origin !== location.origin) {
      return null;
    }
    const feature = url.pathname.slice("/console/".length);
    // Only a well-formed Secret ID on the Secrets page goes through sign-in; anything else drops.
    const secret = url.searchParams.get("secret");
    const intent = {
      kind: "console",
      feature,
      namespaceId: url.searchParams.get("namespace"),
      revision: url.searchParams.get("revision"),
      tab: url.searchParams.get("tab"),
      secret: feature === "secrets" && secret !== null && secretId.test(secret) ? secret : null,
    };
    return validIntent(intent) ? intent : null;
  }

  function intentUrl(intent: unknown) {
    if (!validIntent(intent) || intent.kind !== "console") {
      return null;
    }
    const query = new URLSearchParams();
    if (intent.namespaceId !== null) {
      query.set("namespace", intent.namespaceId);
    }
    if (intent.revision !== null) {
      query.set("revision", intent.revision);
    }
    if (intent.tab !== null) {
      query.set("tab", intent.tab);
    }
    if (typeof intent.secret === "string") {
      query.set("secret", intent.secret);
    }
    return `/console/${intent.feature}${query.size ? `?${query}` : ""}`;
  }

  function entryPosition() {
    const state: unknown = history.state;
    if (typeof state !== "object" || state === null || !("consolePosition" in state)) {
      return null;
    }
    const index = state.consolePosition;
    return typeof index === "number" && Number.isSafeInteger(index) ? index : null;
  }

  function replaceUrl(url: string) {
    history.replaceState({ consolePosition: position }, "", url);
  }

  function pushUrl(url: string) {
    const next = (position ?? 0) + 1;
    position = Number.isSafeInteger(next) ? next : null;
    history.pushState({ consolePosition: position }, "", url);
  }

  function navigate(
    feature: string,
    selection = getNamespaceId(),
    replace = false,
    agentsLanding: AgentsLanding | null = null,
  ) {
    if (isLoggingOut()) {
      return;
    }
    const current = route();
    const url = pageUrl(feature, selection);
    if (replace) {
      replaceUrl(url);
    } else {
      pushUrl(url);
    }
    // A deliberate list → detail navigation, not a refresh, deep link or history traversal.
    const openingAgent =
      !replace && current.url.pathname === "/console/agents" && Boolean(route().agentId);
    void loadPage({
      fromNavigation: true,
      openingAgent,
      agentsLanding:
        feature === "agents" && current.agentId && current.namespace === selection
          ? agentsLanding
          : null,
    });
  }

  function traverse({
    fromNavigation,
    mountedUrl,
  }: {
    fromNavigation: boolean;
    mountedUrl: string | null;
  }) {
    // popstate arrives after the browser has moved. If the page must stay open, go back by the
    // same distance, then consume that popstate without reloading the page we kept mounted.
    const previous = position;
    position = entryPosition();
    const returned = position === restoring?.position ? restoring : null;
    restoring = null;
    // Never skip the admission recheck of an inert or no longer mounted page.
    if (returned && fromNavigation && mountedUrl === location.pathname + location.search) {
      returned.onReturn?.();
      return;
    }
    void loadPage({
      fromNavigation,
      restoreHistory(url, onReturn) {
        const delta = position === null || previous === null ? null : previous - position;
        if (
          delta === null ||
          delta === 0 ||
          Math.abs(delta) >= history.length ||
          delta < -2147483648 ||
          delta > 2147483647
        ) {
          // History.go converts to a signed 32-bit Web IDL long; overflow can become zero
          // and reload during the write. Impossible steps do nothing. Keep the editor's URL
          // with an available Back entry when the step is untracked, zero or unrestorable.
          pushUrl(url);
          onReturn?.();
        } else {
          restoring = { position: previous, onReturn };
          history.go(delta);
        }
      },
    });
  }

  return {
    traverse,
    replaceUrl,
    route,
    pageUrl,
    retainedViewKey,
    captureIntent,
    validIntent,
    intentUrl,
    navigate,
  };
}
