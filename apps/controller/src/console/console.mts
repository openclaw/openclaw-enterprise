import type { Static } from "typebox";
import type {
  AgentRead,
  Namespace,
  NamespaceCallerPermissionsResponse,
} from "@openclaw-enterprise/contracts";
import type { ConsolePageContext, LeaveGuard, TabNavigation } from "./page-context.mjs";
import { renderCredentialClients } from "./credential-clients.mjs";
import { renderPluginDirectory } from "./plugin-directory.mjs";
import { renderConnectionTemplates } from "./connection-templates.mjs";
import { renderAvailableProviders, renderModelProviders } from "./model-providers.mjs";
import { renderNetworkPolicyCeiling } from "./network-policy-ceiling.mjs";
import { finishConsentTab } from "./credential-consent.mjs";
import { renderInstallationConfigurations } from "./driver-configurations.mjs";
import { renderScimSettings } from "./scim-settings.mjs";
import { renderServiceKeySettings } from "./service-key-settings.mjs";
import { appearanceOptions, currentAppearance, saveAppearance } from "./appearance.mjs";
import {
  element,
  button,
  field,
  isUnavailable,
  requestIdDisclosure,
  setUnavailable,
  setFieldError,
  statusBlock,
  trackVisualViewport,
} from "./dom.mjs";
import {
  agentPageReadRefusal,
  noteConsoleLoad,
  renderAgentList,
  renderCreateAgent,
  renderAgentDetail,
} from "./agents.mjs";
import { agentListScrollPosition, linkFocus } from "./agents/collection.mjs";
import {
  isAgentPermissionSummary,
  matchesAgentIdentity,
  type AgentRecheckHandler,
} from "./agents/detail.mjs";
import { clearRuntimeDenials, forgetRuntimeDenials } from "./agents/logs.mjs";
import {
  ASK_INSTALLATION_ADMINISTRATOR,
  askForGrant,
  NAMESPACE_UNAVAILABLE,
} from "./agents/access-reasons.mjs";
import {
  createApiClient,
  namedDenial,
  requestFailure,
  responseFields,
  type RequestOptions,
} from "./api-client.mjs";
import { createViewLifetime } from "./view-lifetime.mjs";
import {
  connectionTemplatesPage,
  credentialClientsPage,
  modelProvidersPage,
  namespacePage,
  createNavigation,
  pages,
  type AgentsLanding,
  type RestoreHistory,
} from "./navigation.mjs";
import {
  brandContents,
  createShell,
  initials,
  loadingPanel,
  NAMESPACE_ACCESS_REASON_ID,
  panel,
  sorted,
  type ShellState,
} from "./shell.mjs";
import { createDraftStore } from "./drafts.mjs";
import { renderRuntimeImages } from "./runtime-images.mjs";
import {
  NO_READABLE_NAMESPACES,
  renderNamespaces,
  type NamespacePageContext,
} from "./namespaces.mjs";
import { renderCredentialSources } from "./credential-sources.mjs";
import {
  passwordSignInFailure,
  providerCallbackFailure,
  providerExchangeFailure,
  providerIcon,
  providerStartFailure,
} from "./sign-in-presentation.mjs";

type Route = ReturnType<typeof route>;
type Intent = typeof validIntent extends (value: unknown) => value is infer Destination
  ? Destination
  : never;
type Page = keyof typeof pages;
type Shell = ReturnType<typeof shellUI.renderShell>;
// An Agent can render behind the startup status before there is a full shell.
type LoadingShell = Pick<Shell, "view" | "diagnostics"> & Partial<Shell>;
type Session = {
  user: { id: string; name: string; email: string };
  sessionKey: string;
};
type OidcRoute = "oidc" | `oidc/${string}`;
type ProviderRoute = "google" | OidcRoute;
type ExternalProvider = {
  route: ProviderRoute;
  label: string;
  origin: string;
  pathname: string;
};
type ExternalAttempt = {
  route: ProviderRoute;
  label: string;
  attemptId: string;
};
type LoginMessage = string | ((password: boolean) => string);
type SignInReturn =
  | { message: LoginMessage; destination: Intent | null }
  | { attempt: ExternalAttempt; destination: Intent | null }
  | null;
type SignInConfirmation = "key" | { email: string };
type NamespacePermissions = Static<typeof NamespaceCallerPermissionsResponse>["data"];
type InstallationAccess = { url: string | null; admin: boolean | null; settled: boolean };
type InstallationAccessProbe = { owner: string | null; answer?: Promise<InstallationAccess> };
type AdministrationMode = NonNullable<RequestOptions["installationAdministration"]>;

function hasKey<T extends object>(object: T, key: string | null): key is Extract<keyof T, string> {
  return key !== null && Object.hasOwn(object, key);
}

interface MountedView {
  active: number | null;
  agentListPosition?: number | null;
  view: HTMLDivElement;
  user: Session["user"];
  pending: number;
  mutations: number;
  reusable: boolean;
  reads: Map<string, string>;
  readablePaths: Set<string>;
  administrationReads: Map<string, AdministrationMode>;
  administrationEnded: Set<() => void>;
  rechecked: Set<AgentRecheckHandler>;
  deferredConfigurationFocus?: {
    editor: HTMLTextAreaElement;
    cancel: AbortController;
    restore?: () => void;
  };
  deferredAgentSearch?: AgentSearchFocus;
  metaReads: Set<string>;
  resumeHandlers: Set<(returning?: { key: string; href: string } | null) => void>;
  revalidators: Set<() => Promise<unknown>>;
  resumeDrafts?: () => void;
  tabNavigation?: TabNavigation;
  leaveGuard?: LeaveGuard;
  writeInFlight?: () => boolean;
  agent?: AgentRead | null;
  pageActions?: HTMLElement;
  diagnostics?: Shell["diagnostics"];
}

type ReturnFocus = NonNullable<ReturnType<typeof linkFocus>> | { key: string };

interface RetainedEntry {
  route: string;
  owner: string;
  agentSearch: string | undefined;
  scrollY: number;
  returnFocus: ReturnFocus | null;
  view: RetainedView | null;
  pendingPlaces?: Map<string, Pick<RetainedEntry, "agentSearch" | "scrollY" | "returnFocus">>;
}

// Retry can cross a public admission panel, which clears every preview.
// Carry only the place, never the rows. A missing or refused visit stays empty.
interface ListRetry {
  position: number | null;
  visit: (RetainedEntry & { view: null }) | null;
}

interface RetainedView {
  snapshot: HTMLDivElement;
  state: MountedView | null;
  title: string | null;
  scope: string | null;
  agentReturnControl: ReturnType<typeof rememberAgentControl>;
  pendingDraftFocus?: () => boolean;
}

const app = document.querySelector<HTMLElement>("#app")!;
app.querySelector(":scope > .startup-recovery")?.remove();
const lifetime = createViewLifetime();
let session: Session | null = null;
let namespaces: Namespace[] = [];
function setNamespaces(readable: readonly Namespace[]) {
  namespaces = sorted(readable);
}
let namespaceId: string | null = null;
let observabilityUrl: string | null = null;
// Set while the last Backends read was denied, so Retry and Refresh do not show the Namespace
// selector again before the same answer hides it (finding 1491).
let backendsDenied = false;
// Session owner whose Installation-admin answer has settled in this tab.
let observabilityOwner: string | null = null;
// The Installation-access probe still being answered, for the session owner that sent it.
let installationAccessProbe: InstallationAccessProbe | null = null;
// Whether that owner administers the Installation: true, false, or null when unknown.
let installationAdmin: boolean | null = null;
// Set once this page load knows that answer is still true; see administrationRead.
let administrationConfirmed = false;
// The Installation-administration read this page load is waiting on, while it runs.
let administrationCheck: Promise<void> | null = null;
const installationAccessStorageKey = "occ.console.installationAccess";
const deniedReadsStorageKey = "occ.console.deniedReads";
// "1" remembers expiry. "provider" and "restart" require this tab to confirm a sign-in.
const signedInStorageKey = "occ.console.signedIn";
const deniedReadsLimit = 200;
let loggingOut = false;
let navigateAgentTab: TabNavigation | null | undefined = null;
// The shown page's refusal to leave through the Namespace selector, while a save is unsettled.
let leaveGuard: LeaveGuard | null = null;
// Whether the shown page has a write in flight that a reload or tab close would cut short.
let writeInFlight: (() => boolean) | null = null;
let discardCreationOnExit: { namespaceId: string | null } | null = null;
const drafts = createDraftStore();
let draftUserId: string | null = null;
// The session this tab signed in to or first observed; see api-client.mjs.
let pinnedSessionKey: string | null = null;
// An in-page Retry keeps the key or, for keyless password replies, the submitted email.
let confirming: SignInConfirmation | null = null;
// Only the current proof always has a separate tab guard. Older records must
// survive until we can save a refusal, even when storage allows removal.
const externalAttemptStorageKey = "occ.console.providerAttempt";
const obsoleteAttemptKeys = [
  "occ.console.externalAttempt",
  "occ.console.googleAttempt",
  "occ.console.oidcAttempt",
  "occ.console.loginIntent",
];
const restartFragment = "#restart-sign-in";
const restartSignIn = "Could not confirm sign-in in this tab. Start sign-in again.";
const oidcLabelsStorageKey = "occ.console.oidcLabels";
const loginIntentLifetimeMs = 10 * 60 * 1000;
let pendingIntent: Intent | null = null;
// A retained view revalidates each read it made. A paged read keeps its cursor, so it compares
// data and meta, without the request ID that differs on every call.
function readSignature(result: unknown, includeMeta = false) {
  const { data, meta } = responseFields(result);
  return JSON.stringify(
    includeMeta ? { data, meta: { ...responseFields(meta), requestId: undefined } } : result,
  );
}

// A read the view shows as refused or missing (a member's native administration status, say) is
// that read's settled answer. A return compares it like data, so a view a member can read only in
// part is still reused, and a read refused since replaces its section (finding 1553).
function refusedRead(status: number) {
  // Never a JSON body's signature.
  return `\u0000refused ${status}`;
}

function isAccessRefusal(status: number | undefined) {
  return status === 400 || status === 403 || status === 404;
}

function settledRefusal(error: unknown): error is { status: 403 | 404 } {
  const { status } = requestFailure(error);
  return status === 403 || status === 404;
}

const googleProvider: ExternalProvider = {
  route: "google",
  label: "Google",
  origin: "https://accounts.google.com",
  pathname: "/o/oauth2/v2/auth",
};
const oidcKeyPattern = /^[a-z][a-z0-9-]{0,31}$/;

function isOidcRoute(providerRoute: unknown): providerRoute is OidcRoute {
  return (
    providerRoute === "oidc" ||
    (typeof providerRoute === "string" &&
      providerRoute.startsWith("oidc/") &&
      oidcKeyPattern.test(providerRoute.slice("oidc/".length)))
  );
}

function isProviderRoute(providerRoute: unknown): providerRoute is ProviderRoute {
  return providerRoute === "google" || isOidcRoute(providerRoute);
}

// Both discovery and the saved attempt use the controller's printable display name.
function validOidcLabel(label: string) {
  return label.trim() === label && /^[^\p{C}\p{Zl}\p{Zp}]{1,40}$/u.test(label);
}

function validExternalAttemptLabel(providerRoute: ProviderRoute, label: unknown): label is string {
  return providerRoute === "google"
    ? label === googleProvider.label
    : typeof label === "string" && validOidcLabel(label);
}

// A callback can arrive without a pending attempt. Cached labels are for display only.
function callbackProviderLabel(route: ProviderRoute): string {
  if (route === "google") {
    return googleProvider.label;
  }
  try {
    const labels = storedFields(sessionStorage.getItem(oidcLabelsStorageKey));
    const label = labels[route];
    if (typeof label === "string" && validOidcLabel(label)) {
      return label;
    }
  } catch {
    // Unreadable tab storage falls back to the generic label.
  }
  return "single sign-on";
}

function parseOidcProvider(
  providerRoute: OidcRoute,
  label: unknown,
  authorizationUrl: unknown,
): ExternalProvider | null {
  if (typeof label !== "string" || !validOidcLabel(label) || typeof authorizationUrl !== "string") {
    return null;
  }
  try {
    const endpoint = new URL(authorizationUrl);
    if (endpoint.protocol !== "https:" || endpoint.username !== "" || endpoint.password !== "") {
      return null;
    }
    return {
      route: providerRoute,
      label,
      origin: endpoint.origin,
      pathname: endpoint.pathname,
    };
  } catch {
    return null;
  }
}

// Adopts discovery's OIDC settings in server order, skipping malformed entries.
function discoverOidcProviders(available: Record<string, unknown>): ExternalProvider[] {
  const providers: ExternalProvider[] = [];
  if (Array.isArray(available.oidcProviders)) {
    const seenRoutes = new Set<string>();
    for (const entry of available.oidcProviders) {
      const { key, route: providerRoute, label, authorizationUrl } = responseFields(entry);
      if (
        typeof key !== "string" ||
        !oidcKeyPattern.test(key) ||
        !isOidcRoute(providerRoute) ||
        (providerRoute !== "oidc" && providerRoute !== `oidc/${key}`) ||
        seenRoutes.has(providerRoute)
      ) {
        continue;
      }
      const parsed = parseOidcProvider(providerRoute, label, authorizationUrl);
      if (parsed !== null) {
        seenRoutes.add(parsed.route);
        providers.push(parsed);
      }
    }
  } else if (available.oidc === true) {
    const { label, authorizationUrl } = responseFields(available.oidcSignIn);
    const parsed = parseOidcProvider("oidc", label, authorizationUrl);
    if (parsed !== null) {
      providers.push(parsed);
    }
  }
  try {
    if (providers.length) {
      const labels = Object.fromEntries(providers.map(({ route, label }) => [route, label]));
      sessionStorage.setItem(oidcLabelsStorageKey, JSON.stringify(labels));
    } else {
      sessionStorage.removeItem(oidcLabelsStorageKey);
    }
  } catch {
    // The label cache is optional. Saving the selected attempt before redirect is required.
  }
  return providers;
}

const bindingValue = /^[A-Za-z0-9_-]{43}$/;

// Only a tab that had a session says it expired; a first visit to a deep link, or one after
// signing out, just asks to sign in (finding 1893). The mark is in tab storage, so a reload
// after expiry still says it.
function rememberSignedIn(signedIn: boolean) {
  try {
    // Once confirmed, even a full store that only permits removal can release the guard.
    sessionStorage.removeItem(signedInStorageKey);
    if (signedIn) {
      sessionStorage.setItem(signedInStorageKey, "1");
    }
  } catch {
    // Without tab storage a reload after expiry asks to sign in without saying why.
  }
}

function recalledSignedIn() {
  try {
    return sessionStorage.getItem(signedInStorageKey) === "1";
  } catch {
    return false;
  }
}

// The observability read is the console's Installation-administration probe. The API audits
// a 403 as an authorization denial, so this tab keeps the settled answer across reloads for
// the same session owner instead of probing again on every page load. The owner key is a
// noncredential session binding, so another sign-in always probes afresh.
function rememberInstallationAccess(owner: string, admin: boolean | null, url: string | null) {
  try {
    sessionStorage.setItem(installationAccessStorageKey, JSON.stringify({ owner, admin, url }));
  } catch {
    // Without tab storage the next page load probes again.
  }
}

function recalledInstallationAccess(owner: string) {
  try {
    const stored = responseFields(
      JSON.parse(sessionStorage.getItem(installationAccessStorageKey) ?? "null"),
    );
    if (
      stored?.owner === owner &&
      typeof stored.admin === "boolean" &&
      (stored.url === null || (stored.admin && typeof stored.url === "string"))
    ) {
      return { admin: stored.admin, url: stored.url };
    }
  } catch {
    // Unreadable tab storage falls back to a fresh probe.
  }
  return null;
}

// One probe per session owner, shared by every page load until it settles. A navigation
// joins the probe in flight instead of aborting it and asking again: the API has usually
// already answered, and audited a denial, by then. A settled answer is kept even when the
// view that asked is gone, as long as the same session owner is signed in.
function probeInstallationAccess(owner: string | null): Promise<InstallationAccess> {
  if (owner && installationAccessProbe?.owner === owner && installationAccessProbe.answer) {
    return installationAccessProbe.answer;
  }
  // A page load asks the permission answer first, so an earlier view's probe can settle while
  // that read runs: reuse its answer instead of sending (and auditing) the probe again.
  if (owner && observabilityOwner === owner) {
    return Promise.resolve({ url: observabilityUrl, admin: installationAdmin, settled: true });
  }
  const probe: InstallationAccessProbe = { owner };
  probe.answer = request("/observability", { outlivesView: true })
    .then(
      (data) => {
        const { url } = responseFields(data);
        return { url: typeof url === "string" ? url : null, admin: true, settled: true };
      },
      (error: unknown) => {
        const { status } = requestFailure(error);
        if (status === 401) {
          throw error;
        }
        const denied = status === 403;
        return { url: null, admin: denied ? false : null, settled: denied };
      },
    )
    .then((answer) => {
      if (owner && answer.settled && sessionOwnerKey(session) === owner) {
        observabilityUrl = answer.url;
        installationAdmin = answer.admin;
        observabilityOwner = owner;
        rememberInstallationAccess(owner, answer.admin, answer.url);
      }
      return answer;
    })
    .finally(() => {
      if (installationAccessProbe === probe) {
        installationAccessProbe = null;
      }
    });
  installationAccessProbe = owner ? probe : null;
  return probe.answer;
}

// Whether the caller administers the Installation, for this page load. The observability read
// is the probe, and the API audits its 403 as an authorization denial, so the console first asks
// a readable Namespace's permission answer, whose `installation.administer` is the same IAM
// decision and audits nothing. Any readable Namespace gives that answer: it checks the
// Installation, not the Namespace. A caller it refuses is not probed (findings D45, 2620). That
// refusal is settled for this tab but not kept across reloads: a reload, or Refresh on the
// Backends refusal, asks again at no audited cost, so a grant reaches the console (finding
// 2622). An administrator is probed for the destination URL, which the API allows. Gating
// only: the API still authorizes every request. With no readable Namespace, or no answer, the
// console probes.
function installationAccess(
  owner: string | null,
  selectedRead: Promise<NamespacePermissions | null> | null,
) {
  const readableId = readableNamespaceId();
  const permissions =
    selectedRead && readableId !== null && readableId === namespaceId
      ? selectedRead
      : readableNamespacePermissions();
  return permissions.then((answer) =>
    answer?.installation?.administer === false
      ? { url: null, admin: false, settled: true }
      : probeInstallationAccess(owner),
  );
}

// The selected Namespace when readable, else the first readable one, else null.
function readableNamespaceId() {
  return namespaces.some((item) => item.id === namespaceId)
    ? namespaceId
    : (namespaces[0]?.id ?? null);
}

// A readable Namespace's permission answer, or null without one or when the read fails. Reading
// it audits nothing.
function readableNamespacePermissions(options = {}) {
  return namespacePermissionsRead(options).catch(() => null);
}

// The same answer, rejecting when the read fails, for a caller that must tell a failure (an
// unknown answer) from no readable Namespace.
// Only permissions routes return this response. Keep the server's data intact for retained reads.
function readNamespacePermissions(path: string, options?: RequestOptions) {
  return request(path, options) as Promise<NamespacePermissions>;
}

function namespacePermissionsRead(options?: RequestOptions): Promise<NamespacePermissions | null> {
  const readableId = readableNamespaceId();
  return readableId === null
    ? Promise.resolve(null)
    : readNamespacePermissions(
        `/namespaces/${encodeURIComponent(readableId)}/permissions`,
        options,
      );
}

function forgetInstallationAccess() {
  try {
    sessionStorage.removeItem(installationAccessStorageKey);
  } catch {
    // Nothing to clear without tab storage.
  }
}

// The caller does not administer the Installation: true for this tab, not kept across reloads,
// which ask the permission answer again at no audited cost. The Observability link goes away.
// A page built while the answer was another one is told, so it takes the new answer in place, as
// its Refresh would (finding D795), and the Namespace list is read again (finding 2917).
function settleNotAdministrator() {
  const ended = installationAdmin !== false;
  forgetInstallationAccess();
  observabilityUrl = null;
  installationAdmin = false;
  observabilityOwner = sessionOwnerKey(session);
  shellUI.dropAdministrationLinks();
  if (ended) {
    for (const handler of mountedViewState?.administrationEnded ?? []) {
      handler();
    }
    void rereadNamespacesAfterAdministration();
  }
}

// Retry asks again whether a caller this tab settled as no administrator administers
// the Installation. Administration granted again with the Agent page open left Retry
// refused unsent, the Access tab hidden and the page read-only until Refresh (finding 2943). The
// Namespace permission answer audits nothing; when it confirms administration, the settled answer
// is dropped, as Refresh drops it, and the policy reads are sent again. Any other answer, or none,
// keeps it. Gating only: the API still authorizes every read.
async function recheckAdministration() {
  if (installationAdmin !== false) {
    return;
  }
  const owner = sessionOwnerKey(session);
  let answer: NamespacePermissions | null;
  try {
    answer = await namespacePermissionsRead();
  } catch {
    return;
  }
  if (
    owner === null ||
    owner !== sessionOwnerKey(session) ||
    installationAdmin !== false ||
    answer?.installation?.administer !== true
  ) {
    return;
  }
  forgetInstallationAccess();
  observabilityOwner = null;
  installationAdmin = null;
  administrationConfirmed = true;
}

// An administrator reads every Namespace, so the selector of a page loaded under administration
// kept the Namespaces only administration could read until Refresh (finding 2917). Administration
// ending reads the list once more: a member may list Namespaces, so the read audits nothing. The
// selector keeps a Namespace still readable; a Namespace-scoped page whose Namespace is gone
// settles as a refocus finds it gone. A failed read keeps the list; Refresh reads it again. A page
// load in flight reads the list itself: the answer can settle after the page that asked was left,
// and a Backends refusal settles it within its own load.
async function rereadNamespacesAfterAdministration() {
  if (mountedRouteKey === null) {
    return;
  }
  const owner = sessionOwnerKey(session);
  const active = lifetime.capture();
  let readable: unknown;
  try {
    readable = await request("/namespaces");
  } catch {
    return;
  }
  if (
    !lifetime.isCurrent(active) ||
    owner === null ||
    owner !== sessionOwnerKey(session) ||
    !Array.isArray(readable)
  ) {
    return;
  }
  clearRetainedViewsOutsideNamespaces(readable);
  setNamespaces(readable);
  const page = namespacePage(route().feature, installationAdmin);
  if (page && !namespaces.some((item) => item.id === namespaceId)) {
    clearRetainedViewsForNamespace(namespaceId);
    resetReads();
    namespaceUnavailablePanel(renderShell(page, false, { page: null }).view);
    return;
  }
  shellUI.updateNamespaces(namespaces);
}

// The refusal of a read only Installation administration may make, refused here without sending
// it: this tab already knows the caller does not administer the Installation.
function administrationRefusal() {
  return Object.assign(new Error("Your access does not include Installation administration."), {
    status: 403,
    code: "FORBIDDEN",
    notAdministrator: true,
  });
}

// Reads the console makes because it takes the caller for an Installation administrator (IAM
// policy lists and Driver configuration schemas, which need that administration; a Secret's
// metadata read by ID, which other grants may allow too), on an answer this tab settled earlier.
// An administrator revoked while signed in keeps that answer until one of them is refused, and the
// API audits each refusal: the Access tab, a bound Secret and Settings added six to the one
// Backends refusal (finding D760). So a page load sends them one at a time until one that needs
// administration succeeds. A refusal asks a readable Namespace's permission answer, which audits
// nothing, because a Restriction can refuse one read to an administrator; unless it confirms
// administration, the refusal settles "not an administrator" for this tab, as a Backends refusal
// does (finding 2627), and the reads still waiting are refused here, unsent. A failed answer
// settles nothing (finding 2637). A probe answered in this page load already confirms the answer.
// Administration can also end while the page is open, after a read confirmed it: a revoked
// administrator's Access tab recheck was refused, and then Credentials sent two more IAM reads
// the API refused and audited (finding D792). So a refusal after confirmation is checked the same
// way, and the reads after it wait for that answer. Refresh on the Agent page asks again, so
// access that returns is used again.
// Gating only: the API still authorizes every read.
function administrationRead(path: string, options: RequestOptions): Promise<unknown> {
  if (installationAdmin === false) {
    return Promise.reject(administrationRefusal());
  }
  if (administrationConfirmed) {
    const owner = sessionOwnerKey(session);
    return sendRequest(path, options).catch(async (error: unknown) => {
      if (requestFailure(error).status === 403) {
        // The first refusal starts the check; refusals of reads sent alongside it wait for it.
        if (administrationConfirmed) {
          administrationConfirmed = false;
          trackAdministrationCheck(settleAdministrationRefusal(error, owner));
        }
        await administrationCheck;
        if (installationAdmin === false) {
          responseFields(error).notAdministrator = true;
        }
      }
      throw error;
    });
  }
  if (administrationCheck) {
    // A read waiting behind the check belongs to this page: leaving it or signing out aborts the
    // check's read, which settles nothing, so the waiter is aborted too instead of being sent
    // under the next page (finding 2643).
    const pageReads = lifetime.signal;
    return administrationCheck.then(() => {
      pageReads.throwIfAborted();
      return administrationRead(path, options);
    });
  }
  const owner = sessionOwnerKey(session);
  const read = sendRequest(path, options);
  const check = read.then(
    () => {
      if (options.installationAdministration === "required") {
        administrationConfirmed = true;
      }
    },
    (error: unknown) => settleAdministrationRefusal(error, owner),
  );
  trackAdministrationCheck(check);
  return check.then(() => read);
}

function trackAdministrationCheck(check: Promise<void>) {
  administrationCheck = check;
  void check.then(() => {
    if (administrationCheck === check) {
      administrationCheck = null;
    }
  });
}

// What a refused read that took the caller for an Installation administrator says, asked of a
// readable Namespace's permission answer (see administrationRead). Never rejects.
async function settleAdministrationRefusal(error: unknown, owner: string | null) {
  if (requestFailure(error).status !== 403) {
    return;
  }
  let answer: NamespacePermissions | null;
  try {
    answer = await namespacePermissionsRead({ outlivesView: true });
  } catch {
    // No answer (a network failure or a 5xx) is unknown, not a refusal: an administrator
    // whose read a Restriction refused keeps that answer, and the next page load asks again
    // (finding 2637).
    return;
  }
  if (owner === null || owner !== sessionOwnerKey(session)) {
    return;
  }
  if (answer?.installation?.administer === true) {
    administrationConfirmed = true;
  } else {
    settleNotAdministrator();
    responseFields(error).notAdministrator = true;
  }
}

// Agent detail reads that the viewer's grants may not allow (saved settings, native admin
// status) return 403, which the API audits as an authorization denial. This tab remembers
// each denied API path for the same session owner so reloads and revisits do not add a
// denial per view. The first denial is always requested and audited; views offer Retry,
// which forgets the path and asks again. Paths hold resource IDs only, never credentials.
function storedDeniedReads(owner: string): string[] {
  try {
    const stored = responseFields(
      JSON.parse(sessionStorage.getItem(deniedReadsStorageKey) ?? "null"),
    );
    if (
      stored?.owner === owner &&
      Array.isArray(stored.paths) &&
      stored.paths.every((path: unknown) => typeof path === "string")
    ) {
      return stored.paths;
    }
  } catch {
    // Unreadable tab storage asks again.
  }
  return [];
}

function storeDeniedReads(owner: string, paths: readonly string[]) {
  try {
    sessionStorage.setItem(
      deniedReadsStorageKey,
      JSON.stringify({ owner, paths: paths.slice(-deniedReadsLimit) }),
    );
  } catch {
    // Without tab storage the next view asks again.
  }
}

function deniedReadsFor(owner: string | null) {
  return {
    has: (path: string) => !!owner && storedDeniedReads(owner).includes(path),
    remember(path: string) {
      if (owner) {
        storeDeniedReads(owner, [
          ...storedDeniedReads(owner).filter((item) => item !== path),
          path,
        ]);
      }
    },
    forget(path: string) {
      if (owner) {
        const paths = storedDeniedReads(owner);
        if (paths.includes(path)) {
          storeDeniedReads(
            owner,
            paths.filter((item) => item !== path),
          );
        }
      }
    },
  };
}

// Refresh checks an Agent's version reads again: a version panel offers no Retry for a refusal
// (finding D753), so Refresh is how a reader granted read since then sees the version.
function forgetAgentRevisionDenials(owner: string | null, namespaceId: string, agentId: string) {
  if (!owner) {
    return;
  }
  const prefix = `/namespaces/${encodeURIComponent(namespaceId)}/agents/${encodeURIComponent(agentId)}/revisions/`;
  const paths = storedDeniedReads(owner);
  const kept = paths.filter((path) => !path.startsWith(prefix));
  if (kept.length !== paths.length) {
    storeDeniedReads(owner, kept);
  }
}

function forgetDeniedReads() {
  try {
    sessionStorage.removeItem(deniedReadsStorageKey);
  } catch {
    // Nothing to clear without tab storage.
  }
}

const navigation = createNavigation({
  getNamespaceId: () => namespaceId,
  isLoggingOut: () => loggingOut,
  discardForward,
  loadPage,
});
const { route, pageUrl, captureIntent, validIntent, intentUrl, navigate, replaceUrl } = navigation;

function readSignIn() {
  return {
    state: sessionStorage.getItem(signedInStorageKey),
    stored: sessionStorage.getItem(externalAttemptStorageKey),
    obsolete: obsoleteAttemptKeys.some((key) => sessionStorage.getItem(key) !== null),
  };
}

// Consume the one-use proof independently of the tab's sign-in state. Back can
// restore an earlier login document even when the callback cannot write storage.
function discardAttempt(keys = [externalAttemptStorageKey, ...obsoleteAttemptKeys]) {
  try {
    for (const key of keys) {
      sessionStorage.removeItem(key);
    }
    return true;
  } catch {
    return false;
  }
}

function guardSignIn(url: string) {
  try {
    sessionStorage.setItem(signedInStorageKey, "restart");
    discardAttempt();
  } catch {
    // Consume only the proof that already has a guard. The fragment keeps
    // this refusal on reload even when the tab cannot save a new guard.
    discardAttempt([externalAttemptStorageKey]);
    url = "/console/login" + restartFragment;
  }
  replaceUrl(url);
}

function storedFields(raw: string | null): Record<string, unknown> {
  try {
    return responseFields(JSON.parse(raw ?? "null"));
  } catch {
    return {};
  }
}

function takeSignInReturn(current: Route, nativeIntent: Intent | null): SignInReturn {
  const { pathname, hash, searchParams } = current.url;
  const root = pathname === "/console" || pathname === "/console/";
  const errors = searchParams.getAll("authError");
  const reasons = searchParams.getAll("authReason");
  const callbackError = root && errors.some(isProviderRoute);
  const interrupted = pathname === "/console/login" && hash === restartFragment;
  // Only a new link can supply a destination after refusal. Ignore even a valid
  // native fragment attached to a callback, and never revive an older destination.
  const callback = root && (errors.length > 0 || reasons.length > 0);
  const rejected = {
    message: restartSignIn,
    destination: callback ? null : (nativeIntent ?? loginDestination(current)),
  };
  let records: ReturnType<typeof readSignIn>;
  try {
    records = readSignIn();
  } catch {
    return {
      message: "This tab cannot read site storage. Sign in again or check your browser settings.",
      destination: rejected.destination,
    };
  }
  const { state, stored, obsolete } = records;
  if (
    state !== "provider" &&
    state !== "restart" &&
    stored === null &&
    !obsolete &&
    !callbackError &&
    !interrupted
  ) {
    return null;
  }
  // A provider attempt already has a tab guard, so consume it now. For an
  // obsolete record, guardSignIn saves the refusal before removing the evidence.
  if (
    (state === "provider" && !discardAttempt()) ||
    obsolete ||
    !root ||
    errors.length > 1 ||
    reasons.length > 1
  ) {
    return rejected;
  }
  const error = errors[0];
  const reason = reasons[0] ?? null;
  if (stored === null) {
    // Without the proof, a recognized refusal permits only a display message.
    return isProviderRoute(error)
      ? {
          message: providerCallbackFailure(callbackProviderLabel(error), reason),
          destination: null,
        }
      : rejected;
  }
  const { route, label, attemptId, time, intent } = storedFields(stored);
  if (
    state !== "provider" ||
    !isProviderRoute(route) ||
    !validExternalAttemptLabel(route, label) ||
    typeof attemptId !== "string" ||
    !bindingValue.test(attemptId)
  ) {
    return rejected;
  }
  if (error === route) {
    return { message: providerCallbackFailure(label, reason), destination: null };
  }
  // The controller returns success to the bare Console root.
  if (current.url.search || hash) {
    return rejected;
  }
  const age = typeof time === "number" ? Date.now() - time : NaN;
  return {
    attempt: { route, label, attemptId },
    destination: age >= 0 && age <= loginIntentLifetimeMs && validIntent(intent) ? intent : null,
  };
}

// The recovery fragment contains an opaque key, not an address or authority. Remove it
// before any sign-in redirect and resolve it only after this tab has a confirmed session.
function takeNativeFragment(current: Route) {
  if (
    (current.url.pathname !== "/console" && current.url.pathname !== "/console/") ||
    !current.url.hash
  ) {
    return null;
  }
  const match = /^#native-agent=([0-9a-f]{32})$/.exec(current.url.hash);
  replaceUrl(current.url.pathname + current.url.search);
  return match?.[1] === undefined ? null : { kind: "native" as const, key: match[1] };
}

function loginDestination(current: Route) {
  return captureIntent(pageUrl(current.target, current.namespace));
}

const shellUI = createShell({ app, pages, route, pageUrl, navigate, loadPage, logout });
shellUI.setLeaveGuard((options) => Boolean(leaveGuard?.(options)));
const { publicPanel, renderRows, switchNamespace } = shellUI;

// The page names a Namespace the reader cannot read. Switch Namespace focuses the header's
// selector, which is disabled when no Namespace is readable (a member whose only grant was
// revoked, on a bookmarked link), so the panel then points at the header's Refresh, as the
// no-readable-Namespace panel does (findings 2371, 2393).
function namespaceUnavailablePanel(view: HTMLElement) {
  // Deleted, never shared and no longer shared read alike: one sentence for every page (D753).
  const why = NAMESPACE_UNAVAILABLE;
  if (namespaces.length) {
    panel(
      view,
      "Namespace unavailable",
      `${why}. Choose another Namespace.`,
      "Switch Namespace",
      () => switchNamespace(),
    );
    return;
  }
  namespaceAccessPanel(
    view,
    "Namespace unavailable",
    `${why}, and you cannot read any other Namespace. Ask an Installation administrator to give you access to one, then Refresh.`,
  );
}

// A panel for a reader with no Namespace to select: its sentence describes the header's disabled
// selector (finding D749).
function namespaceAccessPanel(view: HTMLElement, title: string, description: string) {
  panel(view, title, description);
  view.querySelector(".state-panel > p")?.setAttribute("id", NAMESPACE_ACCESS_REASON_ID);
  shellUI.describeNamespaceSelector();
}
const sendRequest = createApiClient({
  lifetime,
  hasSession: () => session !== null,
  onExpired: () => showExpiredLogin(),
  sessionKey: () => pinnedSessionKey,
});

function request(path: string, options: RequestOptions = {}): Promise<unknown> {
  return options.installationAdministration
    ? administrationRead(path, options)
    : sendRequest(path, options);
}
// Only Agents lists distinguish visits. All entries share the same eviction and cleanup.
const retainedViews = new Map<string | number, RetainedEntry>();
// Other first visits that settle sooner swap pages without showing loading (finding 1407).
const loadingDelayMs = 250;
// The startup status stays blank this long (console.css). A fresh load keeps it, not the loading
// page, until then, so reads that settle between the two delays never flash loading (finding 1554).
const startupStatusDelayMs = 400;
// Once the loading page replaces a stand-in, it stays at least this long: an Agent whose reads
// settle just after it appears never flashes it for a frame or two (finding 1587).
const loadingMinimumMs = 300;
// A return or refocus keeps its page until the recheck settles; past this delay it says so.
const stillCheckingDelayMs = 1000;
let mountedRouteKey: string | null = null;
// The page whose shell is on screen. A held page keeps its own navigation and header.
let shownFeature: Page | null = null;
let shownPage: Exclude<ShellState["page"], undefined> = null;
// A visible Agent, or the empty header replacing it, belongs to one Namespace.
// Ordinary collection rows retain their own scope until their replacement is ready.
let shownAgentScope: string | null | undefined;
let mountedAgent: AgentRead | null | undefined = null;
let mountedViewState: MountedView | null = null;
let resumePending: Promise<void> | null = null;
// Keep the opening panel and its way back until the Agent overview is ready. This load is
// itself the access check, so refocusing the window waits for it (findings 1460, 1516).
let openingAgentLoad: number | null = null;

// Only null confirms a signed-out session. A malformed reply cannot admit private reads.
async function readSession(): Promise<Session | null> {
  const result = await request("/api/auth/session");
  if (result === null) {
    return null;
  }
  const { authenticated, sessionKey, user } = responseFields(result);
  const { id, email, name } = responseFields(user);
  if (
    authenticated !== true ||
    !isNonEmptyString(sessionKey) ||
    !isNonEmptyString(id) ||
    !isNonEmptyString(email) ||
    !isNonEmptyString(name)
  ) {
    throw new Error("Invalid session response");
  }
  return { sessionKey, user: { id, email, name } };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function sessionOwnerKey(value: Session | null) {
  const userId = value?.user?.id;
  const sessionKey = value?.sessionKey;
  return typeof userId === "string" &&
    userId.length > 0 &&
    typeof sessionKey === "string" &&
    sessionKey.length > 0
    ? JSON.stringify([userId, sessionKey])
    : null;
}

function routeKey(current: Route, selection = current.namespace ?? namespaceId) {
  if (!Object.hasOwn(pages, current.feature)) {
    return null;
  }
  return pageUrl(current.target, selection);
}

function isAgentList(current: Route) {
  return current.feature === "agents" && !current.agentId && !current.creating;
}

function clearRetainedViews() {
  retainedViews.clear();
  mountedRouteKey = null;
}

// Invalidate every preview, including controls and diagnostics. Numbered Agents
// visits still have a place to restore after the next successful list read.
function invalidatePreviews() {
  for (const [key, entry] of retainedViews) {
    if (typeof key === "number") {
      entry.view = null;
    } else {
      retainedViews.delete(key);
    }
  }
}

function discardForward(position: number | null) {
  // A push after Back reuses the first discarded position.
  const discarded = (key: unknown) =>
    typeof key === "number" && (position === null || key >= position);
  for (const key of retainedViews.keys()) {
    if (discarded(key)) {
      retainedViews.delete(key);
    }
  }
  // A Namespace search outlives view eviction, but not the branch that supplied it.
  // The mounted list is about to capture its own search over the previous snapshot.
  for (const id of drafts.namespacesWith("create", "agent-search")) {
    if (mountedViewState?.agentListPosition !== undefined && id === namespaceId) {
      continue;
    }
    const saved = drafts.scope(id, "create");
    if (discarded(responseFields(saved.get("agent-search")).position)) {
      saved.forget("agent-search");
    }
  }
}

function retainedViewNamespace(key: string) {
  return new URL(key, location.origin).searchParams.get("namespace");
}

function clearRetainedViewsForNamespace(selection: string | null, keepListVisits = false) {
  if (selection === null) {
    return;
  }
  for (const [key, entry] of retainedViews) {
    if (!keepListVisits) {
      entry.pendingPlaces?.delete(selection);
    }
    if (retainedViewNamespace(entry.route) === selection) {
      // A different page can be unavailable while Agents is still readable.
      // Resolve the row target only against the next admitted list response.
      if (keepListVisits && typeof key === "number") {
        entry.view = null;
      } else {
        retainedViews.delete(key);
      }
    }
  }
  if (mountedRouteKey && retainedViewNamespace(mountedRouteKey) === selection) {
    mountedRouteKey = null;
  }
}

function clearRetainedViewsOutsideNamespaces(readable: readonly Namespace[]) {
  const allowed = new Set(readable.map((item) => item.id));
  // Drafts are kept until a read proves their Namespace gone, not dropped on a failed read
  // (finding 1935).
  drafts.retainNamespaces(allowed);
  const accessRemoved = namespaces.some((item) => !allowed.has(item.id));
  for (const [key, entry] of retainedViews) {
    for (const id of entry.pendingPlaces?.keys() ?? []) {
      if (!allowed.has(id)) {
        entry.pendingPlaces?.delete(id);
      }
    }
    const selection = retainedViewNamespace(entry.route);
    // The global collection represents every readable Namespace, not just its URL selection.
    const revokedCollection =
      accessRemoved && new URL(entry.route, location.origin).pathname === "/console/namespaces";
    if (revokedCollection || (selection !== null && !allowed.has(selection))) {
      retainedViews.delete(key);
    }
  }
  if (mountedRouteKey) {
    const selection = retainedViewNamespace(mountedRouteKey);
    if (selection !== null && !allowed.has(selection)) {
      mountedRouteKey = null;
    }
  }
}

function clearPasswordInputs() {
  document
    .querySelectorAll<HTMLInputElement>('input[type="password"], [data-secret-value]')
    .forEach((input) => {
      if (input.value) {
        if (mountedViewState) {
          mountedViewState.reusable = false;
        }
        input.value = "";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        if (input.dataset.supplied !== undefined) {
          input.dataset.supplied = "false";
        }
      }
    });
}

function inViewport(control: Element) {
  const { top, bottom, left, right } = control.getBoundingClientRect();
  return bottom > 0 && top < window.innerHeight && right > 0 && left < window.innerWidth;
}

// Detaching the live editor preserves its selection but resets its internal scroll.
function rememberAgentControl(view: HTMLElement, control: HTMLElement) {
  const usable = () =>
    view.contains(control) &&
    !control.closest('[inert], :disabled, [aria-disabled="true"], [aria-hidden="true"]') &&
    control.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true });
  if (!usable() || !inViewport(control)) {
    return null;
  }
  const { clientHeight, clientWidth, scrollHeight, scrollWidth, scrollTop, scrollLeft } = control;
  return {
    element: control,
    restoreEditorScroll() {
      if (
        control instanceof HTMLTextAreaElement &&
        usable() &&
        control.clientHeight === clientHeight &&
        control.clientWidth === clientWidth &&
        control.scrollHeight === scrollHeight &&
        control.scrollWidth === scrollWidth
      ) {
        control.scrollTo(scrollLeft, scrollTop);
      }
    },
    restore() {
      if (!usable()) {
        return;
      }
      control.focus({ preventScroll: true });
      if (document.activeElement === control) {
        control.scrollTo(scrollLeft, scrollTop);
        if (!inViewport(control)) {
          control.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
      }
    },
  };
}

function cancelOnFocusMove(control: Element | null) {
  const cancel = new AbortController();
  // Returning to the tab can focus the same control as the check starts. A different
  // control taking focus cancels restoration even if focus later falls to the body.
  document.addEventListener(
    "focusin",
    (event) => {
      if (event.target !== control && event.target !== document.body) {
        cancel.abort();
      }
    },
    { signal: AbortSignal.any([cancel.signal, lifetime.signal]) },
  );
  return cancel;
}

function retainEntry(key: string | number, entry: RetainedEntry) {
  retainedViews.set(key, entry);
  while (retainedViews.size > 16) {
    retainedViews.delete(retainedViews.keys().next().value!);
  }
}

// A fresh link can borrow another position's place. Recovery belongs to the
// destination, without the source's rows, even when the shell is offline.
function retainListDestination(retry: ListRetry | null) {
  if (retry?.visit && retry.position !== null && retry.visit.owner === sessionOwnerKey(session)) {
    retainEntry(retry.position, retry.visit);
  }
}

function retainMountedView(returnControl: Element | null, scrollY = window.scrollY) {
  const owner = sessionOwnerKey(session);
  // The mounted view's own node, never another page shown in its place: an Agent page renders
  // hidden behind the page that stands in for it (finding 1542).
  const view = mountedViewState?.view ?? null;
  if (!owner || mountedRouteKey === null || !view?.isConnected || view.hidden) {
    return;
  }
  const state =
    mountedViewState?.reusable && mountedViewState.pending === 0 ? mountedViewState : null;
  let agentReturnControl: RetainedView["agentReturnControl"] = null;
  let returnFocus: ReturnFocus | null = null;
  if (returnControl instanceof HTMLElement && view.contains(returnControl)) {
    const link = linkFocus(returnControl);
    if (link) {
      returnFocus = link;
    } else if (returnControl.dataset.refocusKey) {
      returnFocus = { key: returnControl.dataset.refocusKey };
    } else if (state?.agent) {
      agentReturnControl = rememberAgentControl(view, returnControl);
    }
  }
  const route = navigation.retainedViewKey(mountedRouteKey);
  const position = mountedViewState?.agentListPosition;
  // A Retry can leave the position in the cache. Move it to the end so a
  // fresh link finds this visit even when clearing Search removed the draft.
  if (typeof position === "number") {
    retainedViews.delete(position);
  }
  retainEntry(position ?? route, {
    route,
    owner,
    agentSearch:
      position === undefined
        ? undefined
        : view.querySelector<HTMLInputElement>(agentSearchSelector)?.value,
    scrollY,
    returnFocus,
    view: {
      snapshot: state ? view : (view.cloneNode(true) as HTMLDivElement),
      state,
      agentReturnControl,
      title: app.querySelector<HTMLHeadingElement>(".content h1")?.textContent ?? null,
      scope: app.querySelector(".content .scope")?.textContent ?? null,
    },
  });
  mountedRouteKey = null;
}

// Finds the destination's retained view without removing it. The load forgets it only once it
// mounts or replaces the view; a load abandoned before then (Forward during a return's
// recheck, say) leaves it for the next return (finding 1441).
function peekRetainedView(address: string | null, list?: "current" | "latest") {
  const owner = sessionOwnerKey(session);
  if (!owner || !address) {
    return null;
  }
  // A deliberate Agents link reuses the most recently left list for this route.
  // History and ordinary rechecks instead want the specific visit at this position.
  let key = list === "current" ? (navigation.position ?? address) : address;
  if (list === "latest") {
    const saved = drafts.scope(retainedViewNamespace(address), "create");
    const { position } = responseFields(saved.get("agent-search"));
    // If the draft's visit is gone, rebuild from its query, not an older list.
    // With no draft, a surviving visit can still supply the place after Back.
    if (typeof position === "number") {
      key = position;
    } else {
      for (const [candidate, entry] of retainedViews) {
        if (entry.route === address && entry.owner === owner) {
          key = candidate;
        }
      }
    }
  }
  const retained = retainedViews.get(key);
  if (!retained || retained.route !== address || retained.owner !== owner) {
    return null;
  }
  return { key, retained };
}

// The offline sidebar has no Namespace. Freeze the available places when
// the link is followed, before a jump through history can change the drafts.
function pendingListPlaces(current: Route) {
  const places: NonNullable<RetainedEntry["pendingPlaces"]> = new Map();
  const ids = new Set(drafts.namespacesWith("create", "agent-search"));
  for (const entry of retainedViews.values()) {
    const id = entry.agentSearch !== undefined && retainedViewNamespace(entry.route);
    if (id) {
      ids.add(id);
    }
  }
  for (const id of ids) {
    const entry = peekRetainedView(routeKey(current, id), "latest")?.retained;
    const { query } = responseFields(drafts.scope(id, "create").get("agent-search"));
    places.set(id, {
      agentSearch: entry?.agentSearch ?? (typeof query === "string" ? query : undefined),
      scrollY: entry?.scrollY ?? 0,
      returnFocus: entry?.returnFocus ?? null,
    });
  }
  return places;
}

function forgetRetainedView(taken: ReturnType<typeof peekRetainedView>, keepVisit = false) {
  if (taken && retainedViews.get(taken.key) === taken.retained) {
    // Drop the snapshot even when the visit itself is consumed. A pending
    // load can still hold the place after its entry leaves the cache.
    taken.retained.view = null;
    if (typeof taken.key === "number" && (keepVisit || taken.key !== navigation.position)) {
      return;
    }
    retainedViews.delete(taken.key);
  }
}

// Names a pending recheck so a held page is not mistaken for a stuck one (finding 1442).
// Floating Agent checks stay in view without moving the page.
function showStillChecking(floatingIn: Element | null = null) {
  const container = floatingIn ?? app.querySelector(".content .page-actions");
  if (!container?.isConnected) {
    return () => {};
  }
  const note = element("p", {
    className: floatingIn
      ? "checking-status checking-status--mounted progress-label"
      : "checking-status progress-label",
    role: "status",
  });
  container.prepend(note);
  note.textContent = "Still checking…";
  return () => note.remove();
}

// On a return, keeps the page already on screen, inert, in a fresh pending shell while the
// retained route's admission and reads run. A retained view is then never painted before it revalidates
// (finding 1412), and returns do not flash a loading state (finding 1415). The pending shell is
// the shown page's own: the navigation and header change together with the body, never around
// it (finding 1515). Its selector names the destination's Namespace, but a Namespace recovery
// block appears only if the shown page had one (finding 1527). Returns null when no page is shown.
// keepFocus: focus in the shown page, which falls to the body once the page goes inert, on its
// heading (which the console focused, say for a load this one replaces), or in the sidebar, whose
// pressed link the pending shell replaces, moves to the held heading instead (findings 1626,
// 1636, 1653).
function holdShownView({ busyCue = true, keepFocus = false } = {}) {
  const view = app.querySelector<HTMLDivElement>('.content [aria-live="polite"]');
  if (!view || shownFeature === null) {
    return null;
  }
  const focused = document.activeElement;
  const title = app.querySelector<HTMLHeadingElement>(".content h1")?.textContent;
  const scope = app.querySelector(".content .scope")?.textContent;
  const diagnostics = app.querySelector<NonNullable<Shell["diagnostics"]>>(".runtime-debug");
  const scrollY = window.scrollY;
  const recovery = app.querySelector(".content > .namespace-recovery, .content > p.scope") !== null;
  // An Agent page's own header actions (Create new version) stay with it, inert like the page.
  const pageActions = app.querySelector<HTMLElement>(".content .page-header .page-view-actions");
  const focusHeld =
    keepFocus &&
    (view.contains(focused) ||
      pageActions?.contains(focused) === true ||
      focused === app.querySelector<HTMLHeadingElement>(".content h1") ||
      app.querySelector(".sidebar")?.contains(focused) === true);
  const shell = renderShell(shownFeature, true, {
    recovery,
    page: shownPage,
    agentScope: shownAgentScope,
  });
  if (title) {
    app.querySelector<HTMLHeadingElement>(".content h1")!.textContent = title;
  }
  if (scope) {
    app.querySelector<HTMLElement>(".content .scope")!.textContent = scope;
  }
  view.inert = true;
  view.setAttribute("aria-busy", "true");
  if (pageActions) {
    pageActions.inert = true;
    shell.actions.append(pageActions);
  }
  // Navigation dims the held page after a moment (finding 1447); a refocus recheck keeps its
  // look. The class lives on this load's shell, so the next shell drops it.
  app.querySelector<HTMLElement>(".content")!.classList.toggle("holding", busyCue);
  shell.view.replaceWith(view);
  shell.view = view;
  if (shell.diagnostics && diagnostics) {
    diagnostics.inert = true;
    shell.diagnostics.replaceWith(diagnostics);
    shell.diagnostics = diagnostics;
  }
  window.scrollTo({ top: scrollY, left: 0 });
  if (focusHeld) {
    app.querySelector<HTMLHeadingElement>(".content h1")!.focus({ preventScroll: true });
  }
  return shell;
}

// Native history restoration clamps the list's offset to the height of the held page.
function atListScroll(listScrollY: number) {
  const scroller = document.scrollingElement;
  if (!scroller) {
    return false;
  }
  const restoredY = Math.max(
    0,
    Math.min(listScrollY, scroller.scrollHeight - scroller.clientHeight),
  );
  return Math.abs(window.scrollY - restoredY) <= 1;
}

// After popstate, native restoration can apply the list's offset while the Agent is still on
// screen. Check once before paint, after the shell's own focus transfer.
function keepHeldAgentScroll(view: HTMLElement, scrollY: number, listScrollY: number) {
  const focused = document.activeElement;
  const href = location.href;
  const { signal, stop } = watchForReaderMovement(["touchstart", "visibilitychange", "popstate"]);
  requestAnimationFrame(() => {
    if (signal.aborted) {
      return;
    }
    stop();
    if (
      document.hidden ||
      !document.hasFocus() ||
      document.activeElement !== focused ||
      location.href !== href ||
      !view.isConnected ||
      !view.inert ||
      view.getAttribute("aria-busy") !== "true" ||
      window.scrollY === scrollY
    ) {
      return;
    }
    if (atListScroll(listScrollY)) {
      window.scrollTo({ top: scrollY, left: window.scrollX, behavior: "instant" });
    }
  });
}

const agentSearchSelector = 'input[type="search"][data-refocus-key="agent-search"]';

function captureAgentSearch(route: string) {
  const input = document.activeElement;
  const owner = sessionOwnerKey(session);
  if (!owner || !(input instanceof HTMLInputElement) || !input.matches(agentSearchSelector)) {
    return null;
  }
  const { value, selectionStart, selectionEnd, selectionDirection } = input;
  const range = [selectionStart, selectionEnd, selectionDirection ?? undefined] as const;
  return { owner, route, value, range };
}

type AgentSearchFocus = NonNullable<ReturnType<typeof captureAgentSearch>>;

function matchingAgentSearch(view: HTMLElement, search: AgentSearchFocus) {
  const input = view.querySelector<HTMLInputElement>(agentSearchSelector);
  return input?.value === search.value && !input.disabled && input.checkVisibility() ? input : null;
}

function restoreAgentSearch(view: HTMLElement, search: AgentSearchFocus) {
  if (document.hidden || !document.hasFocus() || document.activeElement !== document.body) {
    return;
  }
  const input = matchingAgentSearch(view, search);
  if (input) {
    input.focus();
    input.setSelectionRange(...search.range);
  }
}

// Only the uninterrupted focus on this error panel's Retry can carry the selection forward.
function focusSearchRetry(view: HTMLElement, signal: AbortSignal, discard: () => void) {
  const retry = view.querySelector<HTMLButtonElement>(":scope > .state-panel > button");
  if (!retry || !document.hasFocus() || document.activeElement !== document.body) {
    return discard();
  }
  retry.addEventListener("blur", discard, { once: true, signal });
  retry.addEventListener(
    "keydown",
    ({ key }) => {
      if (key === "Escape") {
        discard();
      }
    },
    { signal },
  );
  signal.addEventListener("abort", discard, { once: true });
  retry.focus();
  if (document.activeElement !== retry) {
    discard();
  }
}

function keyedControl(view: HTMLElement, key: string, fallbackKey: string | null) {
  const controls = Array.from(
    view.querySelectorAll<HTMLElement & { disabled?: boolean }>("[data-refocus-key]"),
  );
  const find = (wanted: string | null) =>
    controls.find(
      (item) => item.dataset.refocusKey === wanted && !item.disabled && item.checkVisibility(),
    );
  return find(key) ?? find(fallbackKey);
}

function returnControlIn(view: HTMLElement, target: ReturnFocus) {
  if ("href" in target && target.pendingLink) {
    return keyedControl(view, target.pendingLink.key, target.pendingLink.fallbackKey);
  }
  const selector =
    "href" in target ? "a[href], [data-return-focus-href]" : "button[data-refocus-key]";
  return Array.from(view.querySelectorAll<HTMLElement & { href?: string }>(selector)).find(
    (item) =>
      ("href" in target
        ? (item.dataset.returnFocusHref ?? item.href) === target.href
        : item.dataset.refocusKey === target.key) && item.checkVisibility(),
  );
}

// The control focused in the shown page, which a refocus recheck blurs when it holds the page
// inert (finding 1654). restore() gives focus back once the page remounts (an input keeps its
// caret), unless the reader has moved focus since. A deployment link that the list's reread
// replaced gives it to the cell's pending deployment instead, as Back does, and so does a
// pending deployment that a second refocus's reread replaced (finding 1663). A shell control
// outside the page (sidebar, page header, navigation toggle), which the recheck's shells replace,
// gives it to the same control in the remounted shell, unless that control is gone or disabled
// (finding 1662). A recheck that rebuilds the page instead gives focus to the control that
// carries the same data-refocus-key, such as an Agents list row's name or icon (finding D814).
// When that control is gone or natively disabled, such as Stop on a row whose Agent another
// person stopped before a version was selected, focus goes to the control its
// data-refocus-fallback names (the row's name), and when the row is gone too, to the page
// heading, not to the body (finding 2967).
function focusInShownView() {
  const view = app.querySelector<HTMLDivElement>('.content [aria-live="polite"]');
  const focused = document.activeElement;
  const inView = view?.contains(focused) === true;
  const shellControl = !inView && focused?.closest?.(".shell") != null;
  if (
    (!(focused instanceof HTMLElement) && !(focused instanceof SVGElement)) ||
    (!inView && !shellControl)
  ) {
    return null;
  }
  const link = linkFocus(focused);
  const href = link?.href;
  const key = inView ? (focused.dataset?.refocusKey ?? null) : null;
  const fallbackKey = key ? (focused.dataset.refocusFallback ?? null) : null;
  // A version link can be replaced by a pending control with the same key and a row fallback.
  const pendingLink = inView ? (link?.pendingLink ?? null) : null;
  return {
    pendingLink,
    restore(remounted: HTMLElement, { rebuilt = false, revealRowTarget = false } = {}) {
      if (!document.hasFocus() || document.activeElement !== document.body) {
        return;
      }
      const target = rebuilt
        ? key &&
          (keyedControl(remounted, key, fallbackKey) ??
            app.querySelector<HTMLHeadingElement>(".content h1"))
        : shellControl
          ? shellUI.matchingControl(focused)
          : remounted.contains(focused)
            ? focused
            : pendingLink
              ? keyedControl(remounted, pendingLink.key, pendingLink.fallbackKey)
              : href &&
                Array.from(
                  remounted.querySelectorAll<HTMLElement>("[data-return-focus-href]"),
                ).find((item) => item.dataset.returnFocusHref === href);
      if (!target) {
        return;
      }
      // A second refocus can replace the pending deployment. Carry its reveal
      // only if the reader stayed where the first one left them.
      if (!rebuilt && pendingLink && target.dataset.refocusKey === pendingLink.key) {
        const position = focused.dataset.refocusScroll;
        if (position !== undefined && position === agentListScrollPosition(target)) {
          target.dataset.refocusScroll = position;
        }
      }
      // The heading is the fallback when neither the control nor its row survived.
      const headingFallback = revealRowTarget && target.dataset.refocusKey === undefined;
      target.focus({ preventScroll: !headingFallback });
      if (
        rebuilt &&
        document.activeElement === target &&
        target.dataset.refocusKey === key &&
        focused instanceof HTMLInputElement &&
        target instanceof HTMLInputElement &&
        focused.type === "search" &&
        target.type === "search" &&
        target.value === focused.value
      ) {
        target.setSelectionRange(
          focused.selectionStart,
          focused.selectionEnd,
          focused.selectionDirection ?? undefined,
        );
      }
      // A rebuilt row can be taller than the one it replaces: a reread that finds the Agent
      // deleting adds its badge above the row's icons. The restored icon then sat cut off at the
      // viewport's bottom with its row note below the fold (finding 2976). Keep the control's
      // area (the cell with its note) in view, moving the page only as far as that needs.
      // If the row is gone, the fallback heading can need the same reveal.
      if (rebuilt && target.dataset.refocusKey !== undefined && (!pendingLink || revealRowTarget)) {
        (target.closest("[data-refocus-area]") ?? target).scrollIntoView({ block: "nearest" });
        // The pending revision may hand focus to the Agent name, above it on a phone.
        // Carry the reveal only while the reader stays where this reveal left them.
        if (pendingLink && target.dataset.returnFocusHref === pendingLink.href) {
          target.dataset.refocusScroll = agentListScrollPosition(target);
        }
      }
    },
  };
}

// Mounts a retained view that revalidated unchanged, active at once.
function mountRetainedView(current: Route, retained: RetainedView, feature: Page) {
  const shell = renderShell(feature, false);
  if (retained.title) {
    app.querySelector<HTMLHeadingElement>(".content h1")!.textContent = retained.title;
  }
  if (retained.scope) {
    app.querySelector<HTMLElement>(".content .scope")!.textContent = retained.scope;
  }
  retained.snapshot.inert = false;
  retained.snapshot.style.removeProperty("opacity");
  shell.view.replaceWith(retained.snapshot);
  shell.view = retained.snapshot;
  if (retained.state?.pageActions) {
    retained.state.pageActions.inert = false;
    retained.state.pageActions.style.removeProperty("opacity");
    shell.actions.append(retained.state.pageActions);
  }
  if (shell.diagnostics && retained.state?.diagnostics) {
    retained.state.diagnostics.inert = false;
    retained.state.diagnostics.hidden = false;
    shell.diagnostics.replaceWith(retained.state.diagnostics);
    shell.diagnostics = retained.state.diagnostics;
  }
  mountedRouteKey = routeKey(current);
  return shell;
}

function markMountedRoute(current: Route) {
  mountedRouteKey = routeKey(current);
  if (mountedViewState && isAgentList(current)) {
    // Both pushState and popstate have already moved by the time we leave this view.
    mountedViewState.agentListPosition = navigation.position;
  }
}

function resetReads({
  retainView = false,
  returnControl = null,
  keepShell = false,
  retainedScrollY,
}: {
  retainView?: boolean;
  returnControl?: Element | null;
  keepShell?: boolean;
  retainedScrollY?: number | undefined;
} = {}) {
  const resumeDrafts = drafts.suspend();
  if (mountedViewState) {
    mountedViewState.deferredConfigurationFocus?.cancel.abort();
    delete mountedViewState.deferredConfigurationFocus;
    delete mountedViewState.deferredAgentSearch;
    mountedViewState.resumeDrafts = resumeDrafts;
    mountedViewState.active = null;
  }
  navigateAgentTab = null;
  leaveGuard = null;
  writeInFlight = null;
  mountedAgent = null;
  // Each page load confirms Installation administration again before its reads that need it.
  administrationConfirmed = false;
  administrationCheck = null;
  clearPasswordInputs();
  if (!keepShell) {
    shellUI.reset();
  }
  if (retainView) {
    retainMountedView(returnControl, retainedScrollY);
  } else {
    mountedRouteKey = null;
  }
  mountedViewState = null;
  return lifetime.reset();
}

// The header shape for a route: an Agent's page and Create Agent lead with ← Agents and carry a
// meta row (the ID, the Namespace) under the title; collections do not (UX spec 3.2).
function headerPage(current: Route): NonNullable<ShellState["page"]> | null {
  if (current.feature !== "agents") {
    return null;
  }
  if (current.creating) {
    return { creating: true };
  }
  return current.agentId ? { agentId: current.agentId } : null;
}

function collectionPath(feature: string, namespacePath: string | null) {
  if (feature === "namespaces") {
    return "/namespaces";
  }
  if (feature === "backends") {
    return "/backends";
  }
  if (namespacePath !== null && feature === "credentials") {
    return `${namespacePath}/credential-sources`;
  }
  return namespacePath !== null && feature === "agents" ? `${namespacePath}/agents` : null;
}

const debugStorageKey = "oce.console.debug";

function readDebugPreference() {
  try {
    return localStorage.getItem(debugStorageKey) === "true";
  } catch {
    return false;
  }
}

function renderShell(
  feature: Page,
  namespaceAdmissionPending = false,
  {
    recovery = true,
    page = headerPage(route()),
    agentScope = page?.agentId ? namespaceId : undefined,
  }: Pick<ShellState, "page" | "recovery"> & { agentScope?: string | null | undefined } = {},
) {
  shownFeature = feature;
  shownPage = page;
  shownAgentScope = agentScope;
  const shell = shellUI.renderShell(feature, {
    session,
    namespaces,
    namespaceId,
    observabilityUrl,
    debug: readDebugPreference(),
    namespaceAdmissionPending,
    installationAdmin: installationAdmin === true,
    recovery,
    page,
  });
  if (feature === "backends" && backendsDenied && shell.scopeSelector) {
    shell.scopeSelector.hidden = true;
  }
  return shell;
}

function renderPendingNamespaceShell(feature: Page) {
  const shell = renderShell(feature, true);
  loadingPanel(shell.view, "Checking Namespace access.");
  return shell;
}

function clearPrivate(offlineAccount: Session | null = null, keepListVisits = false) {
  session = offlineAccount;
  backendsDenied = false;
  namespaces = [];
  namespaceId = null;
  observabilityUrl = null;
  observabilityOwner = null;
  installationAccessProbe = null;
  installationAdmin = null;
  if (offlineAccount || keepListVisits) {
    invalidatePreviews();
    mountedRouteKey = null;
  } else {
    clearRetainedViews();
  }
  clearRuntimeDenials();
}

function clearDrafts() {
  discardCreationOnExit = null;
  drafts.clear();
  draftUserId = null;
}

function showExpiredLogin() {
  const current = route();
  // Keep only a validated read destination; reset private views and drafts in showLogin.
  const destination = pendingIntent ?? loginDestination(current);
  showLogin("Your session has expired.", destination);
}

function showLogin(message: LoginMessage = "", destination: Intent | null = null, restart = false) {
  // A message may depend on whether ordinary accounts can use a password.
  const initialMessage = typeof message === "string" ? message : "Could not complete sign-in.";
  clearDrafts();
  const loginView = resetReads();
  clearPrivate();
  pinnedSessionKey = null;
  confirming = null;
  pendingIntent = null;
  if (restart) {
    guardSignIn("/console/login");
  } else {
    replaceUrl("/console/login");
  }
  const username = element("input", {
    id: "username",
    name: "username",
    type: "email",
    autocomplete: "username",
    required: "",
    "aria-describedby": "username-hint",
  });
  const password = element("input", {
    id: "password",
    name: "password",
    type: "password",
    autocomplete: "current-password",
    required: "",
  });
  const feedback = statusBlock("danger", null, initialMessage);
  function describeCallback(password: boolean) {
    if (typeof message === "function" && feedback.textContent === initialMessage) {
      feedback.textContent = message(password);
    }
  }
  // The page's one line under the title also describes the email field (UX spec 3.12).
  const usernameHint = element(
    "p",
    { id: "username-hint", className: "muted auth-intro" },
    "Checking sign-in methods…",
  );
  // Recovery-only password sign-in hides the form until the recovery path is chosen.
  let recoveryOnly = false;
  const submit = element(
    "button",
    { type: "submit", className: "button button--primary" },
    "Sign in",
  );
  const form = element(
    "form",
    { hidden: true },
    element("label", { for: "username" }, "Email"),
    username,
    element("label", { for: "password" }, "Password"),
    password,
    feedback,
    submit,
  );
  const providerButton = (provider: ExternalProvider) => {
    const { route: providerRoute, label, origin, pathname } = provider;
    const control = button(`Continue with ${label}`, async () => {
      if (pending) {
        return;
      }
      pending = true;
      setButtonsUnavailable(true);
      feedback.textContent = "";
      try {
        const result = await request(`/api/auth/providers/${providerRoute}/start`, {
          method: "POST",
        });
        if (!lifetime.isCurrent(loginView)) {
          return;
        }
        const { url, attemptId } = responseFields(result);
        const authorization = new URL(typeof url === "string" ? url : "");
        if (
          authorization.origin !== origin ||
          authorization.pathname !== pathname ||
          authorization.username !== "" ||
          authorization.password !== "" ||
          typeof attemptId !== "string" ||
          !bindingValue.test(attemptId)
        ) {
          throw new Error("Invalid authorization URL");
        }
        try {
          const attempt = JSON.stringify({
            route: providerRoute,
            label,
            attemptId,
            time: Date.now(),
            intent: validIntent(destination) ? destination : null,
          });
          sessionStorage.setItem(signedInStorageKey, "provider");
          sessionStorage.setItem(externalAttemptStorageKey, attempt);
          const saved = readSignIn();
          if (saved.stored !== attempt || saved.state !== "provider" || saved.obsolete) {
            throw new Error("Unreadable sign-in attempt");
          }
        } catch {
          restart = true;
          guardSignIn("/console/login");
          feedback.textContent =
            "This tab could not save the sign-in attempt. Check your browser's site storage and try again.";
          pending = false;
          setButtonsUnavailable(false);
          return;
        }
        location.assign(authorization.href);
      } catch (error) {
        if (!lifetime.isCurrent(loginView)) {
          return;
        }
        feedback.textContent = providerStartFailure(error, label, recoveryOnly);
        pending = false;
        setButtonsUnavailable(false);
      }
    });
    const icon = providerIcon(providerRoute === "google" ? "google" : "oidc");
    if (icon !== null) {
      control.prepend(icon);
    }
    return control;
  };
  const providerButtons: HTMLButtonElement[] = [];
  const recovery = button(
    "Recovery sign-in",
    () => {
      feedback.textContent = "";
      showPasswordForm();
      username.focus();
    },
    { tone: "link", className: "auth-recovery" },
  );
  function showPasswordForm() {
    const recoveryFocused = document.activeElement === recovery;
    recovery.hidden = true;
    form.insertBefore(feedback, submit);
    form.hidden = false;
    usernameHint.hidden = false;
    usernameHint.textContent = recoveryOnly
      ? "Use the recovery account's email."
      : "Use your account email.";
    if (recoveryFocused) {
      username.focus();
    }
  }
  function setButtonsUnavailable(unavailable: boolean) {
    setUnavailable(submit, unavailable, null);
    for (const control of providerButtons) {
      setUnavailable(control, unavailable, null);
    }
  }
  const providers = element("div", { className: "auth-providers" });
  let pending = false;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (pending || !form.reportValidity()) {
      return;
    }
    pending = true;
    setButtonsUnavailable(true);
    feedback.textContent = "";
    const email = username.value;
    const active = lifetime.capture();
    try {
      const signedIn = await request("/api/auth/sign-in/email", {
        method: "POST",
        body: { email, password: password.value },
      });
      if (!lifetime.isCurrent(active)) {
        return;
      }
      const { authenticated, sessionKey } = responseFields(signedIn);
      if (
        authenticated !== true ||
        (sessionKey !== undefined &&
          (typeof sessionKey !== "string" || !bindingValue.test(sessionKey)))
      ) {
        showLogin(restartSignIn, null, true);
        return;
      }
      pinnedSessionKey = sessionKey ?? null;
      confirming = sessionKey === undefined ? { email: email.trim().toLowerCase() } : "key";
      password.value = "";
      pendingIntent = destination;
      guardSignIn("/console/agents");
      await loadPage();
    } catch (error) {
      if (!lifetime.isCurrent(active)) {
        return;
      }
      feedback.textContent = passwordSignInFailure(error, recoveryOnly, restart);
    } finally {
      if (lifetime.isCurrent(active)) {
        pending = false;
        setButtonsUnavailable(false);
      }
    }
  });
  app.replaceChildren(
    element(
      "main",
      { className: "auth" },
      element("p", { className: "brand" }, ...brandContents("sign-in")),
      element("h1", {}, "Sign in"),
      usernameHint,
      form,
      providers,
      feedback,
      recovery,
    ),
    ...signInFooter(),
  );
  void request("/api/auth/providers")
    .then((data) => {
      const available = responseFields(data);
      if (lifetime.isCurrent(loginView)) {
        const external = discoverOidcProviders(available);
        if (available.google === true) {
          external.unshift(googleProvider);
        }
        for (const provider of external) {
          const control = providerButton(provider);
          setUnavailable(control, pending, null);
          providerButtons.push(control);
          providers.append(control);
        }
        // Wait for policy before offering passwords. Recovery remains available
        // during discovery, and an explicitly opened form is never pulled away.
        if (available.password === false) {
          recoveryOnly = true;
          usernameHint.textContent = "Use the recovery account's email.";
          usernameHint.hidden = form.hidden;
          if (external.length === 0) {
            providers.append(
              element(
                "p",
                {},
                "External sign-in is unavailable. Ask an Installation administrator for help.",
              ),
            );
          } else {
            describeCallback(false);
          }
        } else {
          describeCallback(true);
          showPasswordForm();
        }
      }
    })
    .catch(() => {
      // Password sign-in remains available when provider discovery fails.
      if (lifetime.isCurrent(loginView)) {
        describeCallback(true);
        showPasswordForm();
      }
    });
}

// The sign-in page footer names the build it serves, from the meta tag the image bakes in; a
// development build has none, so the footer is left out.
function signInFooter() {
  const revision =
    document.querySelector<HTMLMetaElement>('meta[name="occ-build-revision"]')?.content ?? "";
  return /^[a-f0-9]{40}$/.test(revision)
    ? [
        element(
          "footer",
          { className: "auth-footer" },
          `OpenClaw Enterprise · build ${revision.slice(0, 8)}`,
        ),
      ]
    : [];
}

function showCheckingSession(checking = () => true) {
  const first = app.firstElementChild;
  const shown = first instanceof HTMLElement && first.classList.contains("startup") ? first : null;
  // Destination recovery can continue in another loadPage without restarting this status.
  if (shown?.dataset.session !== undefined) {
    return;
  }
  // The shell's static status (index.html) paints before any script, so a slow link never
  // shows a blank page. Take it over in place: the status never blanks or moves (finding 1444).
  const status = shown ?? element("p", { className: "startup", role: "status" });
  status.classList.add("progress-label");
  status.dataset.session = "";
  if (!shown) {
    app.replaceChildren(status);
  }
  // Delay the announcement, never the session check or the view that replaces it. It waits
  // until the status is visible, so screen readers announce the change.
  setTimeout(() => {
    if (status.isConnected && checking()) {
      status.textContent = "Checking session…";
    }
  }, startupStatusDelayMs);
}

function watchForReaderMovement(
  additionalEvents: string[] = [],
  expectedHeading?: () => HTMLElement | null,
) {
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, lifetime.signal]);
  const stop = () => cancel.abort();
  const onMovement = (event: Event) => {
    if (
      (event.type === "blur" || event.type === "focusin") &&
      event.target === expectedHeading?.()
    ) {
      return;
    }
    stop();
  };
  for (const event of [
    "focusin",
    "blur",
    "keydown",
    "input",
    "pointerdown",
    "wheel",
    "pagehide",
    ...additionalEvents,
  ]) {
    window.addEventListener(event, onMovement, { capture: true, passive: true, signal });
  }
  return { signal, stop };
}

// Chrome restores the previous scroll position after the return popstate. Wait for that
// frame before focusing the existing explanation, unless the reader has already moved on.
function revealAfterReturn(feedback: HTMLElement) {
  const message = feedback.firstChild;
  const { signal, stop } = watchForReaderMovement();
  // A canceled traversal has no popstate. A later visit to that same entry must not
  // inherit its focus request. Older browsers still use the ordinary history path.
  window.navigation?.addEventListener(
    "navigate",
    (event) => event.signal.addEventListener("abort", stop, { signal }),
    { once: true, signal },
  );
  return () => {
    requestAnimationFrame(() => {
      if (signal.aborted) {
        return;
      }
      stop();
      if (
        !resumePending &&
        !loggingOut &&
        document.hasFocus() &&
        feedback.isConnected &&
        feedback.firstChild === message
      ) {
        // Calling focus() again does not reveal a message the reader scrolled away from.
        if (document.activeElement === feedback) {
          const { top, bottom } = feedback.getBoundingClientRect();
          if (top < 0 || bottom > window.innerHeight) {
            feedback.scrollIntoView({ block: "center" });
          }
        } else {
          shellUI.focusLeaveFeedback(feedback);
        }
      }
    });
  };
}

async function loadPage({
  fromNavigation = false,
  reuseView = fromNavigation,
  fromRefresh = false,
  confirmAgentPermissions: confirmOnLoad = reuseView && !fromNavigation,
  // Set only by Back and Forward (popstate).
  restoreHistory = null,
  openingAgent = false,
  // Set only by the load that follows a chat-link lookup that failed (finding 1450).
  chatLinkFailure = null,
  agentsLanding = null,
  retrySearch = null,
  retryListReturn = null,
}: {
  fromNavigation?: boolean;
  reuseView?: boolean;
  fromRefresh?: boolean;
  confirmAgentPermissions?: boolean;
  restoreHistory?: RestoreHistory | null;
  openingAgent?: boolean;
  chatLinkFailure?: keyof typeof chatLinkFailures | null;
  agentsLanding?: AgentsLanding | null;
  retrySearch?: AgentSearchFocus | null;
  retryListReturn?: ListRetry | null;
} = {}) {
  noteConsoleLoad();
  if (loggingOut) {
    return;
  }
  // A refocus or visibility recheck of the shown page, as opposed to a navigation.
  const resumingView = reuseView && !fromNavigation;
  const current = route();
  // A Retry must keep confirming draft Channels access even if Refresh fails before reading the
  // Agent. Resolve an implicit revision from the mounted route until the fresh Agent is read.
  const confirmForAgent = (agent: AgentRead | null | undefined) =>
    confirmOnLoad ||
    (fromRefresh &&
      Boolean(current.agentId) &&
      current.url.searchParams.get("tab") === "channels" &&
      (current.url.searchParams.get("revision") ?? agent?.activeRevisionId ?? "draft") === "draft");
  let confirmAgentPermissions = confirmForAgent(
    mountedRouteKey === routeKey(current) ? mountedAgent : null,
  );
  const privatePage = hasKey(pages, current.feature) ? current.feature : null;
  const nativeIntent = takeNativeFragment(current);
  if (fromNavigation && nativeIntent === null) {
    pendingIntent = null;
  }
  if (nativeIntent !== null) {
    pendingIntent = nativeIntent;
  }
  let feedback: HTMLElement | undefined;
  const tabNavigation =
    fromNavigation &&
    navigateAgentTab?.(current.url, (node) => {
      feedback = node;
    });
  if (tabNavigation === "blocked") {
    // Back or Forward already moved to an existing entry. Return to the tab we kept open,
    // leaving that entry intact; only a newly requested navigation needs its URL replaced.
    if (restoreHistory && feedback) {
      restoreHistory(mountedRouteKey!, revealAfterReturn(feedback));
    } else {
      (restoreHistory ?? replaceUrl)(mountedRouteKey!);
    }
    return;
  }
  if (tabNavigation) {
    markMountedRoute(current);
    return;
  }
  // Same-version tab changes stay in the mounted page. Leaving it during a pending write
  // returns the browser to the entry we kept open, preserving both Back and Forward.
  if (restoreHistory && mountedRouteKey !== null && leaveGuard?.({ pendingOnly: true })) {
    restoreHistory(mountedRouteKey);
    return;
  }
  const knownPrivateState = session !== null && privatePage !== null;
  const abandonedCreation =
    fromNavigation &&
    discardCreationOnExit !== null &&
    (!current.creating || current.namespace !== discardCreationOnExit.namespaceId)
      ? discardCreationOnExit
      : null;
  const previousMountedRouteKey = mountedRouteKey;
  const previousRetainedViewKey =
    previousMountedRouteKey && navigation.retainedViewKey(previousMountedRouteKey);
  const targetAddress = routeKey(current, current.namespace);
  const targetRetainedViewKey = targetAddress && navigation.retainedViewKey(targetAddress);
  const agentList = isAgentList(current);
  let listRoute = agentList && current.namespace ? targetAddress : null;
  const listPosition = agentList ? navigation.position : null;
  // A failed offline link has a position before it has a Namespace. Keep
  // that intent in the same bounded history as other visits, never in a row.
  const positionEntry = listPosition !== null ? retainedViews.get(listPosition) : undefined;
  const savedPosition =
    positionEntry !== undefined &&
    positionEntry.owner === draftUserId &&
    positionEntry.route === targetAddress;
  const retryingList =
    agentList && retryListReturn !== null && retryListReturn.position === listPosition;
  // Refresh restores the search but keeps focus on its own button.
  const returningToList = (agentList && restoreHistory !== null) || retryingList;
  // Capture the current history return before resetting the previous load and its listeners.
  const continuingDraftFocus =
    resumingView &&
    peekRetainedView(targetRetainedViewKey)?.retained.view?.pendingDraftFocus?.() === true;
  // Save/reload actions discard the editor even when they reorder URL parameters.
  // Two Agents list visits can have identical addresses but different searches.
  if (
    fromNavigation &&
    ((!returningToList && previousMountedRouteKey === routeKey(current)) ||
      (!restoreHistory &&
        previousRetainedViewKey !== null &&
        previousRetainedViewKey === targetRetainedViewKey))
  ) {
    reuseView = false;
  }
  const agentHistory =
    fromNavigation &&
    restoreHistory !== null &&
    reuseView &&
    current.agentId !== null &&
    namespaceId === current.namespace;
  namespaceId = current.namespace;
  if (
    fromRefresh &&
    (current.feature === "backends" || current.feature === modelProvidersPage || current.agentId) &&
    installationAdmin === false
  ) {
    // Refresh on Backends and Model providers checks Installation administration again instead of
    // reusing the settled answer (finding 2622): a permission answer, or one probe without one.
    // So does an Agent page's, whose Access tab and administrator-only reads a refusal there
    // turned off while the page was open (finding D792).
    forgetInstallationAccess();
    observabilityOwner = null;
    installationAdmin = null;
  }
  if (fromRefresh && current.agentId && current.namespace) {
    // Refresh checks access again: an Agent's Logs view asks again instead of reusing a denial
    // remembered earlier in this sign-in (finding 2566).
    forgetRuntimeDenials(current.namespace, current.agentId);
    forgetAgentRevisionDenials(sessionOwnerKey(session), current.namespace, current.agentId);
  }
  const deferredSearch =
    resumingView && !document.hidden && document.activeElement === document.body
      ? mountedViewState?.deferredAgentSearch
      : undefined;
  const focused = document.activeElement;
  const { agentId } = current;
  // Only a switch from this Agent’s picker. Links and history have their own focus targets.
  const switchingVersion =
    fromNavigation &&
    !restoreHistory &&
    agentId &&
    current.namespace &&
    matchesAgentIdentity(mountedAgent, agentId, current.namespace) &&
    focused instanceof HTMLSelectElement &&
    focused.id === "revision-selector" &&
    mountedViewState?.view.contains(focused);
  // Only resume the tab or its editing controls. Returning must not put a destructive action under Enter.
  const leavingDraftControl =
    agentHistory &&
    mountedAgent?.id === current.agentId &&
    focused?.matches(
      '.agent-tabs [role="tab"][aria-selected="true"], button[data-opens="configuration-editor"], textarea#configuration-json',
    );
  const shellHadFocus =
    agentHistory &&
    focused?.closest(".shell") &&
    !focused.matches(".content h1") &&
    !mountedViewState?.view.contains(focused);
  // Back can leave the focused row for a different Agent, even during a refocus
  // check. Save the link before the check makes the list inert.
  const leavingAgentLink =
    (restoreHistory || resumingView) &&
    mountedViewState?.agentListPosition !== undefined &&
    focused instanceof HTMLElement &&
    focused.closest(".agent-table") &&
    linkFocus(focused);
  const outgoingAgentView =
    fromNavigation &&
    restoreHistory !== null &&
    reuseView &&
    !current.url.hash &&
    previousMountedRouteKey &&
    mountedAgent?.namespaceId === current.namespace
      ? mountedViewState?.view
      : undefined;
  const active = resetReads({
    retainView: knownPrivateState,
    // Namespaces rows and snapshot shortcuts mark themselves for return focus too.
    returnControl:
      leavingDraftControl ||
      leavingAgentLink ||
      (focused instanceof HTMLAnchorElement &&
        (openingAgent || focused.matches("[data-return-focus-href]")))
        ? focused
        : null,
  });
  if (abandonedCreation) {
    const creationDrafts = drafts.scope(abandonedCreation.namespaceId, "create");
    creationDrafts.forget("create");
    creationDrafts.forget("channels");
    if (previousRetainedViewKey !== null) {
      retainedViews.delete(previousRetainedViewKey);
    }
    discardCreationOnExit = null;
  }
  const freshListLink = agentList && fromNavigation && !restoreHistory;
  const listVisit = freshListLink && listRoute ? "latest" : "current";
  const pendingOwner = draftUserId;
  const pendingPlaces =
    freshListLink && !listRoute && pendingOwner && pendingOwner === sessionOwnerKey(session)
      ? pendingListPlaces(current)
      : savedPosition
        ? positionEntry.pendingPlaces
        : undefined;
  let taken = knownPrivateState
    ? peekRetainedView(targetRetainedViewKey, listRoute ? listVisit : undefined)
    : null;
  // A traversal during a refocus check rebuilds the page, but still returns to this visit.
  const restoreEntry = reuseView || returningToList;
  if (!restoreEntry) {
    // Discard the shown view immediately, but keep the list's place until a
    // replacement succeeds. A failed or abandoned load cannot reuse old rows.
    forgetRetainedView(taken, listRoute !== null);
  }
  const retryVisit =
    retryingList && retryListReturn.visit?.route === listRoute ? retryListReturn.visit : null;
  const initialEntry = retryVisit ?? taken?.retained ?? null;
  // Only a fresh link can borrow the Namespace draft after its view expires.
  // Reloads and history misses must not take a different position's query.
  const listQuery = (entry: RetainedEntry | null, selection: string | null) => {
    if (entry || listVisit === "current") {
      return entry?.agentSearch;
    }
    const saved = drafts.scope(selection, "create");
    const { query } = responseFields(saved.get("agent-search"));
    return typeof query === "string" ? query : undefined;
  };
  const retainedView = initialEntry?.view ?? null;
  let retained = initialEntry;
  const listPlace = (entry: RetainedEntry | null): ListRetry["visit"] => {
    const unresolved = !listRoute && pendingPlaces && pendingOwner === draftUserId;
    const destination = unresolved ? targetAddress : listRoute;
    if (
      !destination ||
      listPosition === null ||
      !draftUserId ||
      (entry && entry.owner !== draftUserId)
    ) {
      return null;
    }
    const query = listRoute ? listQuery(entry, current.namespace ?? namespaceId) : undefined;
    if (query === undefined && !unresolved) {
      return null;
    }
    return {
      route: destination,
      owner: draftUserId,
      agentSearch: query,
      scrollY: entry?.scrollY ?? 0,
      returnFocus: entry?.returnFocus ?? null,
      view: null,
      ...(unresolved ? { pendingPlaces } : {}),
    };
  };
  // Back can cancel a fresh link before admission or the first list read
  // settles. Forward will look up this position, not the one it borrowed.
  if (freshListLink) {
    retainListDestination({ position: listPosition, visit: listPlace(retained) });
  }
  // An Agent link opens its destination immediately. Other visits keep the shown page inert
  // until a retained view revalidates or admission and the destination's first read settle.
  // On a navigation, focus that was in the held page waits on its heading until the destination
  // takes it: the Agent's heading for an Agent page loading behind it (the new version an
  // admitted deployment opens, say; finding 1626), or the Agent's link on a return to the Agents
  // list (finding 1636). The pending shell also replaces a pressed sidebar link (finding 1653).
  // A tab return can restart navigation before the window gains focus. The heading can be
  // holding the reader's place for a draft editor or for an Agent in another Namespace.
  const resumingAgentHeading =
    continuingDraftFocus ||
    (resumingView &&
      !document.hidden &&
      agentId != null &&
      shownFeature === "agents" &&
      shownPage === null &&
      shownAgentScope === current.namespace &&
      focused?.matches(".content h1") === true);
  // Capture the reader's place before the held view blurs its control (finding 1654).
  let refocused = resumingView && !resumingAgentHeading ? focusInShownView() : null;
  // A reader who already scrolled away from the focused row should keep their place.
  const rowScroll =
    refocused &&
    listRoute !== null &&
    previousMountedRouteKey === listRoute &&
    focused?.matches(".agent-table [data-refocus-key]") &&
    inViewport(focused) &&
    // A pending link continues the previous reveal only if the reader stayed there.
    (!focused.hasAttribute("data-return-focus-href") ||
      focused.getAttribute("data-refocus-scroll") === agentListScrollPosition(focused))
      ? { x: window.scrollX, y: window.scrollY }
      : null;
  const trackDeletionLanding =
    agentsLanding === "deletion-status-unavailable" && listRoute !== null;
  let search =
    retrySearch ??
    (listRoute && previousMountedRouteKey === listRoute
      ? (deferredSearch ?? (refocused && captureAgentSearch(listRoute)))
      : null);
  let searchForRetry: AgentSearchFocus | null = null;
  let admittedSearch: AgentSearchFocus | null = null;
  const outgoingScrollY = listRoute && outgoingAgentView ? window.scrollY : 0;
  const changingAgentScope =
    knownPrivateState &&
    (fromNavigation || restoreHistory !== null) &&
    !openingAgent &&
    shownAgentScope !== undefined &&
    shownAgentScope !== current.namespace;
  let shell: LoadingShell | null = null;
  if (changingAgentScope) {
    // Show the destination without the previous Agent's ID, actions or data.
    shell = renderShell(privatePage, true, { page: null, agentScope: current.namespace });
    if (focused?.closest(".content, .sidebar")) {
      app.querySelector<HTMLElement>(".content h1")!.focus({ preventScroll: true });
    }
  } else if (knownPrivateState && !openingAgent) {
    shell = holdShownView({
      busyCue: !resumingView,
      keepFocus: !resumingView || resumingAgentHeading,
    });
  }
  const heldAgentReturn =
    listRoute &&
    outgoingAgentView &&
    shell?.view === outgoingAgentView &&
    initialEntry?.returnFocus &&
    "href" in initialEntry.returnFocus;
  // An interrupted navigation can clear mountedAgent while the same Agent is still on screen.
  const heldAgentShell =
    shell && (heldAgentReturn || (fromNavigation && agentId && shownPage?.agentId === agentId))
      ? shell.view.closest(".shell")
      : null;
  if (heldAgentReturn) {
    keepHeldAgentScroll(outgoingAgentView, outgoingScrollY, initialEntry.scrollY);
  }
  let held = shell !== null;
  // The stand-in's heading while it holds focus for the page loading behind it.
  let heldHeading =
    held &&
    document.activeElement instanceof HTMLElement &&
    document.activeElement === app.querySelector<HTMLHeadingElement>(".content h1")
      ? document.activeElement
      : null;
  const heldHeadingHasFocus = () =>
    heldHeading !== null &&
    document.activeElement === heldHeading &&
    (!resumingAgentHeading || (!document.hidden && document.hasFocus()));
  // A reader who moves away and back has still moved on. Exempt only our own heading transfer.
  let expectedHeading: HTMLElement | null = null;
  const returningToDraft =
    (agentHistory || continuingDraftFocus) &&
    retainedView?.state?.agent?.id === current.agentId &&
    current.url.searchParams.get("revision") === "draft" &&
    (current.url.searchParams.get("tab") ?? "configuration") === "configuration";
  // A public error panel has no session. Watch the reader now, then use
  // the visit only after the account and Namespace checks have succeeded.
  const trackListReturn =
    agentList &&
    (returningToList || freshListLink) &&
    (initialEntry !== null || savedPosition || !listRoute);
  const trackReturnFocus = returningToDraft || trackListReturn;
  let returnFocusMoved = Boolean(returningToDraft && shellHadFocus);
  const onFocus = (event: FocusEvent) => {
    // Chrome can refocus the same control before or after visibilitychange.
    // A move to any other control still cancels the return, even if focus comes back here.
    if (
      (returningToDraft && event.target === heldHeading) ||
      (rowScroll && event.target === focused)
    ) {
      return;
    }
    if (event.target !== expectedHeading && event.target !== document.body) {
      returnFocusMoved = true;
      // Both snapshots can return focus to Search if the new control later blurs.
      refocused = null;
      search = null;
      if (mountedViewState?.deferredAgentSearch) {
        delete mountedViewState.deferredAgentSearch;
        document.removeEventListener("focusin", onFocus, true);
      }
    }
  };
  if (search || trackReturnFocus || trackDeletionLanding || rowScroll) {
    document.addEventListener("focusin", onFocus, { capture: true, signal: lifetime.signal });
  }
  if (returningToDraft && retainedView?.agentReturnControl && shownPage?.agentId === agentId) {
    // Only the interrupted history load can offer its place to the next check of this draft.
    const draftView = retainedView;
    draftView.pendingDraftFocus = () => !returnFocusMoved && heldHeadingHasFocus();
    lifetime.signal.addEventListener(
      "abort",
      () => {
        delete draftView.pendingDraftFocus;
      },
      { once: true },
    );
  }
  const pendingSearch = () =>
    search &&
    search.route === listRoute &&
    search.route === routeKey(route()) &&
    search.owner === sessionOwnerKey(session) &&
    document.activeElement !== null &&
    document.activeElement === (retrySearch ? heldHeading : document.body)
      ? search
      : null;
  let returnFocus: ReturnFocus | null = null;
  // Gives a refocus its reader's place back once the reused view's shell is usable.
  let restoreRefocus: (() => void) | null = null;
  let pendingAgentHeading: HTMLHeadingElement | null = null;
  let focusAgentResult = false;
  let showDeletionStatusNotice = false;
  // The page kept on screen while an Agent's overview renders behind it, and the Agent's title
  // until it reveals (findings 1516, 1526).
  let shownStandIn: { view: HTMLElement } | null = null;
  let standInTitle: string | null = null;
  // The shell that says it is checking Namespace access, while it is the one shown.
  let pendingNamespaceShell: LoadingShell | null = null;
  // When the loading delay put a loading page on screen (performance.now()), or null.
  let loadingShownAt: number | null = null;
  let sessionResolved = false;
  let accessResolved = false;
  if (privatePage === null && current.feature !== "login") {
    publicPanel("Page not found", "This console page is unavailable.", "Go to Agents", () =>
      navigate("agents", current.namespace),
    );
    return;
  }
  // A load without a shown private page shows the startup status (no signed-in navigation
  // before the session check) and keeps it, as a held page stays, until the load outlasts
  // startupStatusDelayMs (a held page loadingDelayMs), so a fast one never flashes loading. A
  // load that continues from the startup status (a sign-in destination) keeps it too. A return's
  // held page stays until it revalidates (finding 1415). A signed-in load with no page to hold
  // (an error panel, say) shows the pending shell at once.
  const startup =
    !held && (!knownPrivateState || app.firstElementChild?.classList.contains("startup") === true);
  // Only a link from the open list sets openingAgent, so Back returns to that history entry.
  // No Agent name, fields or controls are shown until the ordinary access checks and read pass.
  // A second press before the first traversal lands would go back twice and can leave the
  // console, so only the first press navigates (finding 1459).
  let leaving = false;
  const backToAgents = (event: MouseEvent) => {
    (event.currentTarget as HTMLButtonElement).setAttribute("aria-disabled", "true");
    if (!leaving) {
      leaving = true;
      history.back();
    }
  };
  const openingAgentTitle = "Agent details";
  const showOpeningPanel = () => {
    shell = renderShell("agents", true);
    shell.view.replaceChildren(
      element(
        "section",
        { className: "state-panel" },
        element("p", { className: "progress-label", role: "status" }, "Loading agent details…"),
        button("Back to Agents", backToAgents),
      ),
    );
    shell.view.setAttribute("aria-busy", "false");
    pendingAgentHeading = app.querySelector<HTMLHeadingElement>(".content h1")!;
    pendingAgentHeading.textContent = openingAgentTitle;
    pendingAgentHeading.focus();
  };
  if (openingAgent && !startup) {
    openingAgentLoad = active;
    showOpeningPanel();
  } else if (!held) {
    if (startup || privatePage === null) {
      // An abandoned load may have left its Agent page hidden beside the status (finding 1537).
      for (const stale of app.querySelectorAll(":scope > .startup ~ *")) {
        stale.remove();
      }
      // Its text names the session check only while that check runs: a resolved load switches
      // to loading at the same delay instead (finding 1554).
      showCheckingSession(() => !sessionResolved);
    } else {
      shell = pendingNamespaceShell = renderPendingNamespaceShell(privatePage);
    }
  }
  // Replacing the public admission panel can blur its Retry button. Start
  // watching after that transfer, before any asynchronous admission check.
  const listScroll = trackListReturn
    ? {
        y: restoreHistory && initialEntry?.view === null ? null : window.scrollY,
        ...watchForReaderMovement(["touchstart", "visibilitychange"], () => expectedHeading),
      }
    : null;
  if (listScroll && listScroll.y === null) {
    // An interrupted visit can inherit the held detail's native scroll
    // offset after popstate. Watch input immediately, but measure after it.
    requestAnimationFrame(() => {
      if (!listScroll.signal.aborted) {
        listScroll.y = window.scrollY;
      }
    });
  }
  let restoreListScroll = false;
  const mayReturnFocus = () =>
    !trackReturnFocus ||
    (!returnFocusMoved &&
      (!listScroll || restoreListScroll) &&
      document.hasFocus() &&
      (!returningToDraft || !document.hidden));
  // A return or refocus that can reuse its retained view keeps the shown page and, past
  // stillCheckingDelayMs, says it is still checking. Other loads, Refresh included, show
  // loading after loadingDelayMs (finding 1442).
  const recheck = held && initialEntry !== null && reuseView && !changingAgentScope;
  const loadingDelay = startup ? startupStatusDelayMs : loadingDelayMs;
  const showReading = (view: HTMLElement, feature: Page) =>
    loadingPanel(
      view,
      current.agentId ? "Reading this Agent." : `Reading ${pages[feature].toLowerCase()}.`,
    );
  let loadingTimer =
    !held && !startup
      ? null
      : recheck
        ? setTimeout(() => {
            loadingTimer = null;
            if (lifetime.isCurrent(active) && held) {
              showStillChecking(heldAgentShell);
            }
          }, stillCheckingDelayMs)
        : setTimeout(() => {
            loadingTimer = null;
            if (!lifetime.isCurrent(active)) {
              return;
            }
            if (privatePage === null || (startup && !sessionResolved)) {
              // Public login stays outside the shell; startup announces the session check.
              return;
            }
            held = false;
            loadingShownAt = performance.now();
            // The destination header is already in place. Leave its controls and focus alone.
            if (changingAgentScope && shell) {
              if (accessResolved) {
                // The detail may already be rendering in a hidden view behind this header.
                showReading((shownStandIn ?? shell).view, privatePage);
              } else {
                pendingNamespaceShell = shell;
                loadingPanel(shell.view, "Checking Namespace access.");
              }
              return;
            }
            // Replacing the shell can blur the old heading before we focus its replacement.
            const headingFocused = heldHeadingHasFocus();
            expectedHeading = headingFocused ? heldHeading : null;
            const keepHeadingFocus = () => {
              heldHeading = headingFocused
                ? app.querySelector<HTMLHeadingElement>(".content h1")
                : null;
              expectedHeading = heldHeading;
              heldHeading?.focus({ preventScroll: true });
              expectedHeading = null;
            };
            if (!accessResolved) {
              shell = pendingNamespaceShell = renderPendingNamespaceShell(privatePage);
              keepHeadingFocus();
              return;
            }
            // An Agent page rendering hidden behind the startup status keeps rendering behind
            // the loading page that now stands in for it (finding 1537).
            const behind = shownStandIn ? shell!.view : null;
            shell = renderShell(privatePage, false);
            showReading(shell.view, privatePage);
            if (behind) {
              shownStandIn = shell;
              shell.view.after(behind);
              shell = { ...shell, view: behind, diagnostics: null };
            }
            keepHeadingFocus();
          }, loadingDelay);
  const stopLoadingTimer = () => {
    clearTimeout(loadingTimer ?? undefined);
    loadingTimer = null;
  };
  // Retry in this document keeps the original expectation and never repeats the exchange.
  const returning =
    session === null && confirming === null
      ? takeSignInReturn(current, pendingIntent?.kind === "native" ? pendingIntent : null)
      : null;
  if (returning !== null) {
    if ("message" in returning) {
      stopLoadingTimer();
      showLogin(returning.message, returning.destination, true);
      return;
    }
    const externalAttempt = returning.attempt;
    // Adopt only the session this tab's own provider attempt created.
    try {
      const confirmed = responseFields(
        await request(`/api/auth/providers/${externalAttempt.route}/result`, {
          method: "POST",
          body: { attemptId: externalAttempt.attemptId },
        }),
      );
      if (!lifetime.isCurrent(active)) {
        return;
      }
      if (typeof confirmed.sessionKey !== "string" || !bindingValue.test(confirmed.sessionKey)) {
        throw new Error("Missing session binding");
      }
      pinnedSessionKey = confirmed.sessionKey;
      confirming = "key";
      pendingIntent = returning.destination;
    } catch (error) {
      if (lifetime.isCurrent(active)) {
        stopLoadingTimer();
        showLogin(providerExchangeFailure(error, externalAttempt.label), null, true);
      }
      return;
    }
  }
  try {
    const hadSession = session !== null || pinnedSessionKey !== null || recalledSignedIn();
    const previousOwner = sessionOwnerKey(session);
    const resolvedSession = await readSession();
    if (!lifetime.isCurrent(active)) {
      return;
    }
    if (confirming !== null) {
      const matches =
        resolvedSession !== null &&
        (confirming === "key"
          ? resolvedSession.sessionKey === pinnedSessionKey
          : resolvedSession.user.email.trim().toLowerCase() === confirming.email);
      if (!matches) {
        showLogin(restartSignIn, null, true);
        return;
      }
      confirming = null;
      discardAttempt();
    } else if (
      resolvedSession !== null &&
      pinnedSessionKey !== null &&
      resolvedSession.sessionKey !== pinnedSessionKey
    ) {
      // The controller rejects a mismatched key. Never act on another session.
      showExpiredLogin();
      return;
    }
    session = resolvedSession;
    if (session === null) {
      const expired =
        hadSession &&
        current.feature !== "login" &&
        current.url.pathname !== "/console/" &&
        current.url.pathname !== "/console";
      showLogin(
        expired ? "Your session has expired." : "",
        current.feature === "login" ? null : (pendingIntent ?? loginDestination(current)),
      );
      return;
    }
    pinnedSessionKey = session.sessionKey;
    sessionResolved = true;
    rememberSignedIn(true);
    const owner = sessionOwnerKey(session);
    // Drafts belong to the session that wrote them: a read retried after an unavailable check
    // keeps them (finding 1935); any other session clears them.
    if (!owner || draftUserId !== owner) {
      clearDrafts();
    }
    if (!owner || previousOwner !== owner || draftUserId !== owner) {
      // A temporary public panel cleared the session and every preview. Its
      // list positions still belong to the same draft owner after readmission.
      if (previousOwner !== null || !owner || draftUserId !== owner) {
        clearRetainedViews();
      }
      observabilityUrl = null;
      observabilityOwner = null;
      installationAdmin = null;
      draftUserId = owner;
      retained = null;
      if (shell && (!owner || (previousOwner !== null && previousOwner !== owner))) {
        // Another account's page, or a shell naming it, must not stay on screen.
        stopLoadingTimer();
        held = false;
        shell = null;
        showCheckingSession();
      }
    }
    if (retryVisit) {
      // A public Retry has no previous session. Keep only a same-owner place
      // through another failed Namespace check, never the old rows.
      retained = owner === retryVisit.owner ? retryVisit : null;
    }
    const destination = pendingIntent;
    if (destination?.kind === "native" && validIntent(destination)) {
      let failure: keyof typeof chatLinkFailures | null = null;
      try {
        const resolved = responseFields(await request(`/native-admin/return/${destination.key}`));
        if (!lifetime.isCurrent(active)) {
          return;
        }
        const target = {
          kind: "console",
          feature: `agents/${resolved?.agentId}`,
          namespaceId: resolved?.namespaceId,
          revision: null,
          tab: null,
        };
        pendingIntent = null;
        replaceUrl(intentUrl(target) ?? "/console/agents");
      } catch (error) {
        if (!lifetime.isCurrent(active)) {
          return;
        }
        pendingIntent = null;
        failure = isAccessRefusal(requestFailure(error).status) ? "unavailable" : "interrupted";
        replaceUrl("/console/agents");
      }
      void loadPage({ chatLinkFailure: failure });
      return;
    }
    if (destination || privatePage === null) {
      pendingIntent = null;
      replaceUrl(intentUrl(destination) ?? "/console/agents");
      void loadPage();
      return;
    }
    if (loadingTimer === null) {
      // The loading delay passed while the session was checked (or there was none): show
      // the pending shell now, or an opening Agent's panel. Otherwise the startup status stays
      // until the delay passes or the first reads settle.
      if (!shell && openingAgent && !startup) {
        showOpeningPanel();
      } else if (!shell) {
        shell = pendingNamespaceShell = renderPendingNamespaceShell(privatePage);
        loadingShownAt = performance.now();
      }
    }
    // A settled Installation-access answer is kept once per session owner (see
    // installationAccess below for how it is asked).
    const recalled =
      owner && observabilityOwner !== owner ? recalledInstallationAccess(owner) : null;
    const readable = await request("/namespaces");
    if (!lifetime.isCurrent(active)) {
      return;
    }
    if (!Array.isArray(readable)) {
      throw new Error("Invalid collection response");
    }
    clearRetainedViewsOutsideNamespaces(readable);
    setNamespaces(readable);
    accessResolved = true;
    if (recalled) {
      observabilityUrl = recalled.url;
      installationAdmin = recalled.admin;
      observabilityOwner = owner;
    }
    // The default pick prefers a ready Namespace and never a deleting one while another remains
    // (finding 1895); with only deleting Namespaces it shows the first, whose status the Agents
    // page then names.
    namespaceId =
      current.namespace ??
      (
        namespaces.find((item) => item.status === "ready") ??
        namespaces.find((item) => item.status !== "deleting") ??
        namespaces[0]
      )?.id ??
      null;
    const selectedNamespace = namespaceId;
    showDeletionStatusNotice =
      trackDeletionLanding &&
      selectedNamespace === current.namespace &&
      previousOwner !== null &&
      owner === previousOwner;
    const unscopedAgentId = current.namespace === null ? current.agentId : null;
    // Record the history position while keeping the Agent's Namespace provisional.
    replaceUrl(pageUrl(current.target, unscopedAgentId ? null : selectedNamespace));
    const namespacePath =
      selectedNamespace === null ? null : `/namespaces/${encodeURIComponent(selectedNamespace)}`;
    const namespaceScoped = namespacePage(current.feature, installationAdmin) !== null;
    const scopedNamespaceUnavailable =
      namespaceScoped &&
      (namespacePath === null || !namespaces.some((item) => item.id === selectedNamespace));
    if (scopedNamespaceUnavailable) {
      retained = null;
    } else if (
      agentList &&
      selectedNamespace &&
      (!listRoute || (!knownPrivateState && !retained))
    ) {
      // The offline sidebar has no Namespace. A public error panel has no
      // account. Resolve either visit only after both checks succeed.
      listRoute = routeKey(current, selectedNamespace);
      if (pendingPlaces && listRoute) {
        const place = pendingPlaces.get(selectedNamespace);
        retained =
          place && owner && owner === pendingOwner
            ? { ...place, owner, route: listRoute, view: null }
            : null;
        taken = null;
        retainListDestination({ position: listPosition, visit: listPlace(retained) });
      } else {
        taken = peekRetainedView(listRoute, listVisit);
        retained = taken?.retained ?? null;
      }
    }
    if (current.namespace !== null && (!held || shownFeature === current.feature)) {
      // Namespace admission is done, so the header selector, when the shown page has one, is
      // usable while the destination's first read runs. A switch resets the lifetime, discarding
      // these reads. Without a URL selection the full render below picks the default. A held page
      // keeps the scope beside its rows until the destination replaces them. A page held for
      // another page (Agents on the way to Backends, say) keeps its selector disabled: a pick
      // there would open the destination, not the page it heads (finding 1527).
      shellUI.updateNamespaces(namespaces, { preservePageScope: held && !changingAgentScope });
      if (changingAgentScope && pendingNamespaceShell && !scopedNamespaceUnavailable) {
        showReading(pendingNamespaceShell.view, privatePage);
        pendingNamespaceShell = null;
      }
    }
    // The destination's first read runs before its shell renders, so the held page (or
    // loading) is replaced once, by the page itself (finding 1407).
    let firstItems: unknown = null;
    let firstAgent: AgentRead | null = null;
    // Namespace lists and Create Agent use the caller's permission answer before enabling
    // controls or requesting the catalog. The API authorizes the operation if this read fails.
    const permissionsPath = namespacePath === null ? null : `${namespacePath}/permissions`;
    const agentPath =
      namespacePath !== null && current.agentId
        ? `${namespacePath}/agents/${encodeURIComponent(current.agentId)}`
        : null;
    const agentPermissionsPath = agentPath === null ? null : `${agentPath}/permissions`;
    const itemsPath = collectionPath(current.feature, namespacePath);
    const permissionsRead =
      !scopedNamespaceUnavailable && permissionsPath !== null && namespaceScoped && !current.agentId
        ? readNamespacePermissions(permissionsPath).catch(() => null)
        : null;
    const accessRead =
      owner && observabilityOwner === owner ? null : installationAccess(owner, permissionsRead);
    // Awaited after the first reads; a first read that fails first leaves it unawaited.
    accessRead?.catch(() => {});
    let firstPermissions: NamespacePermissions | null = null;
    if (!scopedNamespaceUnavailable && current.feature !== "settings" && !current.creating) {
      if (agentPath !== null) {
        firstAgent = (await request(agentPath)) as AgentRead;
        confirmAgentPermissions = confirmForAgent(firstAgent);
      } else if (itemsPath !== null) {
        if (current.feature === "backends") {
          // Backends need Installation administration, like the probe. A caller this load knows
          // is no administrator gets the refusal without the read, which the API would audit as
          // a denial nobody attempted (finding 2619). Gating only: an unknown answer reads.
          if (accessRead) {
            const access = await accessRead;
            if (!lifetime.isCurrent(active)) {
              return;
            }
            observabilityUrl = access.url;
            installationAdmin = access.admin;
            observabilityOwner = access.settled ? owner : null;
            administrationConfirmed = access.admin === true;
          }
          if (installationAdmin === false) {
            throw Object.assign(new Error("Access denied."), { status: 403, code: "FORBIDDEN" });
          }
        }
        try {
          firstItems = current.feature === "namespaces" ? namespaces : await request(itemsPath);
        } catch (error) {
          if (search && document.hasFocus() && retryableAgentRecheck(error)) {
            searchForRetry = pendingSearch();
          }
          throw error;
        }
      }
      if (!lifetime.isCurrent(active)) {
        return;
      }
      if (unscopedAgentId && matchesAgentIdentity(firstAgent, unscopedAgentId, selectedNamespace)) {
        replaceUrl(pageUrl(current.target, selectedNamespace));
      }
    }
    const confirmDetailPermissions = agentPermissionsPath !== null && confirmAgentPermissions;
    if (permissionsRead) {
      firstPermissions = await permissionsRead;
      if (!lifetime.isCurrent(active)) {
        return;
      }
    }
    if (accessRead) {
      const access = await accessRead;
      if (!lifetime.isCurrent(active)) {
        return;
      }
      observabilityUrl = access.url;
      installationAdmin = access.admin;
      observabilityOwner = access.settled ? owner : null;
      administrationConfirmed = access.admin === true;
    }
    // Keep the old state local to validation and reuse. Otherwise callbacks
    // on a rebuilt list can keep a chain of replaced tables alive.
    let unchanged = false;
    if (retained && reuseView && retainedView?.state && !scopedNamespaceUnavailable) {
      const retainedState = retainedView.state;
      const fresh = new Map<string, unknown>([["/namespaces", namespaces]]);
      if (firstAgent && agentPath !== null) {
        fresh.set(agentPath, firstAgent);
      } else if (firstItems && itemsPath !== null && current.feature !== "namespaces") {
        fresh.set(itemsPath, firstItems);
      }
      if (firstPermissions !== null && permissionsPath !== null) {
        fresh.set(permissionsPath, firstPermissions);
      }
      const refused = new Map<string, number>();
      const deniedReads = deniedReadsFor(owner);
      const validations = await Promise.allSettled([
        ...[...retainedState.reads].map(async ([path, answer]) => {
          if (fresh.has(path)) {
            return;
          }
          // A denial this tab remembers is audited, so it is not asked again; a rebuild would
          // show the same refusal without asking.
          // The native card can discard a success after a newer permission check. Its
          // remembered denial still applies even though the view recorded the successful read.
          const nativeStatus = agentPath !== null && path === `${agentPath}/native-admin`;
          if ((answer === refusedRead(403) || nativeStatus) && deniedReads.has(path)) {
            refused.set(path, 403);
            return;
          }
          // An administration read keeps its gate: once this tab knows the caller does not
          // administer the Installation, it is refused here, unsent (finding 2636).
          try {
            const mode = retainedState.administrationReads.get(path);
            fresh.set(
              path,
              await request(path, {
                ...(confirmDetailPermissions && path === agentPermissionsPath
                  ? { expectedStatus: 200 }
                  : {}),
                includeMeta: retainedState.metaReads.has(path),
                ...(mode === undefined ? {} : { installationAdministration: mode }),
              }),
            );
          } catch (error) {
            if (!settledRefusal(error)) {
              throw error;
            }
            refused.set(path, error.status);
          }
        }),
        // Live sections check that what they show is still readable (finding 1553).
        ...[...retainedState.revalidators].map((check) => check()),
      ]);
      if (!lifetime.isCurrent(active)) {
        return;
      }
      // A shell restored without a URL selection has none; once a Namespace is readable,
      // the full render below picks the default instead.
      unchanged =
        namespaceId === current.namespace &&
        validations.every((result) => result.status === "fulfilled") &&
        (!current.agentId ||
          matchesAgentIdentity(firstAgent, current.agentId, selectedNamespace)) &&
        // A matching refusal or malformed summary cannot readmit a foreground Agent view.
        (!confirmDetailPermissions || isAgentPermissionSummary(fresh.get(agentPermissionsPath))) &&
        JSON.stringify(retainedState.user) === JSON.stringify(session.user) &&
        [...retainedState.reads].every(([path, value]) => {
          const refusal = refused.get(path);
          return (
            (refusal === undefined
              ? readSignature(fresh.get(path), retainedState.metaReads.has(path))
              : refusedRead(refusal)) === value
          );
        });
    }
    // Resolve the old control in the admitted view, even if its reads were unfinished and we
    // must rebuild it. Capture focus before replacing the shell, not after it falls back to body
    // (or leaves the held heading).
    const retainedFocus = retained?.returnFocus;
    if (
      retainedFocus &&
      restoreEntry &&
      !scopedNamespaceUnavailable &&
      "href" in retainedFocus &&
      (document.activeElement === document.body ||
        (heldHeading !== null && document.activeElement === heldHeading))
    ) {
      returnFocus = retainedFocus;
    }
    const returningRevision =
      (fromNavigation || returningToList) && listRoute && returnFocus && "href" in returnFocus
        ? returnFocus.pendingLink
        : null;
    // Move focus to the Agent's heading only if the opening heading still owns it.
    focusAgentResult = document.activeElement === pendingAgentHeading;
    // Holding the page made it inert. If the reader moved on, don't reclaim focus even if
    // replacing the shell briefly leaves it on the body again.
    const restoreFocus = document.activeElement === document.body ? refocused : null;
    admittedSearch = pendingSearch();
    // The Namespaces view is inert during the recheck. If Tab reached a shell control,
    // match that control when the shell is replaced, including the phone navigation toggle.
    const namespaceShellFocus =
      retained && resumingView && current.feature === "namespaces" && !restoreFocus
        ? focusInShownView()
        : null;
    // The reader can leave the held heading while the snapshot loads. Capture that choice
    // immediately before either shell replacement, only for the same admitted Agent.
    const versionHeaderFocus = () =>
      switchingVersion &&
      document.hasFocus() &&
      previousOwner !== null &&
      owner === previousOwner &&
      selectedNamespace === current.namespace &&
      matchesAgentIdentity(firstAgent, agentId, selectedNamespace) &&
      document.activeElement?.matches(".page-header--agent :is(a.page-back, button.page-meta-copy)")
        ? focusInShownView()
        : null;
    // Check before swapping shells: a reader who moved on must not be scrolled
    // back or focused on a row below the viewport, even when that row still exists.
    if (listScroll) {
      restoreListScroll =
        !listScroll.signal.aborted &&
        (listScroll.y === null ||
          window.scrollY === listScroll.y ||
          (retained !== null && atListScroll(retained.scrollY)));
    }
    if (unchanged && retained && retainedView?.state) {
      const retainedState = retainedView.state;
      stopLoadingTimer();
      forgetRetainedView(taken);
      if (firstAgent) {
        retainedView.title = firstAgent.name;
      }
      // Blurring the stand-in directly produces no focusin. Check before replacing it ourselves.
      if (returningToDraft && heldHeading?.isConnected && document.activeElement !== heldHeading) {
        returnFocusMoved = true;
      }
      const headerFocus = versionHeaderFocus();
      if (resumingAgentHeading && heldHeadingHasFocus()) {
        focusAgentResult = true;
      }
      const restoredShell = mountRetainedView(current, retainedView, privatePage);
      // Keep the focused shell control in view when remounting the retained page.
      const keptNamespaceFocus =
        (switchingVersion || (fromNavigation && listRoute !== null)) &&
        restoredShell.scopeSelector?.contains(document.activeElement);
      // The shell may already have kept the control, or the refocus check will restore it below.
      const topbarControl = restoreFocus ? focused : document.activeElement;
      const keptTopbarFocus = topbarControl?.matches(".mobile-toggle, .topbar-avatar");
      if (!listScroll && !headerFocus && !keptNamespaceFocus && !keptTopbarFocus) {
        window.scrollTo({ top: retained.scrollY, left: 0 });
      }
      shell = restoredShell;
      // Landing notices stay on a refocus of the same view and clear on a new navigation.
      if (!resumingView) {
        shell.view.querySelector(":scope > .unopened-chat-link")?.remove();
        updateDeletionStatusNotice(shell.view, showDeletionStatusNotice);
      }
      mountedViewState = retainedState;
      retainedState.active = active;
      retainedState.resumeDrafts?.();
      // Timers that fired while the view was detached stopped; let them re-arm.
      for (const resume of retainedState.resumeHandlers) {
        resume(returningRevision ?? undefined);
      }
      navigateAgentTab = retainedState.tabNavigation;
      leaveGuard = retainedState.leaveGuard ?? null;
      writeInFlight = retainedState.writeInFlight ?? null;
      mountedAgent = retainedState.agent;
      markMountedRoute(current);
      const control = retainedView.agentReturnControl;
      restoreRefocus = () => {
        (restoreFocus ?? namespaceShellFocus ?? headerFocus)?.restore(restoredShell.view);
        if (returningToDraft && !returnFocusMoved && document.activeElement === document.body) {
          if (mayReturnFocus()) {
            control?.restore();
            return;
          }
          if (control?.element instanceof HTMLTextAreaElement) {
            // A draft admitted while hidden must pass the foreground recheck before taking focus.
            retainedState.deferredConfigurationFocus = {
              editor: control.element,
              cancel: cancelOnFocusMove(control.element),
              restore: control.restore,
            };
          }
        }
        // Keep the editor's reading position even if the reader chose another control.
        control?.restoreEditorScroll();
      };
      return;
    }
    // The destination rebuilds: a retained view that did not match is stale from here on.
    forgetRetainedView(taken);
    // Check before replacing the list. A shorter list can clamp the scroll position.
    const revealRefocusTarget =
      rowScroll !== null &&
      restoreFocus !== null &&
      rowScroll.x === window.scrollX &&
      rowScroll.y === window.scrollY;
    // An Agent page renders hidden behind what is on screen (the opening panel, a held page or
    // a loading status), whose shell stays until the overview reveals. The Agent's shell,
    // heading, toolbar and overview then replace it in one frame, however the Agent was
    // entered (findings 1516, 1526). The stand-in's heading and controls keep focus meanwhile,
    // so nothing is focused twice (finding 1528). A fresh load whose reads beat the loading
    // delay has no shell yet: its startup status stands in, until the overview reveals or the
    // delay passes and the loading page takes its place (finding 1537).
    const agentEntry = current.agentId && !current.creating && !scopedNamespaceUnavailable;
    const startupStandIn =
      agentEntry && !shell && loadingTimer !== null
        ? app.querySelector<HTMLParagraphElement>(":scope > .startup")
        : null;
    const standIn =
      agentEntry && shell?.view.isConnected
        ? shell
        : startupStandIn
          ? { view: startupStandIn, diagnostics: null }
          : null;
    // Keep the wait cue alive while the Agent renders behind a retained view (finding 1442),
    // startup status or a new Namespace header. Other timers would replace the stand-in's shell.
    if (!standIn || !(recheck || startupStandIn || changingAgentScope)) {
      stopLoadingTimer();
    }
    if (standIn && standIn === pendingNamespaceShell) {
      // Admission is done; the stand-in names the read that remains.
      showReading(standIn.view, privatePage);
    }
    if (standIn) {
      const detailView = element("div", { "aria-live": "polite", "aria-busy": "true", hidden: "" });
      standIn.view.after(detailView);
      // Diagnostics attach to the Agent's own shell when it reveals.
      shell = { ...standIn, view: detailView, diagnostics: null };
    } else {
      // A Namespace the reader cannot read hides its Agent too: the panel takes the Agents list's
      // header, not the Agent page's ID, copy button and ← Agents link (finding 2400).
      shell = renderShell(
        privatePage,
        false,
        scopedNamespaceUnavailable ? { page: null } : undefined,
      );
    }
    const viewState: MountedView = {
      active,
      pending: 0,
      reusable: true,
      mutations: 0,
      reads: new Map(),
      readablePaths: new Set(),
      metaReads: new Set(),
      // Each read's Installation-administration option, so a return replays it gated (finding
      // 2636).
      administrationReads: new Map(),
      resumeHandlers: new Set(),
      revalidators: new Set(),
      // Called once Installation administration settles as ended while the view is mounted.
      administrationEnded: new Set(),
      // Called after a refocus recheck of a mounted Agent page found it still readable.
      rechecked: new Set(),
      user: session.user,
      // The view this load renders, retained by its own node (finding 1542).
      view: shell.view,
    };
    mountedViewState = viewState;
    const viewIsCurrent = () => viewState.active !== null && lifetime.isCurrent(viewState.active);
    let newestAgentPermissionRead = 0;
    // A read the view redoes when it resumes (rereadOnResume, the Agents list's row
    // deployments) neither keeps the view from being reused while it runs nor, if it fails,
    // afterwards (finding 1663). Leaving aborts it, and its section rereads it on resume.
    const viewRequest: ConsolePageContext["request"] = async (path, options = {}) => {
      const read = (options.method ?? "GET") === "GET";
      const permissionRead =
        read && path === agentPermissionsPath ? ++newestAgentPermissionRead : null;
      const requestLifetime = lifetime.capture();
      // A stale summary must not become the signature Back uses to readmit retained controls.
      const canRecord = () =>
        permissionRead === null ||
        (permissionRead === newestAgentPermissionRead && lifetime.isCurrent(requestLifetime));
      const counted = !options.rereadOnResume;
      if (counted) {
        viewState.pending += 1;
      }
      if (!read && !options.readOnly) {
        viewState.reusable = false;
        viewState.mutations += 1;
        invalidatePreviews();
      }
      // Records a read's answer, and its administration option, for a return to replay.
      const recordRead = (signature: string) => {
        viewState.reads.set(path, signature);
        if (options.installationAdministration) {
          viewState.administrationReads.set(path, options.installationAdministration);
        }
      };
      try {
        const result = await request(path, options);
        // Live reads (runtime status, log pages) differ on every call; replaying them to
        // revalidate a cached view would only spend the reader's rate limit.
        if (read && options.revalidate !== false && canRecord()) {
          viewState.readablePaths.add(path);
          recordRead(readSignature(result, options.includeMeta));
          if (options.includeMeta) {
            viewState.metaReads.add(path);
          }
        }
        return result;
      } catch (error) {
        // A refused or missing read the view shows as its answer keeps the view reusable; live
        // reads leave theirs to their section's own return check (finding 1553).
        if (read && settledRefusal(error)) {
          if (!canRecord()) {
            throw error;
          }
          // Content a later poll was refused may still be on screen: a return rebuilds it.
          const prior = viewState.reads.get(path);
          if (prior !== undefined && prior !== refusedRead(error.status)) {
            viewState.reusable = false;
          }
          if (options.revalidate !== false) {
            recordRead(refusedRead(error.status));
          }
        } else if (counted) {
          // A reread on resume replaces what an unfinished or failed one showed, including a
          // read the next view's reset aborts.
          viewState.reusable = false;
        }
        throw error;
      } finally {
        if (counted) {
          viewState.pending -= 1;
        }
      }
    };
    const attachDiagnostics = (diagnostics: NonNullable<Shell["diagnostics"]>) => {
      viewState.diagnostics = diagnostics;
      void renderRuntimeImages(diagnostics, {
        request: viewRequest,
        namespaceId,
        isCurrent: viewIsCurrent,
      });
    };
    if (shell.diagnostics) {
      attachDiagnostics(shell.diagnostics);
    }
    if (current.feature === modelProvidersPage && installationAdmin) {
      viewState.reusable = false;
      const { view } = shell;
      viewState.administrationEnded.add(() =>
        panel(
          view,
          "Administrator access changed",
          "Refresh to see the providers available in your Namespace.",
        ),
      );
      view.append(renderModelProviders({ request: viewRequest, isCurrent: viewIsCurrent }));
      markMountedRoute(current);
      return;
    }
    if (current.feature === connectionTemplatesPage || current.feature === credentialClientsPage) {
      // Re-enter with current administrator access and a fresh editor on history navigation.
      viewState.reusable = false;
      const view = shell.view;
      const { resource, render } = {
        [credentialClientsPage]: {
          resource: "credential clients",
          render: renderCredentialClients,
        },
        [connectionTemplatesPage]: {
          resource: "connection templates",
          render: renderConnectionTemplates,
        },
      }[current.feature];
      const showRequiredAccess = () =>
        panel(
          view,
          "Installation administrator access required",
          "Installation administrators manage " + resource + ".",
        );
      if (installationAdmin) {
        viewState.administrationEnded.add(showRequiredAccess);
        view.append(
          render(
            { request: viewRequest, isCurrent: viewIsCurrent },
            namespaces,
            namespaces.find((item) => item.id === selectedNamespace)?.id ?? null,
          ),
        );
      } else if (installationAdmin === false) {
        showRequiredAccess();
      } else {
        panel(
          view,
          "Could not confirm administrator access",
          "Refresh to check your Installation permissions.",
        );
      }
      markMountedRoute(current);
      return;
    }
    if (current.feature === "settings") {
      viewState.reusable = false;
      shell.view.append(settingsView(session.user));
      if (installationAdmin) {
        const ceiling = renderNetworkPolicyCeiling({
          request: viewRequest,
          isCurrent: viewIsCurrent,
          onAdministrationEnded: (handler) => viewState.administrationEnded.add(handler),
        });
        const serviceKeys = renderServiceKeySettings(
          {
            request: viewRequest,
            isCurrent: viewIsCurrent,
            onAdministrationEnded: (handler) => viewState.administrationEnded.add(handler),
          },
          namespaces,
        );
        shell.view.querySelector(".settings-page")!.append(serviceKeys.section, ceiling.section);
        const guard: LeaveGuard = (options) => {
          if (ceiling.writing() || serviceKeys.writing()) {
            return true;
          }
          if (options && ("pendingOnly" in options || "refresh" in options)) {
            return false;
          }
          return (
            ceiling.dirty() && !window.confirm("Discard the unsaved network policy ceiling draft?")
          );
        };
        viewState.leaveGuard = guard;
        leaveGuard = guard;
        const pendingSettings = () => ceiling.writing() || ceiling.dirty() || serviceKeys.writing();
        viewState.writeInFlight = pendingSettings;
        writeInFlight = pendingSettings;
        shell.view.append(
          renderScimSettings({
            request: viewRequest,
            isCurrent: viewIsCurrent,
          }),
          renderInstallationConfigurations({
            request: viewRequest,
            isCurrent: viewIsCurrent,
          }),
        );
      }

      markMountedRoute(current);
      return;
    }
    if (scopedNamespaceUnavailable) {
      clearRetainedViewsForNamespace(namespaceId);
      if (namespaceId === null) {
        // With nothing to switch to, the header's Refresh is the one way to look again, so the
        // panel adds no second Refresh (finding 2371).
        namespaceAccessPanel(
          shell.view,
          NO_READABLE_NAMESPACES,
          "Ask an Installation administrator to create a Namespace or to give you access to one, then Refresh.",
        );
      } else {
        namespaceUnavailablePanel(shell.view);
      }
      return;
    }
    // The Agent draft's Compute preflight follows the Namespace's agents.create answer. Reuse an
    // answer already loaded by the page, or read it once for a readable Namespace.
    let namespacePermissionsRead: Promise<NamespacePermissions | null> | null = null;
    const namespacePermissions = () =>
      (namespacePermissionsRead ??=
        firstPermissions !== null
          ? Promise.resolve(firstPermissions)
          : permissionsPath !== null && namespaces.some((item) => item.id === selectedNamespace)
            ? readNamespacePermissions(permissionsPath).catch(() => null)
            : Promise.resolve(null));
    const agentsCreateAllowed = () =>
      namespacePermissions().then((permissions) => permissions?.agents?.create);
    const agentContext: ConsolePageContext & Pick<NamespacePageContext, "holdWhileWriting"> = {
      operatorId: session.user.id,
      installationAdmin,
      deniedReads: deniedReadsFor(owner),
      drafts: drafts.scope(namespaceId, current.agentId ?? "create"),
      suspendDrafts: () => drafts.suspend(),
      view: shell.view,
      namespaceId,
      // The selected Namespace: the Agents list and Create Agent name its status when it is not
      // ready (finding 1895).
      namespace: namespaces.find((item) => item.id === namespaceId),
      agentsCreateAllowed,
      publishPluginsAllowed: () =>
        namespacePermissions().then((permissions) => permissions?.publishPlugins),
      request: viewRequest,
      mutationVersion: () => viewState.mutations,
      navigate,
      pageUrl,
      isCurrent: viewIsCurrent,
      onResume: (handler) => viewState.resumeHandlers.add(handler),
      onRevalidate: (check) => {
        viewState.revalidators.add(check);
        return () => viewState.revalidators.delete(check);
      },
      onAdministrationEnded: (handler) => viewState.administrationEnded.add(handler),
      recheckAdministration,
      onExpired: () => {
        if (viewIsCurrent()) {
          showExpiredLogin();
        }
      },
      setTitle: (title) => {
        if (shownStandIn) {
          standInTitle = title;
          return;
        }
        const heading = app.querySelector<HTMLHeadingElement>("h1")!;
        heading.textContent = title;
        // The opening panel's heading had focus and the shell replaced it. Focus the Agent's
        // heading as it appears, not once its tab's reads settle: on a slow link that left
        // focus on body for 0.5-0.9 s (finding 1483).
        if (
          focusAgentResult &&
          document.activeElement === document.body &&
          lifetime.isCurrent(active)
        ) {
          heading.tabIndex = -1;
          heading.focus({ preventScroll: true });
        }
      },
      url: current.url,
      setTabNavigation(handler) {
        if (viewIsCurrent()) {
          // An Agent page still hidden behind a stand-in leaves tab navigation to a full load: it
          // must not switch tabs, or mark its route mounted, while another page is on screen
          // (finding 1542).
          const navigateTab: TabNavigation = (...args) => shownStandIn === null && handler(...args);
          viewState.tabNavigation = navigateTab;
          navigateAgentTab = navigateTab;
        }
      },
      // The page's own header actions (an Agent's Create new version) sit beside Refresh. A
      // page rendering behind a stand-in gets them when its shell reveals.
      setPageActions(node) {
        node.classList.add("page-view-actions");
        viewState.pageActions = node;
        if (!shownStandIn && shell?.actions?.isConnected) {
          shell.actions.querySelector(":scope > .page-view-actions")?.remove();
          shell.actions.append(node);
        }
      },
      setLeaveGuard(guard) {
        if (viewIsCurrent()) {
          const refuse: LeaveGuard = (options) => shownStandIn === null && guard(options);
          viewState.leaveGuard = refuse;
          leaveGuard = refuse;
        }
      },
      // A page whose writes hold it open (an Agent's share, a draft's save) says when one is in
      // flight, so a reload or tab close asks first too (finding 2125).
      setWriteInFlight(check) {
        if (viewIsCurrent()) {
          viewState.writeInFlight = check;
          writeInFlight = check;
        }
      },
      // A page that holds only for its own write sets both guards here, so it cannot hold in-app
      // navigation and still let a reload or tab close cut the write short (finding 2181).
      holdWhileWriting({ writing, held, released }) {
        agentContext.setLeaveGuard(() => {
          if (!writing()) {
            released?.();
            return false;
          }
          held();
          return true;
        });
        agentContext.setWriteInFlight(writing);
      },
    };
    if (firstPermissions !== null && permissionsPath !== null) {
      viewState.reads.set(permissionsPath, readSignature(firstPermissions));
    } else if (permissionsRead) {
      // Painted without the permissions answer: a return reads it again instead of reusing this.
      viewState.reusable = false;
    }
    if (
      current.creating ||
      (["agents", "credentials"].includes(current.feature) && !current.agentId)
    ) {
      // The Agent and Credentials pages show the selected Namespace's status (finding 1895), so a
      // return rebuilds them when it changed. Other Namespaces' changes keep the view.
      const shownNamespace = namespaceId;
      const shownStatus = agentContext.namespace?.status;
      viewState.revalidators.add(async () => {
        if (namespaces.find((item) => item.id === shownNamespace)?.status !== shownStatus) {
          throw new Error("Namespace status changed");
        }
      });
    }
    if (current.feature === modelProvidersPage && selectedNamespace !== null) {
      shell.view.append(
        renderAvailableProviders(
          { ...agentContext, namespaceId: selectedNamespace },
          firstPermissions?.agents?.create,
        ),
      );
      markMountedRoute(current);
      return;
    }
    if (current.feature === "plugins") {
      viewState.reusable = false;
      renderPluginDirectory(agentContext);
      markMountedRoute(current);
      return;
    }
    if (current.creating && selectedNamespace !== null) {
      const createContext: Parameters<typeof renderCreateAgent>[0] = {
        ...agentContext,
        namespaceId: selectedNamespace,
        permissions: firstPermissions,
        setDiscardOnExit(discard) {
          discardCreationOnExit = discard ? { namespaceId } : null;
        },
        setDraftCapture(capture, unsaved) {
          agentContext.drafts.forget("create");
          if (capture) {
            agentContext.drafts.track("create", capture);
            if (unsaved) {
              // This entry is read only from the creation capture registered above.
              agentContext.drafts.unsavedWhen("create", (value) =>
                unsaved(value as ReturnType<typeof capture>),
              );
            }
          }
        },
      };
      renderCreateAgent(createContext, agentContext.drafts.get("create"));
      markMountedRoute(current);
      return;
    }
    if (current.agentId && selectedNamespace !== null && agentPath !== null) {
      let markRevealed = () => {};
      const revealed = new Promise<void>((resolve) => {
        markRevealed = resolve;
      });
      if (standIn) {
        const detailView = shell.view;
        shownStandIn = standIn;
        let revealWait: number | null = null;
        lifetime.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(revealWait ?? undefined);
            markRevealed();
          },
          { once: true },
        );
        // Runs once the Agent's page is on screen: the page's own reveal steps (scroll, focus).
        const afterReveal: (() => void)[] = [];
        const runAfterReveal = () => {
          for (const then of afterReveal.splice(0)) {
            then();
          }
        };
        // The overview's first reads settled, or its bounded wait ran out: replace the stand-in
        // with the Agent's shell, heading, toolbar and overview in one frame, then run `then`.
        agentContext.revealed = (then) => {
          if (then) {
            afterReveal.push(then);
          }
          if (revealWait !== null) {
            return;
          }
          // The stand-in may have given way to the loading page since (finding 1537).
          const shownNow = shownStandIn;
          if (shownNow === null || !lifetime.isCurrent(active)) {
            runAfterReveal();
            return;
          }
          // A loading page that has just appeared stays its minimum time (finding 1587).
          const wait =
            loadingShownAt === null ? 0 : loadingShownAt + loadingMinimumMs - performance.now();
          if (wait > 0) {
            revealWait = setTimeout(() => {
              revealWait = null;
              agentContext.revealed?.();
            }, wait);
            return;
          }
          shownStandIn = null;
          stopLoadingTimer();
          if (!detailView.isConnected) {
            markRevealed();
            runAfterReveal();
            return;
          }
          // Focus in the stand-in (its heading, or the opening panel's Back to Agents) moves to
          // the Agent's heading, focused once under its name.
          const focusHeading =
            document.activeElement === pendingAgentHeading ||
            heldHeadingHasFocus() ||
            shownNow.view.contains(document.activeElement);
          const headerFocus = versionHeaderFocus();
          const detailShell = renderShell(privatePage, false);
          shell = detailShell;
          detailShell.view.replaceWith(detailView);
          detailShell.view = detailView;
          detailView.hidden = false;
          if (viewState.pageActions) {
            detailShell.actions.append(viewState.pageActions);
          }
          if (shell.diagnostics) {
            attachDiagnostics(shell.diagnostics);
          }
          window.scrollTo({ top: 0, left: 0 });
          if (standInTitle !== null) {
            agentContext.setTitle(standInTitle);
          }
          const heading = app.querySelector<HTMLHeadingElement>(".content h1")!;
          if (focusHeading && document.activeElement !== heading) {
            heading.focus({ preventScroll: true });
            // A rebuilt snapshot may reveal before its shortcuts are ready.
            heldHeading = heading;
          }
          headerFocus?.restore(detailView);
          markRevealed();
          runAfterReveal();
        };
      } else {
        markRevealed();
      }
      viewState.reads.set(agentPath, JSON.stringify(firstAgent));
      viewState.readablePaths.add(agentPath);
      const agent = await renderAgentDetail(
        {
          ...agentContext,
          namespaceId: selectedNamespace,
          agentId: current.agentId,
          onRechecked: (handler) => viewState.rechecked.add(handler),
          onProtectedReadDenied(error, receipt) {
            if (viewIsCurrent()) {
              agentContext.drafts.clear();
              showAgentReadFailure(namespaceId, error, { receipt, confirmAgentPermissions });
            }
          },
        },
        {
          agent: firstAgent,
          confirmPermissions: confirmDetailPermissions,
          retryDeniedReads: fromRefresh,
        },
      );
      // The load settles with the Agent's page shown, not its placeholder.
      await revealed;
      if (lifetime.isCurrent(active) && shell.view.isConnected) {
        mountedAgent = agent;
        viewState.agent = agent;
        viewState.reusable &&= agent?.status !== "deleting";
        // A tab switch while the detail was loading already moved the URL (and the mounted
        // route) in place; keying the view by the URL it was opened with would retain it
        // under the wrong tab.
        markMountedRoute(route());
      }
      return;
    }
    const items = firstItems;
    if (!Array.isArray(items) || itemsPath === null) {
      throw new Error("Invalid collection response");
    }
    viewState.reads.set(itemsPath, JSON.stringify(items));
    if (current.feature === "agents" && selectedNamespace !== null) {
      renderAgentList({
        ...agentContext,
        namespaceId: selectedNamespace,
        items,
        permissions: firstPermissions,
        resumed: resumingView,
        searchQuery: listQuery(retained, selectedNamespace) ?? "",
        listPosition: () => viewState.agentListPosition ?? null,
        refocusLink:
          resumingView && owner === previousOwner && previousMountedRouteKey === listRoute
            ? (restoreFocus?.pendingLink ?? null)
            : returningRevision,
      });
      showChatLinkFailure(shell.view, chatLinkFailure);
      updateDeletionStatusNotice(shell.view, showDeletionStatusNotice);
      // A refocus rebuilds the list when its recheck reads changed (a re-grant, a row another
      // person deleted) or after a row write, which makes the list one it never reuses. Focus on
      // a row's name or icon returns to the same control in the rebuilt row instead of falling
      // to the body (finding D814).
      const rebuiltView = shell.view;
      restoreRefocus = () =>
        refocused?.restore(rebuiltView, { rebuilt: true, revealRowTarget: revealRefocusTarget });
    } else if (current.feature === "namespaces") {
      renderNamespaces(
        {
          ...agentContext,
          reload: () => loadPage(),
          fromRefresh,
          // Only a successful read for the retained view's session can reuse its query.
          searchQuery:
            (retained && reuseView
              ? retainedView?.snapshot.querySelector<HTMLInputElement>("#namespace-search")?.value
              : undefined) ?? "",
          sorted,
          onRemoved(namespace) {
            clearRetainedViewsForNamespace(namespace.id);
            setNamespaces(namespaces.filter((item) => item.id !== namespace.id));
            if (namespaceId === namespace.id) {
              namespaceId =
                (
                  namespaces.find((item) => item.status === "ready") ??
                  namespaces.find((item) => item.status !== "deleting") ??
                  namespaces[0]
                )?.id ?? null;
              replaceUrl(pageUrl("namespaces"));
            }
            shellUI.updateNamespaces(namespaces);
          },
        },
        items,
      );
      const focus = restoreFocus ?? namespaceShellFocus;
      if (retained && focus) {
        const rebuiltView = shell.view;
        restoreRefocus = () => focus.restore(rebuiltView, { rebuilt: restoreFocus !== null });
      }
    } else if (current.feature === "credentials" && selectedNamespace !== null) {
      const sourceView = element("section", { "aria-label": "Credential Sources" });
      shell.view.replaceChildren(sourceView);
      renderCredentialSources({
        ...agentContext,
        view: sourceView,
        namespaceId: selectedNamespace,
        items,
        onInventoryAccessRefused(cause) {
          if (!agentContext.isCurrent()) {
            return;
          }
          clearRetainedViewsForNamespace(selectedNamespace, settledRefusal(cause));
          resetReads();
          const denied = renderShell("credentials");
          const { status, requestId } = requestFailure(cause);
          panel(
            denied.view,
            status === 403 ? "Access denied" : "Namespace unavailable",
            `Your change succeeded, but Namespace access was refused while refreshing the inventory. ${namedDenial(cause) ?? "Select Refresh to check access again."}`,
          );
          if (requestId) {
            denied.view.querySelector(".state-panel")?.append(requestIdDisclosure(requestId));
          }
          denied.refresh.disabled = false;
          denied.view.setAttribute("aria-busy", "false");
        },
      });
      if (retained && reuseView && selectedNamespace === current.namespace) {
        const rebuiltView = shell.view;
        restoreRefocus = () => restoreFocus?.restore(rebuiltView, { rebuilt: true });
      }
    } else if (current.feature === "backends") {
      if (backendsDenied) {
        backendsDenied = false;
        if (shell.scopeSelector) {
          shell.scopeSelector.hidden = false;
        }
      }
      renderRows(shell.view, current.feature, items);
    }
    markMountedRoute(current);
  } catch (error) {
    const { status, requestId } = requestFailure(error);
    const { name } = responseFields(error);
    if (!lifetime.isCurrent(active) || name === "AbortError") {
      return;
    }
    stopLoadingTimer();
    const visit = isAccessRefusal(status) ? null : listPlace(retained);
    const listRetry = returningToList || visit ? { position: listPosition, visit } : null;
    forgetRetainedView(taken, visit !== null);
    shownStandIn = null;
    if (status === 401) {
      if (confirming !== null) {
        showLogin(restartSignIn, null, true);
      } else {
        showExpiredLogin();
      }
      return;
    }
    // Back and Forward can leave the error panel without invoking Retry.
    retainListDestination(listRetry);
    if (!accessResolved || privatePage === null) {
      // Uncertain shared admission invalidates every preview, not just this route. Drafts stay:
      // a later read clears them only if it proves their Namespace or account gone (finding 1935).
      resetReads();
      shell = null;
      showAdmissionUnavailable(
        sessionResolved,
        error,
        confirmAgentPermissions && Boolean(current.agentId),
        listRetry,
      );
      return;
    }
    mountedRouteKey = null;
    if (isAccessRefusal(status)) {
      const selection = current.namespace ?? namespaceId;
      // Backends is Installation-wide. Invalidate previews in all Namespaces,
      // but its refusal says nothing about the reader's Agents lists.
      if (current.feature === "backends") {
        invalidatePreviews();
      } else if (selection === null) {
        clearRetainedViews();
      } else {
        clearRetainedViewsForNamespace(selection, !agentList && settledRefusal(error));
      }
    }
    // setTitle may already have moved that focus to the Agent's heading (finding 1483).
    focusAgentResult =
      document.activeElement === pendingAgentHeading ||
      (focusAgentResult &&
        document.activeElement === app.querySelector<HTMLHeadingElement>(".content h1"));
    if (current.feature === "backends" && status === 403) {
      // Backends need Installation administration, so their 403 settles that answer as false,
      // as a denied probe would. An administrator revoked mid-session kept a settled true: every
      // Refresh or reload read /backends again and the API audited a denial each time, and the
      // Observability link stayed (finding 2627). Now the shell below drops the link, the
      // refusal's Refresh asks the permission answer again, and a reload, without the tab's
      // stored answer, asks it too. Neither is audited.
      settleNotAdministrator();
    }
    shell = renderShell(privatePage);
    if (current.agentId && status === 404 && current.namespace === null) {
      // A typed or shared link has no Namespace, so the console read the Agent in
      // the default selection. Agent IDs are unique: look in the others.
      loadingPanel(shell.view, "Looking for this Agent in your other Namespaces.");
      const located = await locateAgentNamespace(current.agentId, namespaceId);
      if (!lifetime.isCurrent(active)) {
        return;
      }
      if (located.namespaceId) {
        navigate(current.target, located.namespaceId, true);
        return;
      }
      const selected = namespaces.find((item) => item.id === namespaceId);
      panel(
        shell.view,
        located.complete ? "Agent unavailable" : "Agent not in this Namespace",
        located.complete
          ? "None of your Namespaces has this Agent. It may have been deleted, or you no longer have access to it."
          : `This Agent is not in ${selected ? `the ${selected.name} Namespace` : "the selected Namespace"}. Choose the Namespace that contains it.`,
        located.complete ? "Back to Agents" : "Switch Namespace",
        () => (located.complete ? navigate("agents") : switchNamespace()),
        requestId,
      );
      return;
    }
    if (current.agentId && status === 404) {
      panel(
        shell.view,
        "Resource unavailable",
        "This Agent may have been deleted or is no longer available in this Namespace.",
        "Back to Agents",
        () => navigate("agents"),
        requestId,
      );
      return;
    }
    const title =
      status === 403
        ? "Access denied"
        : status === 404
          ? "Resource unavailable"
          : status === 400
            ? "Namespace unavailable"
            : name === "TypeError" || name === "TimeoutError"
              ? "Request interrupted"
              : current.feature === "backends"
                ? "Backend discovery unavailable"
                : "Request unavailable";
    if (openingAgent && !isAccessRefusal(status)) {
      app.querySelector<HTMLHeadingElement>(".content h1")!.textContent = openingAgentTitle;
      panel(
        shell.view,
        "Could not load agent details",
        "Try again to check access and load this Agent.",
        "Try again",
        () => void loadPage({ openingAgent: true }),
        requestId,
      );
      shell.view.querySelector(".state-panel")!.append(button("Back to Agents", backToAgents));
      return;
    }
    const agentDenied = current.agentId && status === 403;
    // Backends are Installation-wide: another Namespace cannot change a denial (finding 1491).
    const installationDenied = current.feature === "backends" && status === 403;
    if (current.feature === "backends") {
      backendsDenied = installationDenied;
    }
    if (installationDenied && shell.scopeSelector) {
      shell.scopeSelector.hidden = true;
    }
    panel(
      shell.view,
      title,
      agentDenied
        ? `You do not have access to this Agent or its settings, or it was deleted. ${askForGrant("Agent read on it")}`
        : installationDenied
          ? `Your account does not have access to Backends. Backends apply to the whole Installation, so choosing another Namespace would not change this. ${askForGrant("access")}`
          : status === 403
            ? ((current.feature === "credentials" ? namedDenial(error) : undefined) ??
              `Your account does not have access to this page in this Namespace. Choose another Namespace, or ${ASK_INSTALLATION_ADMINISTRATOR} for access.`)
            : "The read could not be completed. Retry to check current access and saved state.",
      // Retrying a permission refusal gives the same answer; the header's Refresh checks access
      // again after a grant (finding 2549). The Request ID stays for whoever traces the denial,
      // behind a disclosure (finding D770).
      status === 403 ? undefined : "Retry",
      status === 403
        ? undefined
        : () =>
            void loadPage({
              confirmAgentPermissions,
              retrySearch: searchForRetry,
              retryListReturn: listRetry,
            }),
      status === 403 ? null : requestId,
    );
    if (searchForRetry) {
      focusSearchRetry(shell.view, lifetime.signal, () => {
        searchForRetry = null;
      });
    }
    if (status === 403 && requestId) {
      shell.view.querySelector(".state-panel")!.append(requestIdDisclosure(requestId));
    }
  } finally {
    listScroll?.stop();
    stopLoadingTimer();
    if (openingAgentLoad === active) {
      openingAgentLoad = null;
    }
    if (lifetime.isCurrent(active) && shell) {
      shell.refresh!.disabled = false;
      shell.view.setAttribute("aria-busy", "false");
      const mounted = mountedViewState;
      if (
        admittedSearch &&
        search === admittedSearch &&
        mounted?.active === active &&
        mountedRouteKey === admittedSearch.route
      ) {
        if (document.hidden && matchingAgentSearch(shell.view, admittedSearch)) {
          // Wait for the next foreground check instead of focusing the hidden page.
          mounted.deferredAgentSearch = admittedSearch;
        } else if (deferredSearch || retrySearch) {
          restoreAgentSearch(shell.view, admittedSearch);
        }
      }
      if (!listScroll || restoreListScroll) {
        restoreRefocus?.();
      }
      if (showDeletionStatusNotice && mountedRouteKey === listRoute) {
        // The retained scroll and row focus can leave the new status above the viewport.
        const heading = app.querySelector<HTMLHeadingElement>(".content h1")!;
        if (
          !returnFocusMoved &&
          document.hasFocus() &&
          (document.activeElement === document.body || document.activeElement === heldHeading)
        ) {
          heading.focus({ preventScroll: true });
        }
        window.scrollTo({ top: 0, left: 0 });
      } else if (focusAgentResult && document.activeElement === document.body) {
        const heading =
          shell.view.querySelector<HTMLHeadingElement>(":scope > .state-panel > h2") ??
          app.querySelector<HTMLHeadingElement>(".content h1")!;
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      } else if (
        mayReturnFocus() &&
        (returningToList || (fromNavigation && previousMountedRouteKey !== routeKey(current))) &&
        (document.activeElement === document.body ||
          (returnFocus && document.activeElement === heldHeading))
      ) {
        const target = returnFocus;
        const revision = target && "href" in target ? target.pendingLink : null;
        // A deployment being reread can receive return focus, but is not a link until it settles.
        const focusTarget =
          target &&
          (!current.agentId || document.hasFocus()) &&
          returnControlIn(shell.view, target);
        // A rebuild started at the top. Restore the snapshot's scroll and let focus
        // bring the shortcut into view if the page changed height.
        const rebuiltList = shell.view !== retainedView?.snapshot && isAgentList(current);
        const restoreScroll = Boolean(
          focusTarget && (current.agentId || current.feature === "namespaces" || rebuiltList),
        );
        // Back can leave a rebuilt list scrolled past its heading when the old link is gone.
        const revealFallback =
          (returningToDraft && shell.view === retainedView?.snapshot) ||
          (returnFocus && !focusTarget && rebuiltList && mountedRouteKey === routeKey(current));
        // With no link, focus the heading without scrolling it into view. A link
        // that disappeared instead needs the visible heading fallback above.
        if (retained && (restoreScroll || (restoreListScroll && mountedRouteKey === listRoute))) {
          window.scrollTo({ top: retained.scrollY, left: 0 });
        }
        const revealName =
          revision && focusTarget && focusTarget.dataset.refocusKey === revision.fallbackKey;
        (focusTarget || app.querySelector<HTMLHeadingElement>(".content h1"))?.focus({
          preventScroll: !(restoreScroll || revealFallback || revealName),
        });
        if (
          revision &&
          focusTarget &&
          document.activeElement === focusTarget &&
          inViewport(focusTarget)
        ) {
          focusTarget.dataset.refocusScroll = agentListScrollPosition(focusTarget);
        }
      }
      if (fromRefresh && document.activeElement === document.body) {
        // The held page's shell, and the Refresh button pressed in it, were replaced.
        (shell.refresh!.isConnected
          ? shell.refresh
          : app.querySelector<HTMLHeadingElement>(".content h1")
        )?.focus({
          preventScroll: true,
        });
      }
    }
    if (!mountedViewState?.deferredAgentSearch) {
      document.removeEventListener("focusin", onFocus, true);
    }
  }
}

// Static text only: a refused lookup never says whether the link expired or was denied.
const chatLinkFailures = {
  unavailable:
    "This Gateway link could not be opened. It may be out of date, or you may not have access to the Gateway.",
  interrupted: "This Gateway link could not be opened. Try the link again.",
};

function showChatLinkFailure(view: HTMLElement, failure: keyof typeof chatLinkFailures | null) {
  if (hasKey(chatLinkFailures, failure)) {
    view.prepend(
      statusBlock("warning", null, chatLinkFailures[failure], [], {
        className: "unopened-chat-link",
        role: "status",
      }),
    );
  }
}

function updateDeletionStatusNotice(view: HTMLElement, show: boolean) {
  view.querySelector(":scope > .agent-deletion-status-unavailable")?.remove();
  if (show) {
    view.prepend(
      statusBlock(
        "info",
        null,
        "Deletion requested. The Agent’s status is no longer available, so cleanup is unconfirmed.",
        [],
        { className: "agent-deletion-status-unavailable" },
      ),
    );
  }
}

// Bounds the reads one Namespace-less Agent link can cause.
const agentLookupNamespaceLimit = 20;

// Finds the readable Namespace that holds agentId, other than the one already
// read. complete is true when every other readable Namespace answered that it
// has no such Agent.
async function locateAgentNamespace(agentId: string, excluded: string | null) {
  const candidates = namespaces.filter((item) => item.id !== excluded);
  const probed = candidates.slice(0, agentLookupNamespaceLimit);
  const results = await Promise.allSettled(
    probed.map((item) =>
      request(`/namespaces/${encodeURIComponent(item.id)}/agents/${encodeURIComponent(agentId)}`),
    ),
  );
  const found = probed.filter(({ id }, index) => {
    const result = results[index];
    return result?.status === "fulfilled" && matchesAgentIdentity(result.value, agentId, id);
  });
  if (found.length === 1 && found[0]) {
    return { namespaceId: found[0].id, complete: true };
  }
  const complete =
    candidates.length === probed.length &&
    results.every((result) => result.status === "rejected" && settledRefusal(result.reason));
  return { namespaceId: null, complete };
}

function showAgentReadFailure(
  selectedNamespace: string | null,
  error: unknown,
  {
    receipt,
    confirmAgentPermissions = false,
  }: { receipt?: HTMLElement; confirmAgentPermissions?: boolean } = {},
) {
  const { status, requestId } = requestFailure(error);
  resetReads();
  if (isAccessRefusal(status)) {
    clearRetainedViewsForNamespace(selectedNamespace, settledRefusal(error));
  }
  const shell = renderShell("agents");
  panel(
    shell.view,
    status === 403
      ? "Access denied"
      : status === 404
        ? "Resource unavailable"
        : "Request unavailable",
    status === 403
      ? agentPageReadRefusal(error)
      : "The read could not be completed. Retry to check current access and saved state.",
    // A permission refusal offers the header's Refresh, not a Retry that repeats it.
    status === 403 ? undefined : "Retry",
    status === 403 ? undefined : () => void loadPage({ confirmAgentPermissions }),
    receipt ? undefined : requestId,
  );
  if (receipt) {
    shell.view.append(receipt);
  }
  if (status === 403) {
    shell.refresh.disabled = false;
  }
  return shell.view;
}

function retryableAgentRecheck(error: unknown) {
  const { status, retryAfterSeconds } = requestFailure(error);
  return status !== undefined && status >= 500 && status < 600 && retryAfterSeconds === undefined;
}

async function settleAgentRecheckRead<T>(read: Promise<T>) {
  try {
    return { status: "fulfilled", value: await read } as const;
  } catch (reason) {
    const { status } = requestFailure(reason);
    if (status === 401 || isAccessRefusal(status)) {
      throw reason;
    }
    return { status: "rejected", reason } as const;
  }
}

async function revalidateMountedAgent(current: Route) {
  const key = routeKey(current);
  const state = mountedViewState;
  const view = state?.view;
  const agent = mountedAgent;
  const owner = sessionOwnerKey(session);
  const selectedNamespace = namespaceId;
  if (!state || !view?.isConnected || !agent || !owner || !key || selectedNamespace === null) {
    await loadPage({ confirmAgentPermissions: true });
    return;
  }
  const active = lifetime.capture();
  const isCurrent = () =>
    lifetime.isCurrent(active) &&
    mountedRouteKey === key &&
    routeKey(route()) === key &&
    view.isConnected;
  const namespacePath = `/namespaces/${encodeURIComponent(selectedNamespace)}`;
  const path = `${namespacePath}/agents/${encodeURIComponent(agent.id)}`;
  const pageActions = state.pageActions?.isConnected ? state.pageActions : null;
  const activeElement = document.activeElement;
  const focused =
    (activeElement instanceof HTMLElement || activeElement instanceof SVGElement) &&
    (view.contains(activeElement) || pageActions?.contains(activeElement))
      ? activeElement
      : null;
  const previousFocus = state.deferredConfigurationFocus;
  delete state.deferredConfigurationFocus;
  const deferredFocus =
    activeElement === document.body && !previousFocus?.cancel.signal.aborted
      ? previousFocus
      : undefined;
  const recoveryFocus = focused?.matches('#configuration-editor-feedback[role="status"]')
    ? cancelOnFocusMove(focused)
    : undefined;
  // An opted-in panel can outlive its focused action. Capture its tab before inert.
  const focusPanel = focused?.closest('[role="tabpanel"][data-restore-panel-focus]');
  const focusPanelLabel = focusPanel?.getAttribute("aria-labelledby");
  const panelFocus = focusPanelLabel ? cancelOnFocusMove(focused) : undefined;
  if (panelFocus) {
    window.addEventListener("blur", () => panelFocus.abort(), {
      signal: AbortSignal.any([panelFocus.signal, lifetime.signal]),
    });
  }
  let editorFocus = deferredFocus;
  if (
    focused instanceof HTMLTextAreaElement &&
    focused.id === "configuration-json" &&
    view.contains(focused) &&
    focused.selectionStart !== focused.selectionEnd
  ) {
    editorFocus = { editor: focused, cancel: cancelOnFocusMove(focused) };
  }
  if (previousFocus !== editorFocus) {
    previousFocus?.cancel.abort();
  }
  const textField =
    focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement ? focused : null;
  const selection =
    typeof textField?.selectionStart === "number"
      ? ([
          textField.selectionStart,
          textField.selectionEnd,
          textField.selectionDirection ?? undefined,
        ] as const)
      : null;
  const restoreFocus = (afterRetry = false) => {
    if (!focused || !document.hasFocus() || document.activeElement !== document.body) {
      return;
    }
    const restorePanel = !afterRetry && panelFocus;
    if (
      restorePanel &&
      (restorePanel.signal.aborted ||
        document.hidden ||
        document.getSelection()?.isCollapsed === false ||
        mountedViewState !== state ||
        !isCurrent() ||
        focusPanel?.getAttribute("aria-labelledby") !== focusPanelLabel)
    ) {
      return;
    }
    const target = focused.isConnected
      ? focused
      : afterRetry && mountedRouteKey === key && focused.id
        ? document.getElementById(focused.id)
        : null;
    if (!target?.closest(".content") || !target.checkVisibility()) {
      // A permission recheck can hide the focused control while this Agent view is inert.
      // If its panel is still visible, return to the tab that labels it.
      const panel = target?.closest('[role="tabpanel"]') ?? (restorePanel ? focusPanel : null);
      if (panel && view.contains(panel) && panel.checkVisibility()) {
        const tab = document.getElementById(panel.getAttribute("aria-labelledby") ?? "");
        if (
          tab?.checkVisibility() &&
          (!restorePanel || tab.getAttribute("aria-selected") === "true")
        ) {
          tab.focus(restorePanel ? { preventScroll: true } : undefined);
          return;
        }
      }
      if (afterRetry && mountedRouteKey === key) {
        app.querySelector<HTMLElement>(".content h1")?.focus({ preventScroll: true });
      }
      return;
    }
    // A stale save can describe Reload draft but cannot focus it while this view is inert.
    if (!afterRetry && recoveryFocus && target === focused) {
      if (recoveryFocus.signal.aborted || document.getSelection()?.isCollapsed === false) {
        return;
      }
      const reload = view.querySelector<HTMLButtonElement>("#configuration-conflict-reload");
      if (reload?.checkVisibility() && !isUnavailable(reload)) {
        reload.focus();
        if (document.activeElement === reload) {
          target.scrollIntoView({ block: "nearest" });
        }
        return;
      }
    }
    target.focus({ preventScroll: true });
    if (
      selection &&
      (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) &&
      target.value === textField?.value
    ) {
      target.setSelectionRange(...selection);
    }
  };
  let checking = "session";
  const heading = app.querySelector<HTMLHeadingElement>(".content h1")!;
  const agentIdentity = app.querySelector<HTMLElement>(".content .page-meta-id");
  const diagnostics = state.diagnostics;
  const refresh = app.querySelector<HTMLButtonElement>(".content .page-actions > button");
  view.inert = true;
  if (pageActions) {
    pageActions.inert = true;
  }
  const mountedTitle = heading.textContent;
  let admittedAgentName: string | undefined;
  let scrollBeforeConceal: number | undefined;
  let clearStillChecking: (() => void) | undefined;
  const showPendingStatus = () => {
    if (isCurrent()) {
      clearStillChecking ??= showStillChecking(app);
    }
  };
  const concealDetails = () => {
    if (!isCurrent()) {
      return;
    }
    if (admittedAgentName === undefined) {
      // Hiding the Agent ID can remove a header row and move the scroll anchor.
      scrollBeforeConceal ??= window.scrollY;
      heading.textContent = "Agent details";
      if (agentIdentity) {
        agentIdentity.hidden = true;
      }
    }
    // Hold the page's space without painting details whose access check failed.
    view.style.opacity = "0";
    if (pageActions) {
      pageActions.style.opacity = "0";
    }
    if (diagnostics) {
      diagnostics.hidden = true;
    }
  };
  let retryNotBefore = 0;
  const detailFailure = (error: unknown): never => {
    concealDetails();
    const { status, retryAfterSeconds } = requestFailure(error);
    if (status !== 401 && !isAccessRefusal(status)) {
      showPendingStatus();
    }
    if (retryAfterSeconds !== undefined) {
      retryNotBefore = Math.max(retryNotBefore, performance.now() + retryAfterSeconds * 1000);
    }
    throw error;
  };
  let checked = false;
  const stillChecking = setTimeout(showPendingStatus, stillCheckingDelayMs);
  try {
    const resolvedSession = await readSession();
    if (!isCurrent()) {
      return;
    }
    if (resolvedSession === null) {
      showExpiredLogin();
      return;
    }
    if (sessionOwnerKey(resolvedSession) !== owner) {
      clearDrafts();
      resetReads();
      clearPrivate();
      app.replaceChildren();
      await loadPage();
      return;
    }
    checking = "namespaces";
    const readable = await request("/namespaces");
    if (!isCurrent()) {
      return;
    }
    if (!Array.isArray(readable)) {
      throw new Error("Invalid collection response");
    }
    clearRetainedViewsOutsideNamespaces(readable);
    session = resolvedSession;
    setNamespaces(readable);
    if (!namespaces.some((item) => item.id === selectedNamespace)) {
      clearRetainedViewsForNamespace(selectedNamespace);
      resetReads();
      namespaceUnavailablePanel(renderShell("agents", false, { page: null }).view);
      return;
    }
    checking = "detail";
    shellUI.updateNamespaces(namespaces);
    const readDetails = async () => {
      const readStartedAt = performance.now();
      const freshAgent = await request(path).catch(detailFailure);
      if (!isCurrent()) {
        return;
      }
      const { id, name, namespaceId, configurationId, configurationReadError } =
        responseFields(freshAgent);
      if (
        id !== agent.id ||
        namespaceId !== selectedNamespace ||
        !isNonEmptyString(name) ||
        !isNonEmptyString(configurationId)
      ) {
        throw new Error("Invalid Agent response");
      }
      admittedAgentName = name;
      const rechecked = { agent: freshAgent, readStartedAt, isCurrent, reload: false };
      if (
        configurationId !== agent.configurationId ||
        (configurationReadError !== undefined &&
          responseFields(agent).configurationReadError === undefined)
      ) {
        return { ...rechecked, reload: true };
      }
      if (current.url.searchParams.get("tab") !== "workspace") {
        const selected =
          current.url.searchParams.get("revision") ?? agent.activeRevisionId ?? "draft";
        const snapshotPath =
          selected === "draft"
            ? `${namespacePath}/configurations/${encodeURIComponent(agent.configurationId)}`
            : `${path}/revisions/${encodeURIComponent(selected)}`;
        const previousSnapshotRead = state.reads.get(snapshotPath);
        const snapshotWasReadable = state.readablePaths.has(snapshotPath);
        // A refusal this page already showed, or this tab already settled, for a read it never had.
        const refusalSettled =
          snapshotWasReadable === false &&
          (previousSnapshotRead === refusedRead(403) || deniedReadsFor(owner).has(snapshotPath));
        const versionsPath = `${path}/revisions`;
        const versions = request(versionsPath, { includeMeta: true })
          .then((answer) => {
            const { data, meta } = responseFields(answer);
            if (
              !Array.isArray(data) ||
              !data.every((item) => {
                const { id, namespaceId, agentId } = responseFields(item);
                return (
                  isNonEmptyString(id) && namespaceId === selectedNamespace && agentId === agent.id
                );
              })
            ) {
              throw new Error("Invalid collection response");
            }
            return { data, meta };
          })
          .catch(detailFailure);
        // A version this page showed as unreadable has nothing on screen to scrub: its read would
        // only be refused and audited again on every refocus, and the refusal would replace the
        // page (finding D799). The page proved it on load as the version's own view does: a settled
        // refusal, or a current version left out of a newest page of versions that lists every
        // version the caller can read (finding D791). Refresh reads it again.
        const shownUnreadable = async () =>
          selected !== "draft" &&
          snapshotWasReadable === false &&
          (refusalSettled ||
            (selected === agent.activeRevisionId &&
              (await versions.then(
                ({ data, meta }) =>
                  (responseFields(meta).nextCursor ?? null) === null &&
                  !data.some((item) => responseFields(item).id === selected),
              ))));
        const snapshotRead = shownUnreadable()
          .then((unreadable) => (unreadable || !isCurrent() ? undefined : request(snapshotPath)))
          .catch((error: unknown) => {
            // Initial admission can show an Agent with its draft Configuration denied. Keep
            // that same refusal, but scrub a page whose previously readable data was revoked.
            if (selected === "draft" && requestFailure(error).status === 403 && refusalSettled) {
              return;
            }
            detailFailure(error);
          });
        // Refusals end admission promptly. Other failures settle together so Retry can honor
        // every applicable deadline.
        const [versionResult, snapshotResult] = await Promise.all([
          settleAgentRecheckRead(versions),
          settleAgentRecheckRead(snapshotRead),
        ]);
        if (versionResult.status === "rejected" || snapshotResult.status === "rejected") {
          const errors = [versionResult, snapshotResult].flatMap((result) =>
            result.status === "rejected" ? [result.reason as unknown] : [],
          );
          // A throttled read governs retry regardless of result order.
          throw (
            errors.find((error) => requestFailure(error).status === 429) ??
            errors.find((error) => requestFailure(error).retryAfterSeconds !== undefined) ??
            errors.find((error) => !retryableAgentRecheck(error)) ??
            errors[0]
          );
        }
        const snapshot = snapshotResult.value;
        if (snapshot !== undefined) {
          const { id, namespaceId, agentId, generation, configurationReadError } =
            responseFields(snapshot);
          if (
            namespaceId !== selectedNamespace ||
            (selected === "draft"
              ? id !== configurationId || !Number.isSafeInteger(generation)
              : id !== selected || agentId !== agent.id)
          ) {
            throw new Error("Invalid Agent detail response");
          }
          if (configurationReadError !== undefined && previousSnapshotRead?.startsWith("{")) {
            const previous = responseFields(JSON.parse(previousSnapshotRead));
            if (previous.configurationReadError === undefined) {
              return { ...rechecked, reload: true };
            }
          }
        }
        // A permission change can omit a previously visible version from the successful list.
        const previousVersions = state.reads.get(versionsPath);
        if (previousVersions?.startsWith("{")) {
          const { data } = responseFields(JSON.parse(previousVersions));
          const visibleIds = new Set(
            versionResult.value.data.map((item) => responseFields(item).id),
          );
          if (
            Array.isArray(data) &&
            data.some((item) => !visibleIds.has(responseFields(item).id))
          ) {
            return { ...rechecked, reload: true };
          }
        }
      }
      return rechecked;
    };
    let rechecked: Awaited<ReturnType<typeof readDetails>>;
    try {
      rechecked = await readDetails();
    } catch (error) {
      concealDetails();
      if (!isCurrent() || retryNotBefore !== 0 || !retryableAgentRecheck(error)) {
        throw error;
      }
      // One more set of detail GETs for this foreground check. Navigation aborts it.
      rechecked = await readDetails();
    }
    // The page's own answers follow the recheck: a grant or revocation since the page loaded
    // applies without Refresh, as on the Agents list (r54 row 11).
    if (!isCurrent() || !rechecked) {
      return;
    }
    if (rechecked.reload) {
      // This admission found a narrower projection. Drop the old node before rebuilding.
      concealDetails();
      view.hidden = true;
      await loadPage({ reuseView: true });
      restoreFocus(true);
      return;
    }
    await Promise.all(Array.from(state.rechecked, (handler) => handler(rechecked)));
    checked = true;
  } catch (error) {
    if (!isCurrent() || responseFields(error).name === "AbortError") {
      return;
    }
    const { status } = requestFailure(error);
    if (status === 401) {
      showExpiredLogin();
      return;
    }
    if (checking !== "detail") {
      resetReads();
      // Drafts survive an unavailable check, as in loadPage (finding 1935).
      showAdmissionUnavailable(checking !== "session", error, true);
      return;
    }
    if (
      unreachable(error) ||
      status === 408 ||
      status === 429 ||
      (status !== undefined && status >= 500) ||
      (!isAccessRefusal(status) && retryNotBefore !== 0)
    ) {
      const { requestId } = requestFailure(error);
      if (admittedAgentName !== undefined) {
        heading.textContent = admittedAgentName;
        if (agentIdentity) {
          agentIdentity.hidden = false;
        }
      }
      const retry = button("Retry", () => {
        if (!resumePending && warning.isConnected && routeKey(route()) === key) {
          trackResume(loadPage({ reuseView: true }).then(() => restoreFocus(true)));
        }
      });
      const warning = element(
        "div",
        { "aria-live": "polite", "aria-busy": "false" },
        statusBlock(
          "warning",
          "Could not check Agent details",
          status === 429 || retryNotBefore > performance.now()
            ? "Wait before retrying. Details are hidden until access is checked."
            : "Retry to check access and show details.",
          [retry, requestId ? requestIdDisclosure(requestId) : null],
          { className: "agent-recheck-warning", role: "status" },
        ),
      );
      const delay = retryNotBefore - performance.now();
      if (delay > 0) {
        retry.disabled = true;
        setTimeout(() => {
          if (warning.isConnected && routeKey(route()) === key) {
            retry.disabled = false;
          }
        }, Math.ceil(delay));
      }
      // Retain the editor in memory only. A Retry goes through normal page admission.
      resetReads({ retainView: true, keepShell: true, retainedScrollY: scrollBeforeConceal });
      view.replaceWith(warning);
      pageActions?.remove();
      if (refresh) {
        refresh.disabled = true;
      }
      if (diagnostics) {
        diagnostics.hidden = false;
        diagnostics.remove();
      }
      if (document.activeElement === document.body) {
        (retry.disabled ? heading : retry).focus({ preventScroll: true });
      }
      return;
    }
    if (isAccessRefusal(status)) {
      drafts.scope(selectedNamespace, agent.id).clear();
    }
    showAgentReadFailure(selectedNamespace, error, { confirmAgentPermissions: true });
  } finally {
    clearTimeout(stillChecking);
    clearStillChecking?.();
    // A newer load may hold this same node on screen; only this check's lifetime releases it.
    if (checked && isCurrent()) {
      if (scrollBeforeConceal !== undefined) {
        heading.textContent = mountedTitle;
        if (agentIdentity) {
          agentIdentity.hidden = false;
        }
      }
      view.style.removeProperty("opacity");
      view.inert = false;
      if (pageActions) {
        pageActions.style.removeProperty("opacity");
        pageActions.inert = false;
      }
      if (diagnostics) {
        diagnostics.hidden = false;
      }
      if (
        editorFocus &&
        !editorFocus.cancel.signal.aborted &&
        document.activeElement === document.body &&
        // Selecting text such as the Agent ID leaves focus on the body.
        document.getSelection()?.isCollapsed !== false &&
        mountedViewState === state &&
        view.querySelector("#configuration-json") === editorFocus.editor &&
        editorFocus.editor.checkVisibility()
      ) {
        if (document.hidden || (editorFocus === deferredFocus && !document.hasFocus())) {
          // A later return must confirm access again. Keep only the same editor's focus target.
          state.deferredConfigurationFocus = editorFocus;
        } else if (editorFocus === deferredFocus) {
          // The textarea still owns its selection; focusing it need not restore any text or range.
          if (editorFocus.restore) {
            editorFocus.restore();
          } else {
            editorFocus.editor.focus({ preventScroll: true });
          }
        }
      }
      if (!document.hidden || !editorFocus) {
        restoreFocus();
      }
    }
    if (state.deferredConfigurationFocus !== editorFocus) {
      editorFocus?.cancel.abort();
    }
    recoveryFocus?.abort();
    panelFocus?.abort();
  }
}

function trackResume(pending: Promise<void>) {
  resumePending = pending;
  void pending.finally(() => {
    if (resumePending === pending) {
      resumePending = null;
    }
  });
}

function resumePage() {
  if (
    document.hidden ||
    !session ||
    loggingOut ||
    pendingIntent ||
    // The Source picker can stay open through an in-place permissions recheck.
    app.querySelector("dialog[open]:not([data-source-picker]), .agent-recheck-warning")
  ) {
    return;
  }
  if (resumePending) {
    return;
  }
  if (openingAgentLoad !== null && lifetime.isCurrent(openingAgentLoad)) {
    return;
  }
  const current = route();
  // Agent detail rechecks in place and keeps its forms, so their input must not skip the
  // check. Other pages reload the view, which would discard an unfinished form.
  const inPlace = current.agentId && mountedRouteKey === routeKey(current);
  if (!inPlace && app.querySelector("form")) {
    return;
  }
  trackResume(inPlace ? revalidateMountedAgent(current) : loadPage({ reuseView: true }));
}

// Settings: the signed-in account, browser preferences, and this session with Sign out. The session
// read carries no sign-in method, sign-in time or expiry, so the cards show only what it has.
function settingsView(user: Session["user"]) {
  const appearance = element(
    "select",
    {},
    ...Object.entries(appearanceOptions).map(([value, label]) =>
      element("option", { value }, label),
    ),
  );
  const appearanceNotice = element("p", { className: "hint", role: "status" });
  appearance.value = currentAppearance();
  appearance.addEventListener("change", () => {
    appearanceNotice.textContent = saveAppearance(appearance.value)
      ? ""
      : "Appearance changed for this page. Your browser could not save the preference.";
  });
  const debug = element("input", {
    type: "checkbox",
    role: "switch",
    id: "settings-debug",
    "aria-describedby": "settings-debug-help",
  });
  debug.checked = readDebugPreference();
  debug.addEventListener("change", () => {
    try {
      localStorage.setItem(debugStorageKey, String(debug.checked));
    } catch {
      debug.checked = readDebugPreference();
      setFieldError(
        debug,
        "Could not save this preference. Check your browser’s site storage settings and try again.",
      );
      return;
    }
    // Rebuild diagnostics with the new preference; retained pages must not restore old panels.
    invalidatePreviews();
    void loadPage().then(() => {
      app.querySelector<HTMLInputElement>("#settings-debug")?.focus({ preventScroll: true });
    });
  });
  return element(
    "div",
    { className: "settings-page" },
    element(
      "section",
      { className: "card" },
      element("h2", {}, "Signed-in account"),
      element(
        "div",
        { className: "settings-account" },
        element(
          "span",
          { className: "account-avatar account-avatar--lg", "aria-hidden": "true" },
          initials(user),
        ),
        element(
          "dl",
          { className: "settings" },
          // An account with no display name carries its email as the name; the email row
          // already says it (finding 2099).
          ...(user.name && user.name !== user.email
            ? [element("dt", {}, "Name"), element("dd", {}, user.name)]
            : []),
          element("dt", {}, "Email"),
          element("dd", {}, user.email),
        ),
      ),
    ),
    element(
      "section",
      { className: "card" },
      element("h2", {}, "Browser preferences"),
      element(
        "div",
        { className: "settings-appearance" },
        field({
          label: "Appearance",
          control: appearance,
          help: "System follows your device’s appearance.",
        }),
        appearanceNotice,
      ),
      element("label", { className: "settings-debug-control" }, debug, "Debug mode"),
      element(
        "p",
        { className: "hint", id: "settings-debug-help" },
        "Show the OCE commit and Agent runtime images. Saved for this installation in this browser.",
      ),
    ),
    element(
      "section",
      { className: "card" },
      element("h2", {}, "Session"),
      button("Sign out", () => void logout(), {
        className: "settings-sign-out",
        "aria-describedby": "settings-sign-out-help",
      }),
      element(
        "p",
        { className: "hint", id: "settings-sign-out-help" },
        "Signing out ends this session on this device only.",
      ),
    ),
  );
}

const UNREACHABLE_TITLE = "Could not reach OpenClaw Enterprise";
const UNREACHABLE_TEXT = "Check your connection, then try again.";

// A read that never reached the API: the browser is offline, or the API did not answer in time.
function unreachable(error: unknown) {
  const { status, name } = responseFields(error);
  return status === undefined && (name === "TypeError" || name === "TimeoutError");
}

// The shared session or Namespace read failed, so no private page can show. Once the session
// is confirmed, a refusal can be lasting (an account whose access was removed), and this panel
// has no account menu, so it offers Sign out beside Retry (finding 1894).
// A read that never reached the API says nothing about the session (finding 1896). A tab that
// was signed in keeps its shell, without Namespace or page data, names the
// connection and puts focus on Retry. Any answer from the API (401, 403, 503) is shown below.
function showAdmissionUnavailable(
  sessionChecked: boolean,
  error: unknown,
  confirmAgentPermissions = false,
  retryListReturn: ListRetry | null = null,
) {
  const current = route();
  const retryAdmission = () => void loadPage({ confirmAgentPermissions, retryListReturn });
  if (unreachable(error) && session && hasKey(pages, current.feature)) {
    // The account alone stays known, so Retry, Refresh and a refocus hold this shell while they
    // check again, and a 401 then still signs the tab out.
    clearPrivate(session);
    const shell = renderShell(current.feature, true, { recovery: false });
    panel(shell.view, UNREACHABLE_TITLE, UNREACHABLE_TEXT, "Retry", retryAdmission);
    shell.refresh.disabled = false;
    shell.view.setAttribute("aria-busy", "false");
    const reason = shell.view.querySelector<HTMLParagraphElement>(".state-panel > p")!;
    reason.id = "unreachable-reason";
    const retry = shell.view.querySelector<HTMLButtonElement>(".state-panel > button")!;
    retry.setAttribute("aria-describedby", reason.id);
    retry.focus();
    return;
  }
  const { status } = requestFailure(error);
  clearPrivate(null, !isAccessRefusal(status));
  if (unreachable(error)) {
    publicPanel(UNREACHABLE_TITLE, UNREACHABLE_TEXT, "Retry", retryAdmission);
    return;
  }
  if (!sessionChecked) {
    publicPanel(
      "Session unavailable",
      "Could not check your session. Try again.",
      "Retry",
      retryAdmission,
    );
    return;
  }
  publicPanel(
    status === 403 ? "No access" : "Namespace access unavailable",
    status === 403
      ? "Your account has no access to this Installation. Try again or sign out."
      : "Could not check Namespace access. Try again.",
    "Retry",
    retryAdmission,
    { label: "Sign out", action: () => void logout() },
  );
}

async function logout() {
  loggingOut = true;
  pendingIntent = null;
  discardAttempt();
  clearDrafts();
  const active = resetReads();
  clearPrivate();
  forgetInstallationAccess();
  forgetDeniedReads();
  rememberSignedIn(false);
  publicPanel("Signing out…", "Confirming that your session has ended.");
  let confirmed = false;
  try {
    await request("/api/auth/sign-out", { method: "POST" });
    confirmed = true;
  } catch {
    try {
      confirmed = (await request("/api/auth/session")) === null;
    } catch {
      /* Keep the blocking view until the server can confirm revocation. */
    }
  }
  if (!lifetime.isCurrent(active)) {
    return;
  }
  if (confirmed) {
    loggingOut = false;
    showLogin();
  } else {
    publicPanel(
      "Could not confirm logout",
      "Private content is hidden. Retry to end your session.",
      "Retry",
      () => void logout(),
    );
  }
}

// Phone bottom sheets stay above the on-screen keyboard (finding 1957).
trackVisualViewport();
window.addEventListener("popstate", () => {
  if (!loggingOut) {
    // Browser history can change Agent tabs while the mounted view is inert.
    // Recheck admission for the new route before exposing its cached panel.
    navigation.traverse({ fromNavigation: !resumePending, mountedUrl: mountedRouteKey });
  }
});
// Tab past the page's last control moves focus to the browser's own controls, and the next Tab
// brings it back. That lap is not the reader returning to the page: the refocus recheck it would
// start holds the page inert, so the lap's next Tabs skipped the page (finding 2879). A return
// within TAB_LAP_MS of tabbing out, with the page shown throughout, is not rechecked; a later
// return, or one after the page was hidden, is.
const TAB_LAP_MS = 10_000;
let lastTabKey = -Infinity;
let tabbedOutAt: number | null = null;
document.addEventListener(
  "keydown",
  (event) => {
    if (event.key === "Tab") {
      lastTabKey = event.timeStamp;
    }
  },
  { capture: true },
);
window.addEventListener("blur", (event) => {
  if (event.target === window) {
    // Focus leaves the page in the Tab key's own default action, right after its keydown.
    tabbedOutAt = !document.hidden && event.timeStamp - lastTabKey < 1000 ? event.timeStamp : null;
  }
});
window.addEventListener("focus", (event) => {
  if (event.target !== window) {
    return;
  }
  const lap = tabbedOutAt !== null && event.timeStamp - tabbedOutAt < TAB_LAP_MS;
  tabbedOutAt = null;
  if (!lap) {
    resumePage();
  }
});
document.addEventListener("visibilitychange", () => {
  tabbedOutAt = null;
  resumePage();
});
// Drafts live only in this document, so a reload or tab close would lose unsaved editor work
// (finding 1902). It would also cut short a write in flight, such as the second of a share's
// two bindings (finding 2125).
window.addEventListener("beforeunload", (event) => {
  if (!loggingOut && (drafts.hasUnsaved() || writeInFlight?.())) {
    event.preventDefault();
    event.returnValue = "";
  }
});
window.addEventListener("pagehide", () => {
  confirming = null;
  pendingIntent = null;
  clearDrafts();
  resetReads();
  clearPrivate();
  document.querySelectorAll<HTMLInputElement>('input[type="password"]').forEach((input) => {
    input.value = "";
  });
  app.replaceChildren();
});
window.addEventListener("pageshow", (event) => {
  if (!event.persisted) {
    return;
  }
  if (loggingOut) {
    publicPanel(
      "Could not confirm logout",
      "Private content is hidden. Retry to end your session.",
      "Retry",
      () => void logout(),
    );
  } else {
    void loadPage();
  }
});
if (!finishConsentTab()) {
  void loadPage();
}
