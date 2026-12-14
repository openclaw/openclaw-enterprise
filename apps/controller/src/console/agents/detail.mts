import type {
  Agent,
  AgentCallerPermissionsResponse,
  AgentDeploymentStatusWire,
  AgentHarnessStatusRead,
  AgentRead,
  AgentRevision,
  AgentRevisionRead,
  Configuration,
  HarnessAuthBinding,
  OpenClawConfigurationDocument,
  SecretBindings,
  RepositoryNetworkGrant,
  RepositoryRevisionStateSchema,
} from "@openclaw-enterprise/contracts";
import type { Static } from "typebox";
import {
  INSTALLATION_ADMINISTRATION,
  namedDenial,
  requestErrorDetails,
  requestFailure,
  responseFields,
} from "../api-client.mjs";
import { readCredentialSourceMetadata } from "../credential-source-metadata.mjs";
import type { AgentRecheck, ConsolePageContext, LeaveGuard } from "../page-context.mjs";
import { renderAgentDriverConfigurations } from "../driver-configurations.mjs";
import {
  storedConfigurationProblem,
  type StoredConfigurationRule,
} from "../stored-configuration-rules.mjs";
import {
  codexPluginPolicyProblem,
  configurationSettingMessage,
  gatewayPasswordRequirement,
  generatedGatewayPasswordReference,
  pluginEntryKeyVariantProblem,
  secretProviderDefaultsProblem,
  trustedProxyIdentitiesProblem,
  unreadablePluginSecretInput,
  workspaceNodeGatewayPasswordProblem,
} from "../environment-references.mjs";
import {
  button,
  element,
  field,
  fieldError,
  focusSaveOutcome,
  isUnavailable,
  jsonObjectDiagnostic,
  patchChildren,
  revealEditorError,
  revealStatus,
  setDescription,
  setHidden,
  setStatusTone,
  setText,
  setUnavailable,
  statusBlock,
  validateFields,
  requestIdLine,
  requestIdText,
} from "../dom.mjs";
import {
  configuredHarnessId,
  configuredModel,
  credentialSourceOperateDenial,
  createHarnessAuthFields,
  STARTUP_MODEL_DESTINATION_HINT,
  harnessAuthDescription,
  type ModelDeliveryCapabilities,
} from "./harness-auth.mjs";
import { renderAgentAccess } from "./access.mjs";
import { renderNativeAdminAccess } from "./native-admin.mjs";
import { createAgentDeletion } from "./deletion.mjs";
import { createAgentStop } from "./stop.mjs";
import { gatewaySafetyControls } from "./gateway-safety.mjs";
import {
  AGENT_DEPLOY_DENIED,
  askAdministratorTo,
  askForGrant,
  CONFIGURATION_UPDATE_DENIED,
  credentialCheckedAtDeploy,
  DEPLOY_SANDBOX_POLICY_READ_DENIED,
  deployAcceptedVersionUnreadable,
  FORMER_CURRENT_VERSION_UNREADABLE,
  PREVIOUS_DEPLOYMENT_AUTH_FAILURE,
  MODEL_CREDENTIAL_REJECTED_REPLACED,
  modelCredentialRejectedReadOnly,
  NEW_VERSIONS_READ,
  requestedVersionUnavailable,
  unreadableCurrentVersion,
  VERSION_READ_DENIED,
  VERSION_UNAVAILABLE,
} from "./access-reasons.mjs";
import { renderAgentPlugins } from "./plugins.mjs";
import {
  readableRepositoryGrants,
  renderAgentSandboxPolicy,
  repositoryRestrictionText,
} from "./sandbox-policy.mjs";
import {
  githubAccessLabel,
  repositoryProfile,
  repositoryWriteAccessHelp,
} from "./repository-profiles.mjs";
import {
  createRepositoryFields,
  FIRST_REPOSITORY_DEPLOYMENT_WARNING,
  repositorySelections,
} from "./repositories.mjs";
import { renderChannels } from "../channels.mjs";
import { carryDocument, sameValue } from "../carry.mjs";
import { renderWorkspaceFiles } from "./workspace.mjs";
import { renderAgentLogs } from "./logs.mjs";
import { renderAgentAutomations } from "./automations.mjs";
import { createNetworkProxyFields } from "./network-proxy.mjs";
import {
  developmentOption,
  displayDate,
  shortId,
  namespacePath,
  refusedSave,
  channelBindingRefusal,
  channelMissingBindingRefusal,
  describeFailure,
  explainedConflict,
  message,
  rejectionMessage,
  assertReadableConfiguration,
  isStaleGeneration,
  configurationConflictMessage,
  GENERIC_CONFLICT,
  GENERIC_DENIAL,
  NAMESPACE_NOT_READY_MESSAGE,
  NEUTRAL_DEPLOYMENT_NOTES,
  deploymentOutcome,
  neutralDeploymentOutcome,
  outcomeLabel,
  preAdmissionRefusal,
  type AccessNeed,
} from "./list.mjs";
import {
  type CarriedChannelSources,
  type CredentialGrantProblem,
  grantProblemFor,
  grantWarning,
  harnessGrantSubject,
  createChannelCredentialsPanel,
  createSlackCredentialBindingFields,
  slackCredentialBindingKeys,
  slackSourceForBinding,
  CHECKING_CREDENTIAL_ACCESS,
  CREDENTIALS_READY,
  channelReplaceHint,
  channelReplaceRefusal,
  channelDisableRefusal,
  hasRequiredChannelCredentials,
  channelCredentialBlockReason,
} from "./credentials.mjs";
import {
  agentBindingAccess,
  changeConfigurationBinding,
  channelBindingAccess,
  createConfigurationCredentialBindings,
  deniedSourceIds,
  trackSavedBindings,
} from "./configuration-credentials.mjs";
import { credentialOperateGrants, ensureCredentialOperateBinding } from "./credential-access.mjs";
import {
  createDirectCredentialSourcesEditor,
  createDirectCredentialWithdrawalPanel,
  directCredentialSourceBindings,
  mergeCredentialSourceBindings,
  nonDirectCredentialSourceBindings,
  renderDirectCredentialSourcesSummary,
  type DirectCredentialSourceRowDraft,
} from "./direct-credential-sources.mjs";
import {
  createDeploymentStatusPanel,
  createVersionDeploymentEvidence,
  deploymentPending,
  readRevisionPage,
} from "./deployment-evidence.mjs";
import {
  createDeploymentRecovery,
  modelUnavailable,
  credentialFixAccess,
  credentialRejectedAsk,
} from "./deployment-recovery.mjs";

type ForegroundAgentRecheck = AgentRecheck & { draft?: unknown; isCurrent(): boolean };
export type AgentRecheckHandler = (recheck: ForegroundAgentRecheck) => void | Promise<void>;

type DetailContext = Omit<ConsolePageContext, "onRechecked"> & {
  onRechecked?(handler: AgentRecheckHandler): void;
  namespaceId: string;
  agentId: string;
  onProtectedReadDenied(error: unknown, receipt: HTMLElement): void;
  isPageCurrent?(): boolean;
  sourceListOwner?: object;
};
type Permissions = Static<typeof AgentCallerPermissionsResponse>["data"];
const unconfirmedPermissions: Permissions = {
  update: false,
  deploy: false,
  operate: false,
  delete: false,
  administer: false,
  configurationUpdate: false,
  configurationRead: false,
  configurationSecretsOperate: false,
  configurationSecretsOperateDeniedBindings: [],
  agentSourcesOperate: false,
  sandboxPolicyRead: false,
  readLogs: false,
};

function isEditorModelDelivery(value: unknown): value is NonNullable<Permissions["modelDelivery"]> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const fields = responseFields(value);
  if (
    Object.keys(fields).some(
      (key) => !["dedicatedModelDelivery", "deviceAuthorization", "openclaw"].includes(key),
    ) ||
    (fields.deviceAuthorization !== undefined && fields.deviceAuthorization !== true) ||
    (fields.dedicatedModelDelivery !== undefined &&
      (typeof fields.dedicatedModelDelivery !== "string" ||
        !["direct", "interceptor", "proxy"].includes(fields.dedicatedModelDelivery)))
  ) {
    return false;
  }
  if (fields.openclaw === undefined) {
    return true;
  }
  if (
    typeof fields.openclaw !== "object" ||
    fields.openclaw === null ||
    Array.isArray(fields.openclaw)
  ) {
    return false;
  }
  const openclaw = responseFields(fields.openclaw);
  const modes = openclaw.executionModes;
  const refusals = openclaw.settingRefusals;
  return (
    Object.keys(openclaw).every((key) =>
      [
        "executionModes",
        "embeddedModelSources",
        "settingRefusals",
        "sandboxDriverUnavailable",
      ].includes(key),
    ) &&
    Array.isArray(modes) &&
    modes.length <= 2 &&
    new Set(modes).size === modes.length &&
    modes.every((mode) => mode === "dedicated" || mode === "embedded") &&
    (openclaw.embeddedModelSources === undefined || openclaw.embeddedModelSources === true) &&
    (openclaw.sandboxDriverUnavailable === undefined ||
      openclaw.sandboxDriverUnavailable === true) &&
    (refusals === undefined ||
      (typeof refusals === "object" &&
        refusals !== null &&
        !Array.isArray(refusals) &&
        Object.keys(refusals).every((key) => key === "dedicated") &&
        (responseFields(refusals).dedicated === undefined ||
          typeof responseFields(refusals).dedicated === "string")))
  );
}

export function isAgentPermissionSummary(answer: unknown): answer is Permissions {
  const fields = responseFields(answer);
  const keys = Object.keys(unconfirmedPermissions);
  const { configurationSecretsOperateDeniedBindings: denied, modelDelivery } = fields;
  return (
    Object.keys(fields).every((key) => keys.includes(key) || key === "modelDelivery") &&
    (modelDelivery === undefined || isEditorModelDelivery(modelDelivery)) &&
    Array.isArray(denied) &&
    denied.length <= 64 &&
    denied.every((name) => typeof name === "string" && name.length > 0) &&
    keys.every(
      (key) =>
        key === "configurationSecretsOperateDeniedBindings" || typeof fields[key] === "boolean",
    )
  );
}

type RevisionPage = Awaited<ReturnType<typeof readRevisionPage>>;
type Revision = RevisionPage["revisions"][number];
type RevisionResult = PromiseSettledResult<RevisionPage>;
type DeploymentOutcome = Parameters<typeof outcomeLabel>[0];
type Snapshot = Configuration | AgentRevisionRead;
type AgentMetadataOnly = Extract<AgentRead, { configurationReadError: unknown }>;
type PageAgent =
  | (Agent & { configurationReadError?: never; repositoryAssignmentVersion?: string })
  | (AgentMetadataOnly &
      Partial<Record<Exclude<keyof Agent, keyof AgentMetadataOnly>, never>> & {
        repositoryAssignmentVersion?: never;
      });
type Credentials = ReturnType<typeof createChannelCredentialsPanel>;
type SaveState = "idle" | "saving" | "uncertain";
type VersionControl = HTMLButtonElement | HTMLSelectElement;

interface EditorState {
  dirty: boolean;
  saving: boolean;
  outcomeUnknown: boolean;
  reloadRequired: boolean;
}

interface ConfigurationDraft {
  text: string;
  caret?: number;
  initialText: string;
  baseline: Pick<Configuration, "id" | "generation">;
  secretBindings?: SecretBindings;
  initialSecretBindings?: SecretBindings;
  outcomeUnknown?: boolean;
  reloadRequired?: boolean;
  carried?: boolean;
  reviewNote?: string;
}

type AuthenticationFields = ReturnType<ReturnType<typeof createHarnessAuthFields>["capture"]>;
interface AuthenticationDraft {
  fields: AuthenticationFields;
  originalFields: AuthenticationFields;
  baseline: Pick<Agent, "configurationId" | "harnessAuth" | "servicePrincipalId">;
  savedAuthentication: Agent | null;
  outcomeUnknown: boolean;
  // Why the saved source's grant is outstanding, once a grant attempt answered (finding 2259).
  grantProblem?: CredentialGrantProblem;
}

interface DirectCredentialsDraft {
  rows: DirectCredentialSourceRowDraft[];
  originalRows: DirectCredentialSourceRowDraft[];
  outcomeUnknown?: boolean;
}

interface DraftDetails {
  draft: true;
  snapshot: Configuration;
  values: OpenClawConfigurationDocument;
  executionMode: Agent["executionMode"];
  credentials: Credentials | null;
  channelSourcesNote: string;
  managedMode: { value: Text; action: HTMLButtonElement | null; control: HTMLElement | null };
  networkProxy: {
    value: Text;
    credential: Text;
    control: HTMLElement;
    refreshConfigurationSave?: () => void;
  };
  setAuthenticationPending(pending: boolean): void;
  setManagedGrantState(form: HTMLElement, state: "checking" | "missing" | "clear"): boolean;
  setAuthenticationUnsaved(unsaved: boolean): void;
  setDirectCredentialsUnsaved(unsaved: boolean): void;
  setDraftEditorState(state: Partial<EditorState>): void;
  setAuthenticationSaveState(state: SaveState): void;
  setDirectCredentialsSaveState(state: SaveState): void;
  setAuthenticationForm(form: HTMLElement): void;
  setDirectCredentialsForm(form: HTMLElement): void;
  setPluginEditorState(state: Partial<EditorState>): void;
}

interface VersionDetails {
  draft: false;
  snapshot: AgentRevision;
  values: AgentRevision["configuration"];
  executionMode: AgentRevision["harness"]["mode"];
}
type Details = DraftDetails | VersionDetails;
type DetailsResult = Details | { error: unknown } | undefined;
type DraftFocus = string | readonly string[] | null | undefined;
type DraftRefresh = { agent?: AgentRead | null; saved?: string; focus?: DraftFocus };

// A parked tab owns its exact DOM, unsaved-work registrations and navigation explanation.
interface MountedTab {
  id: string;
  reusable: boolean;
  loading: boolean;
  pending: number;
  // Pending `keepsTab` writes, which do not stop the tab from being parked (finding 2980).
  keeping: number;
  mutations: number;
  resumeDrafts?(): void;
  showBlock?(): void;
  refresh?(): void;
  servingChanged?(): void;
  applyOperate?(allowed: boolean | undefined): void;
  applyLogVisibility?(): void;
  nodes?: ChildNode[];
}

const refusedWriteStatuses: readonly (number | undefined)[] = [400, 403, 404, 409, 429];

// The pending write of each status that announceAfterShown is waiting to fill.
const pendingAnnouncements = new WeakMap<Element, { text: string; timer: number }>();

// Empties a status just inserted with `text` and writes it again once screen readers have seen
// it empty, so they announce it as a change. A timer, unlike a frame, also runs in a hidden tab.
// A newer call replaces the pending write, so the status is written once (finding 1976).
function announceAfterShown(status: Element, text: string) {
  clearTimeout(pendingAnnouncements.get(status)?.timer);
  status.textContent = "";
  const timer = setTimeout(() => {
    pendingAnnouncements.delete(status);
    status.textContent = pending.text;
  }, 100);
  const pending = { text, timer };
  pendingAnnouncements.set(status, pending);
}

// Sets a status's text, or, while announceAfterShown waits to fill it, the text it will write:
// writing now as well would make a screen reader speak it twice.
function setAnnouncedText(status: Element, text: string) {
  const pending = pendingAnnouncements.get(status);
  if (pending) {
    pending.text = text;
  } else {
    status.textContent = text;
  }
}

// Drops a status's pending write, for a status taken off the page.
function cancelAnnouncement(status: Element) {
  clearTimeout(pendingAnnouncements.get(status)?.timer);
  pendingAnnouncements.delete(status);
}

// A 503 the deploy request answered before admission: no version was created, so Deploy stays
// available. Create Agent treats the same codes the same way (finding 1638).
function deployRefusedBeforeAdmission(error: unknown) {
  return (
    requestFailure(error).code === "RUNTIME_CREDENTIALS_CLUSTER_RBAC" ||
    preAdmissionRefusal(error) !== undefined
  );
}

// The start of the API's named denial of a deploy without SandboxPolicy read on the Agent's
// network policy (finding 2151); the policy's ID follows.
const DEPLOY_SANDBOX_POLICY_READ_NEED = "Not authorized: this needs SandboxPolicy read on ";

function deployFailureText(cause: unknown, submitted: boolean) {
  const error = requestFailure(cause);
  if (error.code === "RUNTIME_CREDENTIALS_CLUSTER_RBAC") {
    return "Deployment refused: the cluster denied the control plane access to this Agent's connection credentials. Ask an operator to grant the control plane the Kubernetes RoleBindings this Namespace needs, then deploy again.";
  }
  const refusal = submitted ? preAdmissionRefusal(error) : undefined;
  if (refusal !== undefined) {
    return refusal;
  }
  if (error.status === 409 && error.code === "NAMESPACE_NOT_READY") {
    return NAMESPACE_NOT_READY_MESSAGE;
  }
  if (error.status !== 403 && error.status !== 409) {
    return rejectionMessage(cause, submitted);
  }
  // The page names the Agent's network policy in words, not by the ID the API gives (D801).
  if (namedDenial(cause)?.startsWith(DEPLOY_SANDBOX_POLICY_READ_NEED)) {
    return DEPLOY_SANDBOX_POLICY_READ_DENIED;
  }
  // A typed refusal is written for the caller: a 409 names the setting or state to fix, and a
  // 403 names the grant the caller's own request lacks (finding 2534) or the Agent's service
  // principal and a resource the caller was already authorized to operate. Showing it reveals
  // nothing the API did not already tell this caller (D94). Only an older API's generic denial
  // gets the console's guidance below.
  if (
    error.serverMessage !== undefined &&
    error.serverMessage !== GENERIC_DENIAL &&
    error.serverMessage !== GENERIC_CONFLICT
  ) {
    return error.serverMessage;
  }
  return error.status === 403
    ? `Deployment denied. Check Agent deploy permission and access to selected Credential Sources. First deployment also needs Agent read and operate permissions to create connection credentials. ${askAdministratorTo("check these grants")}`
    : "Deployment conflicts with the saved Agent state. Refresh this Agent to check for changed Configuration or missing connection credentials. If credentials are missing after an earlier version, ask an operator to restore them.";
}

// Embedded model Sources use the Agent grant checked or written by deployment admission.
function harnessCredentialGrantTarget(
  binding: HarnessAuthBinding | null | undefined,
  namespaceId: string,
  executionMode: AgentRead["executionMode"],
) {
  if (binding?.method === "credential_source") {
    return executionMode === "embedded"
      ? null
      : { kind: "credential_source" as const, namespaceId, id: binding.sourceId };
  }
  return null;
}

// The draft is the Agent's Configuration: an Agent reader without Configuration read is refused it.
const DRAFT_CONFIGURATION_NEED: AccessNeed = {
  task: "reading this Agent's draft Configuration",
  grant: "Configuration read",
};

const UNLISTED_VERSION_HEADING = "Version not found or not shared";

// Summary values longer than this many characters take a whole row of the grid.
const SUMMARY_WIDE_VALUE = 48;

function summary(
  values: OpenClawConfigurationDocument,
  details: [string, string | Node | null | undefined][],
  includeModel = true,
) {
  const primary = configuredModel(values);
  // A grid of label-over-value cells, a few to a row. A long value (many repositories) or a
  // document that opens in place (Harness settings) takes a whole row so it does not wrap in a
  // narrow cell.
  const list = element("dl", { className: "configuration-summary configuration-summary-grid" });
  const model: typeof details = includeModel
    ? [["Model", typeof primary === "string" ? primary : "Not specified"]]
    : [];
  const rows = [...model, ...details];
  for (const [name, value] of rows) {
    const wide =
      typeof value === "string"
        ? value.length > SUMMARY_WIDE_VALUE
        : value instanceof HTMLDetailsElement;
    list.append(
      element(
        "div",
        wide ? { className: "configuration-summary-wide" } : {},
        element("dt", {}, name),
        element("dd", {}, value ?? "None"),
      ),
    );
  }
  return list;
}

function nativeDocument(values: Readonly<Record<string, unknown>>, label: string) {
  return element(
    "details",
    { className: "native-document" },
    element("summary", {}, label),
    element("pre", { tabindex: "0" }, JSON.stringify(values, null, 2)),
  );
}

function harnessDocument(values: Readonly<Record<string, unknown>>, label: string) {
  const keys = Object.keys(values);
  if (!keys.length) {
    return "None";
  }
  const fields = keys.length === 1 ? keys[0] : `${keys.length} top-level keys`;
  return nativeDocument(values, `${label} (${fields})`);
}

// Managed mode also keeps the Gateway tool allowlist as deployed; with it off, Gateway
// administrators can widen it until the next managed deployment (finding 2690).
const GATEWAY_MANAGED_MODE_HINT =
  "Managed mode keeps the Gateway configuration, including its tool allowlist, as OCE deployed it, and blocks Gateway-local terminals and Gateway-hosted command jobs. With it off, Gateway administrators can change the configuration and widen the tool allowlist until a deployment with managed mode on restores it. Deploy a new version to apply a change.";
// Shown instead of the control to a caller who cannot change the setting (finding 2690).
const GATEWAY_MANAGED_MODE_ADMINISTRATOR_ONLY =
  "Only an Installation administrator can change Gateway managed mode.";
// The summary card's note, first deployment or redeploy alike, for a version this tab deployed
// that the caller cannot read (finding D755).
const DEPLOYED_VERSION_UNREADABLE = "You cannot read the version you deployed.";
// Sharing policy reads need Installation administration (spec 3.8).
const ACCESS_TAB_NEEDS_ADMINISTRATION =
  "The Access tab needs Installation administration, which your access does not include.";
// A draft the caller can read but neither change nor save (finding 2421).
const READ_ONLY_DRAFT_NOTICE =
  "Version draft · read-only with your access. The next deployment uses it as saved.";
const CHANNELS_ACCESS_UNCONFIRMED =
  "Could not check your edit access. Select Refresh to try again.";
const CHECKING_COMPUTE_CONFIGURATION =
  "Checking the Configuration with this Installation's Compute before deploying.";
const ENTRY_KEY_STEP = "Fix the plugin entry key";
const CODEX_PLUGIN_STEP = "Let the codex plugin run";
const TRUSTED_PROXY_STEP = "Fix the Gateway authentication";
const GATEWAY_PASSWORD_STEP = "Fix the gateway password";
// The settings that turn on browser chat for an existing Agent.
const BROWSER_CHAT_GUIDE =
  "https://github.com/openclaw/openclaw-enterprise/blob/main/docs/guides/deploy/native-admin.md#configure-each-agent";
// The Configuration step that names each OCC stored-row rule's refusal (configurationRefusal).
const STORED_RULE_STEPS: Readonly<Record<StoredConfigurationRule, string>> = {
  include: "Remove the $include setting",
  secretProviderDefaults: "Fix the secret provider alias",
  gatewayPassword: GATEWAY_PASSWORD_STEP,
  workspaceBootstrap: "Fix the workspace bootstrap setting",
  retiredSetting: "Remove the retired setting",
  openClawSandbox: "Turn off OpenClaw's sandbox",
  pluginEntryKey: ENTRY_KEY_STEP,
  providerKey: "Fix the model provider key",
  pluginPolicyList: "Fix the plugin allow or deny list",
};
const CONFIGURATION_READ_ONLY = CONFIGURATION_UPDATE_DENIED;
// A save's reread or its PATCH found a newer Configuration generation than the page's.
const CONFIGURATION_CHANGED =
  "The saved Configuration changed while you were editing. Reload this draft before saving.";
// The JSON editor stages missing Slack Source bindings beside the values and saves them together.
const CHANNEL_BINDING_CONSOLE_REMEDY =
  "Select a Credential Source for each missing Slack binding below, then save Configuration.";

// Longest wait for Deployment activity's first read before the sections below it show. On a
// slow link that read lands over a second after the page, and a failed version's banner then
// pushed the shown overview down (finding 1489).
export const FIRST_ACTIVITY_WAIT_MS = 2000;
// How often a Logs status poll may list the versions while the Agent runs with no version
// selected and nothing about it changed (finding 2988).
const NEWER_VERSION_REREAD_MS = 60_000;
// The badge tone of a recorded deployment outcome in the Agent summary; superseded and stopped
// records stay neutral.
const DEPLOYMENT_OUTCOME_TONES: Partial<Record<DeploymentOutcome, string>> = {
  queued: "info",
  running: "info",
  succeeded: "success",
  failed: "danger",
};

// Versions whose deployment this tab has read as failed, keyed by Agent path and version ID. The
// Versions list reads only the latest version's record, so an earlier failed version lost its
// mark once a newer version was deployed (finding 2383). A failed record is final, so the mark
// stays for as long as the console is open. Each listed version's outcome comes with the list,
// so a new page load marks earlier failed versions too (finding 2422); a version's own record
// panel and the latest version's record add marks as they are read (finding 2407).
const failedVersions = new Set<string>();
const failedVersionKey = (agentPath: string, revisionId: string) =>
  JSON.stringify([agentPath, revisionId]);
// Versions whose deployment a newer version or a Stop ended, keyed like failedVersions. They did
// not fail, but an unmarked one read as an ordinary historical version (r77 rows 21-22), so the
// Versions list and the version's notice name the outcome. Such an ending is final too.
type NeutralOutcome = NonNullable<ReturnType<typeof neutralDeploymentOutcome>>;
const neutralVersions = new Map<string, NeutralOutcome>();
// The record never names the newer version or says whether a runtime ran, so neither does the
// notice.
const NEUTRAL_VERSION_NOTICES: Record<NeutralOutcome, string> = {
  superseded:
    "Superseded version · read-only admitted snapshot. A newer version took over before its deployment finished.",
  stopped:
    "Stopped version · read-only admitted snapshot. The Agent was stopped before its deployment finished.",
};
// Version numbers accepted by this tab's Deploy, indexed by Agent path and revision ID.
// The API accepted each, so a deployer who cannot read one is told it exists and was accepted,
// not that a link may name a version that does not exist (finding D751).
const deployedVersions = new Map<string, Map<string, number>>();

// A recovery link opens a version tab far below the banner it sits in. Only the URL changed and
// the page stayed at the top, so the link looked dead (finding 1586). The page the link opens,
// switched in place, rebuilt or restored for Back, brings that tab into view and focuses it.
type VersionDetailTarget = { deploy?: boolean; edit?: boolean };

// Keyed by Namespace and target, so only the page the link names takes it, and by console load,
// so a load the link did not start (Back before it landed, a later visit) never takes it.
let linkedVersionView: {
  key: string;
  load: number;
  repositoryReview?: RepositoryReview;
  open?: VersionDetailTarget | undefined;
  resumeConfiguration?: boolean;
} | null = null;
let consoleLoads = 0;

type RepositoryReview = { version: number; grants: readonly RepositoryNetworkGrant[] };

function repositoryPolicyFrom(value: unknown, namespaceId: string, agentId: string) {
  const policy = responseFields(responseFields(value).policy);
  const { version, repositoryNetworkPolicy } = policy;
  if (
    policy.namespaceId === namespaceId &&
    policy.agentId === agentId &&
    typeof version === "number" &&
    Number.isSafeInteger(version) &&
    version >= 1
  ) {
    return { version, grants: repositoryNetworkPolicy };
  }
}

export function repositoryReviewFrom(
  value: unknown,
  namespaceId: string,
  agentId: string,
): RepositoryReview | undefined {
  const policy = repositoryPolicyFrom(value, namespaceId, agentId);
  if (policy && readableRepositoryGrants(policy.grants)) {
    return { version: policy.version, grants: policy.grants };
  }
}

export function reviewRepositoryDraft(
  namespaceId: string,
  agentId: string,
  repositoryReview: RepositoryReview,
) {
  const target = `agents/${encodeURIComponent(agentId)}?revision=draft&tab=configuration&reviewRepositories=1`;
  linkedVersionView = {
    repositoryReview,
    key: JSON.stringify([namespaceId, target]),
    load: consoleLoads + 1,
    open: { deploy: true },
  };
  return target;
}

/** The console starts a page load (navigation, Back, refocus): earlier link requests lapse. */
export function noteConsoleLoad() {
  consoleLoads += 1;
  if (linkedVersionView?.load !== consoleLoads) {
    linkedVersionView = null;
  }
}

/** Consume the navigation request only on the page it names. */
function takeLinkedVersionView(key: string) {
  const linked = linkedVersionView?.key === key ? linkedVersionView : null;
  if (linked) {
    linkedVersionView = null;
  }
  return linked;
}

export function matchesAgentIdentity(
  value: unknown,
  agentId: string,
  namespaceId: string | null,
): boolean {
  const { id, namespaceId: actualNamespaceId, configurationId } = responseFields(value);
  return id === agentId && actualNamespaceId === namespaceId && Boolean(configurationId);
}

export async function renderAgentDetail(
  context: DetailContext,
  {
    agent: preloadedAgent,
    confirmPermissions = false,
    retryDeniedReads = false,
  }: {
    agent?: AgentRead | null;
    confirmPermissions?: boolean;
    retryDeniedReads?: boolean;
  } = {},
): Promise<AgentRead | null> {
  const { view, namespaceId, agentId, request, url } = context;
  const path = `${namespacePath(namespaceId)}/agents/${encodeURIComponent(agentId)}`;
  // Saving the authentication source replaces it with the saved Agent (finding 1445).
  let agent = agentForPage(preloadedAgent ?? (await request(path)));
  if (!context.isCurrent()) {
    return null;
  }
  // The controller validates the response shape. Bind its identity to this page before using
  // a read as write preflight or a write response as confirmation. A metadata-only Agent or
  // revision is still readable; its saved configuration and editing controls remain unavailable.
  function agentForPage(value: unknown): PageAgent {
    if (!matchesAgentIdentity(value, agentId, namespaceId)) {
      throw new Error("The response did not identify this Agent. Reload to check its saved state.");
    }
    return value as AgentRead;
  }
  const readAgent = (source: Pick<DetailContext, "request"> = context) =>
    source.request(path).then(agentForPage);

  const configurationPath = (id: string) =>
    `${namespacePath(namespaceId)}/configurations/${encodeURIComponent(id)}`;
  function identifiedConfiguration(value: unknown, id: string): Configuration | null {
    const result = value as Configuration | null;
    return result?.id === id &&
      result.namespaceId === namespaceId &&
      Number.isSafeInteger(result.generation)
      ? result
      : null;
  }

  function requireConfiguration(result: Configuration | null) {
    if (!result) {
      throw new Error(
        "The response did not identify this Configuration. Reload to check its saved state.",
      );
    }
    return result;
  }

  // A preflight or superseded Reload can discover a newer binding. Keep the displayed
  // draft for conflict recovery, but stop naming its Sources immediately.
  function observeUnshownDraft(configuration: Configuration) {
    const displayed = displayedDraft();
    if (displayed && configuration.generation < displayed.generation) {
      return;
    }
    const previous = bindingCheck.reason;
    bindingCheck.observe(configuration, "preflight");
    if (bindingCheck.reason !== previous) {
      refreshDeploymentGuidance();
      applyDraftAccess();
    }
  }

  async function readPreflight(id: string) {
    const result = identifiedConfiguration(await request(configurationPath(id)), id);
    if (result && id === agent.configurationId && context.isCurrent() && !deleting) {
      observeUnshownDraft(result);
    }
    return result;
  }

  // Inline Credentials carries choices across an identity mismatch. The other editors
  // report the failed identity check before comparing generations.
  const readConfiguration = (id: string) => readPreflight(id).then(requireConfiguration);

  async function saveConfigurationEdit(
    previous: Configuration,
    values: Readonly<Record<string, unknown>>,
    secretBindings?: Configuration["secretBindings"],
  ) {
    // Compare the values JSON can transmit, including -0 serialized as 0.
    const submittedValues: unknown = JSON.parse(JSON.stringify(values));
    const result = await request(configurationPath(previous.id), {
      method: "PATCH",
      expectedStatus: 200,
      body: {
        values: submittedValues,
        expectedGeneration: previous.generation,
        ...(secretBindings === undefined ? {} : { secretBindings }),
      },
    });
    const saved = requireConfiguration(identifiedConfiguration(result, previous.id));
    if (
      saved.generation <= previous.generation ||
      !sameValue(saved.values, submittedValues) ||
      !sameValue(saved.secretBindings ?? {}, secretBindings ?? previous.secretBindings ?? {})
    ) {
      throw new Error(
        "The response did not confirm the saved Configuration. Reload to check its values.",
      );
    }
    if (context.isCurrent() && !deleting) {
      bindingCheck.observe(saved, "save");
    }
  }

  function revisionForPage(value: unknown, id?: string): AgentRevisionRead {
    const revision = value as AgentRevisionRead | null;
    if (
      !revision?.id ||
      (id !== undefined && revision.id !== id) ||
      revision.namespaceId !== namespaceId ||
      revision.agentId !== agentId
    ) {
      throw new Error(
        "The response did not identify a version of this Agent. Reload to check the deployment.",
      );
    }
    return revision;
  }

  function revisionsForPage(page: RevisionPage, { recordOutcomes = true } = {}): RevisionPage {
    if (
      page.revisions.some((item) => item.agentId !== agentId || item.namespaceId !== namespaceId)
    ) {
      throw new Error(
        "The version history did not identify this Agent. Refresh to check it again.",
      );
    }
    if (!recordOutcomes) {
      return page;
    }
    for (const item of page.revisions) {
      // A version that a newer one or a Stop ended is listed as failed too, with the code that
      // says so; it is marked with that outcome, not as failed (finding 2422).
      if (item.deploymentStatus !== "failed") {
        continue;
      }
      const neutral = neutralDeploymentOutcome({
        status: item.deploymentStatus,
        error: item.deploymentErrorCode === null ? null : { code: item.deploymentErrorCode },
      });
      if (neutral) {
        neutralVersions.set(failedVersionKey(path, item.id), neutral);
      } else {
        failedVersions.add(failedVersionKey(path, item.id));
      }
    }
    return page;
  }

  async function readPermissions(validateSummary = false): Promise<Permissions> {
    const answer = await request(`${path}/permissions`, { expectedStatus: 200 });
    if (validateSummary && !isAgentPermissionSummary(answer)) {
      throw new Error("Invalid Agent permission response");
    }
    return answer as Permissions;
  }
  context.setTitle(agent.name);
  // Ordinary navigation keeps each control's missing-summary behavior. A replacement after
  // refocus starts with restricted controls unless this view's permission read confirms them.
  let callerPermissions: Permissions | null = null;
  const confirmedPermissions = () =>
    callerPermissions === unconfirmedPermissions ? null : callerPermissions;
  let callerPermissionsSettled = false;
  let foregroundPermissionGeneration = 0;
  let pendingForegroundPermissionScope: (() => boolean) | undefined;
  let viewedSnapshot: Snapshot | null = null;
  const selected = url.searchParams.get("revision") ?? agent.activeRevisionId ?? "draft";
  // Refocus can discover new defaults without rebuilding the draft or its parked Plugins tab.
  // A managed mode or proxy save can replace agent without updating those controls.
  let draftApprovers = agent.pluginApprovers;
  let pluginApproversStale = false;
  let permissionsRereads = 0;
  const displayedDraft = () =>
    viewedSnapshot && !("revision" in viewedSnapshot) ? viewedSnapshot : undefined;

  const bindingCheck = trackSavedBindings(
    context.drafts,
    selected === "draft" ? agent.configurationId : undefined,
  );
  const openingTarget = bindingCheck.begin();
  const openingIsCurrent = () => bindingCheck.current(openingTarget, permissionsRereads === 0);
  const applyOpeningAnswer = () =>
    bindingCheck.answer(displayedDraft(), confirmedPermissions(), openingIsCurrent());
  // Interim refusals can restrict saves, but only a current answer may discard an edit.
  let interimPermissions = false;

  const callerPermissionsRead: Promise<Permissions | null> = readPermissions(
    confirmPermissions || Boolean(bindingCheck.reason),
  )
    .catch(() => (confirmPermissions ? unconfirmedPermissions : null))
    .then((permissions) => {
      if (foregroundPermissionGeneration !== 0) {
        return latestPermissionsRead;
      }
      if (context.isCurrent() && appliedReread === 0) {
        callerPermissions = permissions;
        interimPermissions = !openingIsCurrent();
      }
      return callerPermissions;
    })
    .finally(() => {
      callerPermissionsSettled = true;
      if (context.isCurrent()) {
        applyOpeningAnswer();
      }
    });
  // Agent-side saves (plugins, authentication source, repository access) are Agent updates;
  // Configuration saves need Configuration update, its own bit (findings 1530, 2421). A draft
  // refresh reads the answer again, so a grant applies without a page Refresh (finding 1538).
  // The note names a Harness authentication ServiceAccount's read when the Agent uses one.
  let agentSaveRead = callerPermissionsRead;
  // A changed binding has its own immediate explanation, even if an earlier read is still open.
  const agentSaveReady = () => (bindingCheck.reason ? Promise.resolve(null) : agentSaveRead);
  // The newest reread whose answer the page shows: the summary and every control that follows it.
  let appliedReread = 0;
  // The newest permission read. Logs compares a remembered status denial with it, so an
  // operate grant read since the page was built applies (finding 1579).
  let latestPermissionsRead = callerPermissionsRead;
  if (confirmPermissions) {
    await callerPermissionsRead;
    if (!context.isCurrent()) {
      return null;
    }
  }
  function retireSaveRead(error: unknown, receipt: string) {
    const { requestId } = requestFailure(error);
    context.onProtectedReadDenied(
      error,
      element(
        "section",
        { className: "agent-card" },
        element("p", { role: "alert", className: "status", "data-tone": "danger" }, receipt),
        ...(requestId ? [element("p", { className: "hint" }, requestIdText(requestId))] : []),
      ),
    );
  }

  let permissionsReadSettled = false;
  void callerPermissionsRead.then(() => {
    if (latestPermissionsRead === callerPermissionsRead) {
      permissionsReadSettled = true;
    }
  });
  // A caller who may neither update the Agent nor its Configuration reads the draft; the page
  // says so instead of addressing an editor (finding 2421). An unknown answer keeps the editor.
  // The Configuration editor can replace or remove a denied Source before saving.
  const configurationReadOnly = () =>
    callerPermissions?.configurationUpdate === false ||
    callerPermissions?.configurationRead === false;
  const viewedBindings = () =>
    viewedSnapshot && "secretBindings" in viewedSnapshot
      ? viewedSnapshot.secretBindings
      : undefined;
  const deniedBindingKeys = (): readonly string[] => {
    const keys = callerPermissions?.configurationSecretsOperateDeniedBindings;
    return !bindingCheck.reason && Array.isArray(keys) ? keys : [];
  };
  const deniedConfigurationSourceIds = () =>
    deniedSourceIds(viewedBindings(), deniedBindingKeys(), namespaceId);
  // The restrictive fallback cannot identify a missing grant during a binding check.
  const knownPermissions = () => (bindingCheck.reason ? confirmedPermissions() : callerPermissions);
  const agentSaveAccess = () =>
    agentBindingAccess(
      knownPermissions(),
      agent,
      bindingCheck.reason,
      interimPermissions || callerPermissions === unconfirmedPermissions,
      deniedConfigurationSourceIds(),
    );
  const canUpdateAgent = (access = agentSaveAccess()) =>
    callerPermissions?.update === true && !access.reason;
  const channelsAccessUnconfirmed = () =>
    selected === "draft" &&
    selectedTab === "channels" &&
    callerPermissions === unconfirmedPermissions;
  function channelAccess(values?: Record<string, unknown>) {
    if (!values && channelsAccessUnconfirmed() && !bindingCheck.reason) {
      return { replace: null, reason: CHANNELS_ACCESS_UNCONFIRMED };
    }
    return channelBindingAccess(knownPermissions(), bindingCheck.reason, viewedBindings(), values);
  }
  // Agent-side saves (plugins, authentication source, repository access) would be refused: the
  // answer denies Agent update or a grant each Agent update also checks (finding 2441).
  const agentReadOnly = () => {
    const { reason, temporary } = agentSaveAccess();
    return reason !== undefined && !temporary;
  };
  const draftReadOnly = () => agentReadOnly() && configurationReadOnly();
  // Use confirmed grants for presentation. The fallback permission record gates writes
  // during a failed check while the editor retains its draft and recovery controls.
  const limitedAccess = () =>
    callerPermissions !== unconfirmedPermissions &&
    callerPermissions?.update === false &&
    callerPermissions.configurationUpdate === false &&
    callerPermissions.deploy === false;
  const runtimeOnly = () => limitedAccess() && callerPermissions?.readLogs === false;
  const draftAvailable = () =>
    callerPermissionsSettled &&
    callerPermissions?.configurationRead !== false &&
    !context.deniedReads?.has(draftPath) &&
    !(callerPermissions?.deploy === false && draftReadOnly());
  function draftLandingTab() {
    return configurationReadOnly() && !agentReadOnly() ? "plugins" : "configuration";
  }
  // Draft views that follow Configuration update. Nothing waits for an answer: a view drawn
  // before the first answer, or before a reread that changes the bit, is redrawn when it lands.
  // Each view redraws only while shown and only when its access differs from the answer's.
  const configurationAccessViews = new Set<() => void>();
  function followConfigurationAccess(rerender: () => void) {
    configurationAccessViews.add(rerender);
  }
  function redrawConfigurationAccessViews() {
    for (const rerender of configurationAccessViews) {
      rerender();
    }
  }
  // Keep the editor mounted while its permission explanation changes. An ordinary opening
  // still waits for the first answer before requesting Agent-only resources.
  function followAgentSaveAccess(
    tab: DetailContext,
    apply: (access: ReturnType<typeof agentSaveAccess>, missedRestriction: boolean) => void,
  ) {
    // A parked editor may miss both a denial and a later grant. Refresh its choices on
    // return without applying a stale refusal that could discard the reader's draft.
    let restrictedWhileAway = false;
    const update = () => {
      if (!bindingCheck.reason && !callerPermissionsSettled && appliedReread === 0) {
        return;
      }
      if (!tab.isCurrent()) {
        restrictedWhileAway ||= Boolean(agentSaveAccess().reason);
        return;
      }
      const missedRestriction = restrictedWhileAway;
      restrictedWhileAway = false;
      apply(agentSaveAccess(), missedRestriction);
    };
    // A tab rebuilt during a reread must still respect the last known refusal.
    if (appliedReread < permissionsRereads && agentSaveAccess().reason) {
      update();
    }
    void agentSaveReady().then(update);
    followConfigurationAccess(update);
  }
  // Applies the newest permission answer to the draft's labels and views (findings 2421, 2432).
  function applyDraftAccess() {
    updateDetailAccess();
    labelDraftEntry();
    renderVersionNotice();
    activeCredentials?.applyAccess();
    // Credentials updates both Agent forms in place while Reload waits for repository policy.
    // Other editors redraw after the refresh rebuilds the tab.
    if (refreshingDraft === null || selectedTab === "credentials") {
      redrawConfigurationAccessViews();
    }
    refreshDeployControls();
  }
  let deleting = agent.status === "deleting";
  let currentRevisionId = agent.activeRevisionId;
  // The Agent as last read; Stop and finished deployments update it in place.
  let currentAgent = agent;
  let currentRuntimeState = agent.desiredRuntimeState;
  // A failed overview keeps the last accepted Agent selection but cannot confirm it.
  let agentRereadFailed = false;
  // A newer Agent update or failed check fences off earlier serving reads.
  let agentUpdates = 0;
  // Foreground reads record their start on the same document clock.
  let agentUpdatedAt = Number.NEGATIVE_INFINITY;
  let visibleRevisions: Revision[] = [];
  // True once the readable version list loaded; until then nothing counts as hidden.
  let visibleRevisionsLoaded = false;
  const tab = url.searchParams.get("tab");
  let configureRepositories =
    tab === "repositories" && url.searchParams.get("repositoryAccess") === "1";
  const isDedicatedCodex = (values: OpenClawConfigurationDocument) =>
    agent.executionMode === "dedicated" && configuredHarnessId(values) === "codex";
  const hasRepositoryPermissions = (values: OpenClawConfigurationDocument) =>
    isDedicatedCodex(values) &&
    !agent.repositoryAccess?.githubInstallationId &&
    repositorySelections(agent.repositoryAccess).some(
      ({ profile }) => profile === "github-repository",
    );
  // Sharing policy reads need Installation administration and a denial is audited, so the
  // Access tab is left out (not disabled) when the session probe already showed that access is
  // missing (spec 3.8). It is about the whole Agent, so every version's strip has it, last.
  const sharingTab = context.installationAdmin !== false;
  const tabLabels: [string, string][] = [
    ["configuration", "Configuration"],
    ["plugins", "Plugins"],
    ["channels", "Channels"],
  ];
  if (selected === "draft") {
    tabLabels.push(["repositories", "Repositories"], ["credentials", "Credentials"]);
  }
  tabLabels.push(
    ["workspace", "Workspace files"],
    ["automations", "Automations"],
    ["policy", "Policy denials"],
  );
  tabLabels.push(["deployment", "Deployment"]);
  if (selected !== "draft") {
    tabLabels.push(["logs", "Logs"]);
  }
  if (sharingTab) {
    tabLabels.push(["access", "Access"]);
  }
  const tabsForSelection = new Set(tabLabels.map(([id]) => id));
  let selectedTab = tab && tabsForSelection.has(tab) ? tab : "configuration";
  let selectedSnapshotDenied = false;
  // A link to a tab this version or this reader does not have shows Configuration and says why,
  // naming the tab (finding 2552).
  // An empty `tab=` is no tab: it shows Configuration without a note.
  function unavailableTabNotice(requested: string | null) {
    if (!requested || tabsForSelection.has(requested)) {
      return "";
    }
    const reason =
      requested === "access"
        ? ACCESS_TAB_NEEDS_ADMINISTRATION
        : requested === "repositories" || requested === "credentials"
          ? `The ${requested === "credentials" ? "Credentials" : "Repositories"} tab is on the version draft only.`
          : requested === "logs"
            ? "The Logs tab is on deployed versions only."
            : `This Agent has no “${requested.slice(0, 40)}” tab.`;
    return `${reason} Showing Configuration.`;
  }
  const tabNotice = statusBlock("info", null, null, [], {
    className: "agent-tab-notice",
    role: "status",
  });
  function showTabNotice(text: string) {
    if (text === "") {
      cancelAnnouncement(tabNotice);
      tabNotice.textContent = "";
    } else {
      setAnnouncedText(tabNotice, text);
    }
    tabNotice.hidden = text === "";
  }
  showTabNotice(unavailableTabNotice(tab));
  // Set when a read the page had the grant for is refused: the caller's access changed, so tab
  // changes read the page again instead of showing tabs built from earlier reads (findings 2550,
  // 2568).
  let accessChanged = false;
  // Reads that succeeded on this page. A later refusal of one is a revocation (finding 2568).
  const allowedReads = new Set<string>([path]);
  // Whether refusing this read means the caller's access changed: the same read succeeded on this
  // page, or it needs only Agent read, which the page's own Agent read used. A read whose grant
  // the page never had (a Namespace's Secrets for an Agent reader, say) changes nothing. Runtime
  // status and log reads are left to Logs, which weighs a refusal against the permission answer.
  const readHadGrant = (readPath: string) =>
    !readPath.startsWith(`${path}/deployments/`) &&
    (allowedReads.has(readPath) ||
      readPath.startsWith(`${path}/workspace/files/`) ||
      readPath === `${path}/driver-configurations`);
  let deployInFlight = false;
  // The draft holds below are declared before a deleting Agent's early return: ← Agents and the
  // reload check read them on that page too (finding 2125).
  let draftEditorNavigationBlock: string | null = null;
  let networkProxyNavigationBlock: string | null = null;
  let networkProxySaving = false;
  // Whether a draft editor's write is in flight (its block names the save to wait for).
  let draftEditorSaving = false;
  // Only the current refresh may release tab and version navigation.
  let refreshingDraft: symbol | null = null;
  // A share or binding removal in flight. Its writes belong to this page, so other versions and
  // pages wait for it (finding 2108); tabs do not, since the panel stays with the page.
  let sharingWrite = false;
  let automationWrite = false;
  let authenticationSaveState: SaveState = "idle";
  let directCredentialsSaveState: SaveState = "idle";
  let activeCredentials: Credentials | null = null;
  // Immutable revisions cached by ID so active-deployment credentials never read mutable draft state.
  const activeRevisionsById = new Map<string, AgentRevisionRead>();
  // Channel Source choices that Reload draft carries into the rebuilt panel (finding 1512). The
  // draft store keeps them too, for the page a failed reread reloads (finding 1525).
  let carriedChannelSources: CarriedChannelSources | null = null;
  // Keep the review requirement through draft tab changes and reloads. Never put
  // grants in the URL. A reload must read them again with current permissions.
  const reviewRequested = url.searchParams.has("reviewRepositories");
  let reviewRepositories = reviewRequested;
  const target = (revision = selected, tab = selectedTab) =>
    `agents/${agentId}?revision=${encodeURIComponent(revision)}&tab=${tab}${reviewRequested && revision === "draft" ? "&reviewRepositories=1" : ""}`;
  const linkedKey = (revision = selected, tab = selectedTab) =>
    JSON.stringify([namespaceId, target(revision, tab)]);
  // The entry point decides where to focus. Returning from a saved version to edit the
  // draft has the same insertion point whether the reader uses a button, picker, or link.
  function navigateVersion(
    revision: string,
    tab: string,
    open?: VersionDetailTarget,
    destination = target(revision, tab),
  ) {
    const resumeConfiguration =
      selected !== "draft" && revision === "draft" && tab === "configuration" && !open?.deploy;
    if (open || resumeConfiguration) {
      linkedVersionView = {
        key: linkedKey(revision, tab),
        load: consoleLoads + 1,
        open,
        resumeConfiguration,
      };
    }
    context.navigate(destination);
  }
  // A link to one of this Agent's version tabs that brings the tab into view once it opens.
  // With `deploy`, a draft link brings that draft's Deploy new version into view instead.
  function versionLink(
    label: string,
    revision: string,
    tab: string,
    { deploy = false, permissions = false } = {},
  ) {
    const destination = target(revision, tab) + (permissions ? "&repositoryAccess=1" : "");
    const node = element("a", { href: context.pageUrl(destination) }, label);
    node.addEventListener("click", (event) => {
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      event.preventDefault();
      if (revision === selected && tab === selectedTab) {
        // Already open below: rebuilding it would only discard the reader's edits.
        openVersionDetail({ animate: true, deploy });
        return;
      }
      // A link to another version must not add a history entry if sharing keeps this one open.
      if (sharingWrite && revision !== selected) {
        showLeaveBlock();
        return;
      }
      if (draftEditorBlocksNavigation()) {
        // Show the refusal at the editor without adding a visit the reader never made.
        showLeaveBlock();
        openVersionDetail({ animate: true });
        return;
      }
      navigateVersion(revision, tab, { deploy }, destination);
    });
    return node;
  }
  const change = (revision: string, tab: string) => {
    if (draftEditorBlocksNavigation() || (sharingWrite && revision !== selected)) {
      showLeaveBlock();
      return;
    }
    navigateVersion(revision, tab);
  };
  const headerNewVersion =
    selected !== "draft"
      ? button("Open draft", () => change("draft", draftLandingTab()), {
          size: "sm",
          hidden: true,
        })
      : null;
  // Open draft sits in the page header beside Refresh; the shell's
  // ← Agents and Namespace selector ask refuseLeave before they leave.
  const headerActions = element("div", { className: "agent-toolbar-actions" }, headerNewVersion);
  context.setPageActions?.(headerActions);
  // The note that holds the tabs also holds ← Agents and the Namespace selector (finding 1902).
  // Refresh rebuilds the page, so only a share in flight holds it.
  const refuseLeave: LeaveGuard = ({ pendingOnly, refresh, focusFeedback } = {}) => {
    if (
      !sharingWrite &&
      !automationWrite &&
      (refresh || !(pendingOnly ? draftWriteInFlight() : draftEditorBlocksNavigation()))
    ) {
      return false;
    }
    showLeaveBlock(focusFeedback);
    return true;
  };
  context.setLeaveGuard?.(refuseLeave);
  // The writes that hold Back and the sidebar make a reload or tab close ask first too. A draft
  // reread does not: a reload would lose nothing (finding 1938).
  context.setWriteInFlight?.(
    () => sharingWrite || automationWrite || Boolean(draftWriteInFlight({ rereads: false })),
  );
  const currentVersionValue = element("strong", { className: "stat-value" });
  const currentVersionNote = element("p", { className: "stat-help" });
  // The summary's loading text follows the 250 ms rule: a read that settles sooner never shows
  // it, and the version number shows at once (finding 1438).
  function setDelayedText(node: HTMLElement, prefix: string, loading: string) {
    if (node.textContent !== prefix + loading || !node.querySelector(".delayed-status")) {
      node.replaceChildren(prefix, element("span", { className: "delayed-status" }, loading));
    }
  }
  const latestDeploymentValue = element("strong", { className: "stat-value" });
  // The note keeps its line while empty (console.css) when the page shows before the outcome,
  // so the loading text giving way to it moves nothing below (finding 2163); see showDetail.
  const latestDeploymentNote = element("p", { className: "stat-help stat-help-line" });
  setDelayedText(latestDeploymentValue, "", "Loading…");
  setDelayedText(latestDeploymentNote, "", "Reading deployment history.");
  // A recorded outcome is the version and a status badge (spec 3.5). The separator stays in the
  // text for screen readers and text matching ("v7 · Failed"); the badge's gap shows it.
  function setDeploymentOutcome(revision: Revision, label: string | null, tone?: string) {
    const href = context.pageUrl(target(revision.id, "deployment"));
    const link = latestDeploymentValue.querySelector(":scope > a");
    const badge = latestDeploymentValue.querySelector<HTMLElement>(":scope > .badge");
    if (badge && link?.getAttribute("href") === href) {
      // Keep the version link mounted so a status update does not take away keyboard focus.
      if (badge.dataset.tone !== tone) {
        if (tone) {
          badge.dataset.tone = tone;
        } else {
          delete badge.dataset.tone;
        }
      }
      if (label === null) {
        setDelayedText(badge, "", "Loading…");
      } else {
        setText(badge, label);
      }
      return;
    }
    if (label === null) {
      setDelayedText(latestDeploymentValue, `v${revision.revision} · `, "Loading…");
      return;
    }
    latestDeploymentValue.replaceChildren(
      versionLink(`v${revision.revision}`, revision.id, "deployment"),
      element("span", { className: "visually-hidden" }, " · "),
      element("span", { className: "badge", ...(tone ? { "data-tone": tone } : {}) }, label),
    );
  }
  const liveServingBadge = element("span", { className: "badge" }, "Not verified");
  const liveServingValue = element("strong", { className: "stat-value" }, liveServingBadge);
  const liveServingNote = element("p", { className: "stat-help" });
  // A failed deployment that probably left nothing serving (see renderLatestDeployment).
  let mayBeOfflineAfterFailure = false;
  // A failed replacement can stop the Sandbox without changing the selected version.
  let failedReplacementId: string | undefined;
  // Nothing restarts a lost Sandbox, so Live serving names the next step when it observes loss.
  let harnessRead: { revisionId: string; status: AgentHarnessStatusRead | null } | null = null;
  // The current version the read in flight or answered is for, or null when none is wanted.
  let harnessRequested: string | null = null;
  let harnessAbort: AbortController | undefined;
  let harnessGeneration = 0;
  let servingProjectionPending = false;
  // Only a running Agent's dedicated current version has a Sandbox to read. The version's own
  // mode decides once the version list shows it; the Agent's saved mode can differ from it.
  // The note line is reserved from the first paint (console.css), so the answer moves nothing.
  const harnessExpected = () =>
    !deleting &&
    !servingProjectionPending &&
    currentRuntimeState === "running" &&
    Boolean(currentRevisionId) &&
    (visibleRevisions.find((revision) => revision.id === currentRevisionId)?.harness?.mode ??
      currentAgent.executionMode) === "dedicated";
  function syncHarnessRead(refresh?: ForegroundAgentRecheck | "replacement-failed") {
    const wanted = harnessExpected() ? (currentRevisionId ?? null) : null;
    if (wanted === harnessRequested && (wanted === null || !refresh)) {
      return;
    }
    const recheck = refresh === "replacement-failed" ? undefined : refresh;
    // A replacement failure supersedes the displayed answer, but an in-flight foreground
    // read of the same version must still be able to report a refusal to admission.
    if (wanted !== harnessRequested || recheck) {
      harnessAbort?.abort();
      harnessAbort = undefined;
    }
    harnessRequested = wanted;
    // Keep the loss warning and recovery step visible while rechecking the same version.
    const previous = harnessRead?.status;
    if (
      previous?.status !== "observed" ||
      previous.revisionId !== wanted ||
      previous.harness?.state !== "lost"
    ) {
      harnessRead = null;
    }
    if (wanted === null) {
      return;
    }
    const abort = harnessAbort ?? new AbortController();
    harnessAbort = abort;
    const generation = ++harnessGeneration;
    const isCurrent = () =>
      harnessAbort === abort &&
      wanted === currentRevisionId &&
      harnessExpected() &&
      context.isCurrent() &&
      (recheck?.isCurrent() ?? true);
    const finish = (status: AgentHarnessStatusRead | null) => {
      if (generation === harnessGeneration) {
        harnessRead = { revisionId: wanted, status };
        renderLiveServing();
      }
    };
    if (recheck) {
      renderLiveServing();
    }
    return request(`${path}/harness-status`, { signal: abort.signal }).then(
      (answer) => {
        if (isCurrent()) {
          const status = answer as AgentHarnessStatusRead | null;
          // Activation can happen after the Agent read and before OCC looks up the Sandbox.
          finish(status?.status === "observed" && status.revisionId !== wanted ? null : status);
        }
      },
      (error: unknown) => {
        if (isCurrent()) {
          const { status } = requestFailure(error);
          if (recheck && (status === 401 || status === 403 || status === 404)) {
            throw error;
          }
          finish(null);
        }
      },
    );
  }
  function enterDeletionView(options?: { focus?: boolean }) {
    harnessAbort?.abort();
    showDeleting(options);
  }

  function renderLiveServing() {
    syncHarnessRead();
    const expected = harnessExpected();
    const answer = harnessRead?.revisionId === currentRevisionId ? harnessRead : null;
    const harness =
      answer?.status?.status === "observed" && answer.status.revisionId === currentRevisionId
        ? answer.status.harness
        : undefined;
    const lost = expected && harness?.state === "lost";
    // With no current version nothing serves, so there is nothing to verify (finding 2403): a
    // failed first deployment said "Not verified" here. A requested stop stays unverified: the
    // page does not show when shutdown completes.
    const nothingRunning =
      !deleting &&
      !agentRereadFailed &&
      !currentRevisionId &&
      !(
        currentRuntimeState === "stopped" &&
        (!visibleRevisionsLoaded || visibleRevisions.length > 0)
      );
    const badge = liveServingBadge;
    setText(
      badge,
      lost
        ? "Sandbox lost"
        : mayBeOfflineAfterFailure
          ? "May be offline"
          : nothingRunning
            ? "Not running"
            : "Not verified",
    );
    const tone = lost ? "danger" : mayBeOfflineAfterFailure ? "warning" : undefined;
    if (tone === undefined) {
      if (badge.dataset.tone) {
        delete badge.dataset.tone;
      }
    } else if (badge.dataset.tone !== tone) {
      badge.dataset.tone = tone;
    }
    liveServingNote.classList.toggle("stat-help-line", expected);
    // Nothing sends a running version a request to verify it, so "Not verified" says why
    // (finding 2367); a Sandbox note takes its place.
    const unchecked =
      tone === undefined && !deleting && currentRuntimeState === "running" && currentRevisionId
        ? "OpenClaw Enterprise sends no test request."
        : "";
    if (!expected) {
      setText(liveServingNote, unchecked);
    } else if (answer === null) {
      setDelayedText(liveServingNote, "", "Checking Sandbox…");
    } else if (lost) {
      // OCC does not restart a lost Sandbox. The notes stay short enough for one line in the
      // narrowest column (beside the sidebar), so the reserved line never grows.
      setText(liveServingNote, "Deploy a new version.");
    } else if (answer.status === null || harness?.state === "unknown") {
      setText(liveServingNote, "Sandbox status unknown.");
    } else if (harness?.code === "HARNESS_RESTARTING") {
      setText(liveServingNote, "Harness restarting.");
    } else if (harness?.state === "running") {
      setText(liveServingNote, "Sandbox running.");
    } else if (harness?.state === "starting") {
      setText(liveServingNote, "Sandbox starting.");
    } else {
      // The Sandbox Driver keeps no record of this Sandbox.
      setText(liveServingNote, unchecked);
    }
  }
  function setLiveServing(mayBeOffline: boolean) {
    mayBeOfflineAfterFailure = mayBeOffline;
    renderLiveServing();
  }
  // A requested stop belongs in the summary, not only in the Stop row at the bottom (finding
  // 1899). It is attached only once the Agent has a version: an Agent is created stopped.
  const runtimeNote = element("p", { className: "stat-help" });
  const stat = (label: string | Text, ...children: HTMLElement[]) =>
    element(
      "div",
      { className: "stat" },
      element("span", { className: "overview-fact-label stat-label" }, label),
      ...children,
    );
  const selectionFactLabel = document.createTextNode(selectionLabel());
  const selectedVersionFact = stat(selectionFactLabel, currentVersionValue, currentVersionNote);
  const latestDeploymentFact = stat(
    "Latest visible deployment",
    latestDeploymentValue,
    latestDeploymentNote,
  );
  const runtimeFact = stat(
    "Runtime",
    element("strong", { className: "stat-value" }, "Stop requested"),
    runtimeNote,
  );
  const viewSelection = button("View current version", () => {
    if (currentRevisionId) {
      change(currentRevisionId, "configuration");
    }
  });
  // The facts are a stat row (spec 3.5); what they cannot tell the reader is said once, in the
  // disclosure under them, rather than under each fact (spec 3.6, plan D5).
  const currentSummary = element(
    "section",
    { className: "agent-current-summary stats", "aria-label": "Agent state at a glance" },
    selectedVersionFact,
    latestDeploymentFact,
    stat("Live serving", liveServingValue, liveServingNote),
  );
  renderLiveServing();
  const pageDisclosure = element(
    "details",
    { className: "disclosure" },
    element("summary", {}, "What this page can tell you"),
    element(
      "ul",
      {},
      element("li", {}, "Selection does not confirm that this version is serving."),
      element("li", {}, "Deployment records don’t verify live serving or model access."),
      // Shown only beside a draft's next step (console.css), which it explains.
      element(
        "li",
        { className: "disclosure-deploy" },
        "Deployment creates an immutable version from the saved Configuration and plugin selections. Connection credentials are generated automatically on first deployment when needed. A successful request means work was admitted; readiness is tracked above.",
      ),
      // Shown only while the sharing panel is (console.css): it speaks for that panel's list.
      element(
        "li",
        { className: "disclosure-access" },
        "Listed bindings describe present configuration; they do not confirm a previous request’s outcome.",
      ),
    ),
  );
  const statCard = element(
    "div",
    { className: "card agent-stat-card" },
    currentSummary,
    pageDisclosure,
  );
  const statusLine = statusBlock("warning", null, null, [], {
    className: "agent-status-line",
    role: null,
    hidden: true,
  });
  // Revision read is granted per version, so someone who may deploy can still be
  // unable to read the version that is now current, or the one they just requested.
  function unlisted(revisionId: string | undefined) {
    return (
      visibleRevisionsLoaded &&
      Boolean(revisionId) &&
      revisionId !== "draft" &&
      !visibleRevisions.some((revision) => revision.id === revisionId)
    );
  }
  function revisionHidden(revisionId: string | undefined) {
    // Until every page is loaded, an unlisted version may simply be older than those shown.
    return unlisted(revisionId) && olderCursor === null;
  }
  const deployedHere = (revisionId: string) => deployedVersions.get(path)?.has(revisionId) ?? false;
  // Versions this page showed as selected for service. Each exists, so a viewed one the reader
  // cannot read is named in words once a stop or another version takes its place (finding 3000).
  const formerCurrent = new Set<string>();
  // The newest version this tab deployed for this Agent that the caller cannot read and that is
  // newer than every version listed, whichever entry is viewed: the draft too (finding D751).
  // Being newer than the first page, it cannot sit on an older one, so the list need not be
  // fully loaded (finding 2615).
  function acceptedHiddenVersion(newestListed: number) {
    let accepted: { id: string; revision: number } | undefined;
    for (const [id, revision] of deployedVersions.get(path) ?? []) {
      if (revision > newestListed && revision > (accepted?.revision ?? 0) && unlisted(id)) {
        accepted = { id, revision };
      }
    }
    return accepted?.id;
  }
  // The picker's entry for a viewed version the caller cannot read.
  const unavailableVersionLabel = () =>
    deployedHere(selected) ? "Deployed version · not readable" : "Viewed version unavailable";
  // Members have no console chat, and native admin needs administer (and is off under
  // external sign-in), so point only at paths that work in every sign-in mode.
  const readAccessHint = `${NEW_VERSIONS_READ} If this Agent is set up for a channel such as Slack, you can message it there when that channel allows you.`;
  // A current version the caller cannot read is named in the Agents list's words, not by its raw
  // ID (finding D791). Only a selection confirmed after the newest visible deployment
  // succeeded can be called newer. Until every page is loaded, the selection may
  // still be listed on an older page.
  function unreadableCurrentLabel() {
    if (!currentRevisionId || !revisionHidden(currentRevisionId)) {
      return null;
    }
    return unreadableCurrentVersion(
      selectionConfirmedAfterSuccess && latestDeploymentStatus === "succeeded",
    );
  }
  // The current version as the page names it: its number, those words, else its short ID.
  function currentVersionLabel() {
    const current = visibleRevisions.find((revision) => revision.id === currentRevisionId);
    return current
      ? `v${current.revision}`
      : (unreadableCurrentLabel() ?? shortId(currentRevisionId ?? ""));
  }
  function selectionLabel() {
    return agentRereadFailed ? "Last known selection" : "Selected for service";
  }
  function renderCurrentVersion() {
    setText(currentVersionValue, currentRevisionId ? currentVersionLabel() : "None");
    setText(selectionFactLabel, selectionLabel());
    setText(
      viewSelection,
      agentRereadFailed ? "View last known selection" : "View current version",
    );
    setText(
      currentVersionNote,
      currentRevisionId || agentRereadFailed ? "" : "No version is currently selected for service.",
    );
    const stopRequested =
      currentRuntimeState === "stopped" &&
      (Boolean(currentRevisionId) || visibleRevisions.length > 0);
    if (!stopRequested) {
      runtimeFact.remove();
    } else if (runtimeFact.parentNode !== currentSummary) {
      currentSummary.append(runtimeFact);
    }
    setText(
      runtimeNote,
      currentRevisionId
        ? "Shutdown completion is not shown here. Deploy a new version to start this Agent again."
        : "Deploy a new version to start this Agent again.",
    );
  }
  renderCurrentVersion();
  // Stop changes only the runtime state and the current version, so update the page in place.
  // Reloading it collapsed the version detail, moved the reader and dropped focus (finding 1419).
  const stopPanel = createAgentStop(
    context,
    path,
    agent,
    enterDeletionView,
    (next) => updateCurrentAgent(next, latestRevisionResult, viewedSnapshot),
    callerPermissionsRead.then((permissions) => permissions?.operate),
    // A refusal records how many rereads had started, so an answer read before it, such as a
    // refocus reread still in flight, cannot lift it (finding 2966), as on the Agents list.
    () => permissionsRereads,
  );
  const deletion = createAgentDeletion(
    context,
    path,
    agent,
    enterDeletionView,
    callerPermissionsRead.then((permissions) => permissions?.delete),
    () => permissionsRereads,
    (afterReads) =>
      !permissionsReadSettled && permissionsRereads > afterReads
        ? latestPermissionsRead
        : rereadPermissions(),
  );
  // Stop and Delete share the Configuration tab’s danger zone (UX spec 3.9). A row
  // hides itself when the caller's permission answer denies it, and the zone hides with no row.
  const dangerZone = element(
    "section",
    { className: "section danger-zone", "aria-labelledby": "danger-zone-title" },
    element("h2", { id: "danger-zone-title" }, "Danger zone"),
    element(
      "div",
      { className: "card card--danger danger-zone-card" },
      stopPanel.section,
      deletion.section,
    ),
  );
  function showDeleting({ focus = false } = {}) {
    deleting = true;
    headerActions.replaceChildren(
      element("span", { className: "badge", "data-tone": "warning" }, "Deleting"),
    );
    view.classList.remove("agent-detail-pending");
    dangerZone.hidden = false;
    // A deleting Agent can no longer be stopped; its deletion row is all the page shows.
    stopPanel.section.remove();
    view.replaceChildren(dangerZone);
    deletion.showOnPage({ focus });
    context.revealed?.();
  }
  if (deleting) {
    showDeleting();
    return agent;
  }
  const selector = element("section", {
    className: "revision-selector",
    "aria-label": "Version being viewed",
  });
  const content = element("div");
  const detailPane = element("div", { className: "agent-version-detail" });
  const detailHeading = element("div", { className: "agent-version-heading" });
  const versionEvidence = element("div", { className: "version-evidence" });
  // Configuration and Deployment show the same refusal for this selection.
  const denialHeading = element("h2");
  const denialReason = element("p");
  const versionDenial = element(
    "section",
    { className: "state-panel", role: "alert" },
    denialHeading,
    denialReason,
  );
  // Keep the viewed version and draft actions above the full-width tabs.
  const versionSummary = element("div", { className: "agent-version-summary" });
  // Agent-wide tabs do not imply a selected version, so hide their version controls.
  function setLayoutShape() {
    const agentWide = ["workspace", "access", "automations"].includes(selectedTab);
    const limited = limitedAccess();
    const lacksSnapshot = limited && snapshotUnavailable();
    const hasPicker = selector.querySelector("select") !== null;
    setHidden(
      selector,
      (agentWide && !lacksSnapshot) ||
        !hasPicker ||
        (limited && selected !== "draft" && !visibleRevisions.length && !olderCursor),
    );
    setHidden(versionSummary, agentWide || lacksSnapshot);
    if (selectedTab === "workspace") {
      setHidden(detailHeading, limited);
    }
    setHidden(dangerZone, selectedTab !== "configuration" && !lacksSnapshot);
  }
  const versionLayout = element(
    "div",
    { className: "agent-version-layout" },
    selector,
    versionSummary,
    detailPane,
  );
  setLayoutShape();
  // The stand-in has the folded panel's one row, so the panel that replaces it moves nothing
  // when the bounded reveal shows the page before the latest record is read (finding 2163).
  const deploymentStatus = element(
    "section",
    { className: "deployment-status deployment-evidence", "aria-label": "Deployment activity" },
    element(
      "p",
      { className: "deployment-evidence-loading muted" },
      "Loading the most recent visible deployment…",
    ),
  );
  const deploymentPanels = element(
    "div",
    { className: "agent-deployment-panels", hidden: selectedTab !== "deployment" },
    element("p", { className: "hint" }, "Latest visible deployment"),
    deploymentStatus,
    versionEvidence,
  );
  const deploymentEmpty = element(
    "p",
    { className: "muted", hidden: true },
    "No deployment history is visible to your account.",
  );
  deploymentPanels.append(deploymentEmpty);
  const deploymentAttention = statusBlock("warning", null, null, [], {
    className: "agent-deployment-attention",
    hidden: true,
    role: null,
  });
  const tabControls = new Map<string, HTMLButtonElement>();
  const revisionControls = new Map<VersionControl, boolean>();
  // A refused leave says why beside the control whose request holds the page (finding 1962).
  // The configuration, channels and repositories editors write their block into their own
  // feedback; every other hold writes it here.
  const leaveNote = statusBlock("info", null, null);
  let leaveNoteText: string | null = null;
  // The authentication form, whose save holds the page from the Credentials tab.
  let authenticationLeaveAnchor: HTMLElement | null = null;
  let directCredentialsLeaveAnchor: HTMLElement | null = null;
  function showLeaveNote(
    anchor: Element | null,
    text: string | null,
    place: "start" | "end" | "after",
  ) {
    if (!anchor?.isConnected || !text) {
      return;
    }
    const placed =
      place === "end"
        ? anchor.lastElementChild === leaveNote
        : place === "start"
          ? anchor.firstElementChild === leaveNote
          : anchor.nextElementSibling === leaveNote;
    leaveNoteText = text;
    if (placed) {
      setAnnouncedText(leaveNote, text);
      return;
    }
    if (place === "end") {
      anchor.append(leaveNote);
    } else if (place === "start") {
      anchor.prepend(leaveNote);
    } else {
      anchor.after(leaveNote);
    }
    announceAfterShown(leaveNote, text);
  }
  // A tab without its own editor feedback shows its block at the top of the tab panel.
  const showBlockInPanel = () => showLeaveNote(content, draftEditorNavigationBlock, "start");
  let showDraftEditorNavigationBlock: (focusFeedback?: (feedback: HTMLElement) => void) => void =
    showBlockInPanel;
  // Why the page holds, for each write in flight; editor blocks name their own.
  function leaveReason() {
    if (automationWrite) {
      return "This page stays open until the automation change finishes.";
    }
    if (!draftEditorBlocksNavigation()) {
      return sharingWrite ? "This page stays open until sharing finishes." : null;
    }
    if (deployInFlight) {
      return "This page stays open until the deploy request finishes.";
    }
    if (refreshingDraft !== null) {
      return "This page stays open until the draft finishes updating.";
    }
    if (authenticationSaveState === "saving") {
      return "This page stays open until the authentication save finishes.";
    }
    if (directCredentialsSaveState === "saving") {
      return "This page stays open until the direct API credentials save finishes.";
    }
    if (activeCredentials?.isSaving()) {
      return "This page stays open until the channel credential bindings save finishes.";
    }
    return networkProxyNavigationBlock ?? draftEditorNavigationBlock;
  }
  function showLeaveBlock(focusFeedback?: (feedback: HTMLElement) => void) {
    const reason = leaveReason();
    if (deleting) {
      // Delete replaced the page, editors and tab panel included, with its deletion row: a
      // write still in flight says why above that row (finding 2125).
      showLeaveNote(view, reason, "start");
      if (leaveNote.isConnected) {
        leaveNote.scrollIntoView({ block: "nearest" });
      }
    } else if (automationWrite || !draftEditorBlocksNavigation()) {
      showLeaveNote(selectedTab === "deployment" ? deploymentPanels : content, reason, "start");
      // The note tops the tab panel, which may be scrolled out of view; focus stays put.
      if (leaveNote.isConnected) {
        leaveNote.scrollIntoView({ block: "nearest" });
      }
    } else if (deployInFlight) {
      showLeaveNote(versionSummary.querySelector(":scope > .agent-draft-actions"), reason, "end");
    } else if (refreshingDraft !== null) {
      // A refresh replaces the draft actions card mid-hold; the tab panel stays until it ends.
      showLeaveNote(content, reason, "start");
    } else if (authenticationSaveState === "saving") {
      showLeaveNote(authenticationLeaveAnchor, reason, "end");
    } else if (directCredentialsSaveState === "saving") {
      showLeaveNote(directCredentialsLeaveAnchor, reason, "end");
    } else if (activeCredentials?.isSaving()) {
      showLeaveNote(activeCredentials.section, reason, "after");
    } else if (networkProxyNavigationBlock) {
      showLeaveNote(content, networkProxyNavigationBlock, "start");
    } else {
      showDraftEditorNavigationBlock(focusFeedback);
    }
  }
  function draftEditorBlocksNavigation() {
    if (deleting) {
      // The editors went with Delete, so their unsaved changes no longer hold the page; a write
      // in flight still does.
      return draftWriteInFlight();
    }
    return (
      automationWrite ||
      (selected === "draft" &&
        (deployInFlight ||
          refreshingDraft !== null ||
          authenticationSaveState === "saving" ||
          directCredentialsSaveState === "saving" ||
          activeCredentials?.isSaving() ||
          (selectedTab === "configuration" && networkProxyNavigationBlock) ||
          (["configuration", "plugins", "repositories", "channels"].includes(selectedTab) &&
            draftEditorNavigationBlock)))
    );
  }
  // A write in flight, whose answer only this page can handle: the sidebar and Back wait for it
  // too (finding 1937). An uncertain or stale editor is kept as a draft, so they may leave it.
  // `rereads` counts the draft's reread after a save as one.
  function draftWriteInFlight({ rereads = true } = {}) {
    return (
      selected === "draft" &&
      (deployInFlight ||
        (rereads && refreshingDraft !== null) ||
        authenticationSaveState === "saving" ||
        directCredentialsSaveState === "saving" ||
        activeCredentials?.isSaving() ||
        networkProxySaving ||
        (["configuration", "plugins", "repositories", "channels"].includes(selectedTab) &&
          draftEditorSaving))
    );
  }
  function trackRevisionControl(control: VersionControl) {
    revisionControls.set(control, control.disabled);
  }
  function updateNavigationControls() {
    // The note goes once the hold it explained ends or changes; the next refusal says why anew.
    if (leaveNoteText !== null && leaveReason() !== leaveNoteText) {
      cancelAnnouncement(leaveNote);
      leaveNote.remove();
      leaveNoteText = null;
    }
    const blocked = Boolean(draftEditorBlocksNavigation());
    for (const [id, control] of tabControls) {
      control.disabled = blocked && id !== selectedTab;
      // A disabled tab cannot hold the list's one Tab stop.
      if (blocked) {
        control.tabIndex = id === selectedTab ? 0 : -1;
      }
    }
    for (const [control, originallyDisabled] of revisionControls) {
      control.disabled = blocked || sharingWrite || originallyDisabled;
    }
  }
  // A tab list (UX plan C7): one Tab stop on the selected tab, Left/Right (and Home/End) move
  // focus between tabs, Enter or Space opens one. Opening still changes the URL's `tab=`.
  const tabIds = `agent-tabs-${crypto.randomUUID()}`;
  const tabs = element("div", {
    className: "agent-tabs",
    role: "tablist",
    "aria-label": "Agent configuration views",
  });
  function inUseTabStripTop(tabSelector = "button:hover, button:focus-visible") {
    if (!detailShown || !tabs.querySelector(tabSelector)) {
      return null;
    }
    const bounds = tabs.getBoundingClientRect();
    return bounds.bottom > 0 && bounds.top < window.innerHeight ? bounds.top : null;
  }
  function fullyVisibleTop(node: Element) {
    const { top, bottom } = node.getBoundingClientRect();
    return top >= 0 && bottom <= window.innerHeight ? top : null;
  }
  function inUseSnapshotAction() {
    // Keep a tab under the pointer even if a snapshot link still has keyboard focus.
    if (
      !detailShown ||
      selectedTab !== "configuration" ||
      window.scrollY <= 0 ||
      tabs.querySelector("button:hover")
    ) {
      return null;
    }
    const heading = content.querySelector(".agent-version-heading");
    const link = heading?.querySelector("a:hover") ?? heading?.querySelector("a:focus-visible");
    if (!link?.checkVisibility({ visibilityProperty: true })) {
      return null;
    }
    const { top, bottom, left, right } = link.getBoundingClientRect();
    return bottom > 0 && top < window.innerHeight && right > 0 && left < window.innerWidth
      ? { link, top }
      : null;
  }
  function restoreVerticalPosition(top: number | null, node: Element = tabs) {
    if (
      top === null ||
      (node !== tabs && (!node.isConnected || !node.checkVisibility({ visibilityProperty: true })))
    ) {
      return;
    }
    const moved = node.getBoundingClientRect().top - top;
    if (Math.abs(moved) >= 1) {
      window.scrollBy({ top: moved, left: 0, behavior: "instant" });
    }
  }
  content.id = `${tabIds}-panel`;
  content.setAttribute("role", "tabpanel");
  content.setAttribute("aria-labelledby", `${tabIds}-${selectedTab}`);
  deploymentPanels.id = `${tabIds}-deployment-panel`;
  deploymentPanels.setAttribute("role", "tabpanel");
  deploymentPanels.setAttribute("aria-labelledby", `${tabIds}-deployment`);
  for (const [id, label] of tabLabels) {
    const control = button(
      label,
      () => {
        if (id === selectedTab) {
          return;
        }
        if (draftEditorBlocksNavigation()) {
          showLeaveBlock();
          return;
        }
        change(selected, id);
      },
      {
        id: `${tabIds}-${id}`,
        role: "tab",
        "aria-controls": id === "deployment" ? deploymentPanels.id : content.id,
        "aria-selected": String(id === selectedTab),
        tabindex: id === selectedTab ? "0" : "-1",
      },
    );
    tabControls.set(id, control);
    tabs.append(control);
  }
  tabs.addEventListener("keydown", (event) => {
    const enabled = [...tabControls.values()].filter(
      (control) => !control.disabled && !control.hidden,
    );
    const at = enabled.findIndex((control) => control === document.activeElement);
    if (at === -1 || event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) {
      return;
    }
    // Reveal the return stop before Tab or Shift+Tab leaves the strip. When focus leaves
    // the document, focusout has no destination and looks like a window losing focus.
    if (event.key === "Tab") {
      revealSelectedTab(tabControls.get(selectedTab));
      return;
    }
    const next = {
      ArrowLeft: at - 1,
      ArrowRight: at + 1,
      Home: 0,
      End: enabled.length - 1,
    }[event.key];
    if (next === undefined) {
      return;
    }
    event.preventDefault();
    const control = enabled[(next + enabled.length) % enabled.length];
    if (!control) {
      return;
    }
    // focus() leaves a partly visible tab where it is; scrolling it into view honours the strip's
    // scroll padding, so the tab and its ring clear the faded edge.
    control.focus({ preventScroll: true });
    control.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
  tabs.addEventListener("focusin", (event) => {
    const control = event.target;
    if (!(control instanceof HTMLButtonElement)) {
      return;
    }
    for (const other of tabControls.values()) {
      other.tabIndex = other === control ? 0 : -1;
    }
    // A click outside the strip can leave the return stop clipped without a Tab keydown.
    if (control === tabControls.get(selectedTab) && control.matches(":focus-visible")) {
      revealSelectedTab(control);
    }
  });
  // Tabbing back in lands on the selected tab, wherever the arrows left focus. Checked once focus
  // has moved: a window losing focus leaves it on the tab, so the arrowed-to stop stays.
  tabs.addEventListener("focusout", () => {
    queueMicrotask(() => {
      if (!tabs.contains(document.activeElement)) {
        for (const [id, control] of tabControls) {
          control.tabIndex = id === selectedTab ? 0 : -1;
        }
      }
    });
  });
  // On a narrow screen the strip scrolls sideways; an edge with more tabs past it fades.
  const fadeTabEdges = () => {
    tabs.toggleAttribute("data-more-before", tabs.scrollLeft > 0);
    tabs.toggleAttribute(
      "data-more-after",
      tabs.scrollLeft + tabs.clientWidth < tabs.scrollWidth - 1,
    );
  };
  tabs.addEventListener("scroll", fadeTabEdges, { passive: true });
  versionSummary.append(detailHeading);
  detailPane.append(tabs, tabNotice, deploymentPanels, content);
  if (selected !== "draft") {
    detailPane.append(pageDisclosure);
  }
  const nativeAdmin = renderNativeAdminAccess(
    context,
    path,
    () =>
      latestPermissionsRead.then((permissions) => {
        if (permissions?.administer === true || permissions?.operate === true) {
          return true;
        }
        if (permissions?.administer === false && permissions?.operate === false) {
          return false;
        }
        return undefined;
      }),
    {
      retryDenied: retryDeniedReads,
      // One the caller cannot read is not named by its ID (finding D791).
      versionLabel: () =>
        unreadableCurrentLabel() === null ? currentVersionLabel() : "current version",
      recovery: (availability) => {
        if (!draftAvailable()) {
          return null;
        }
        const { status } = availability;
        if (
          status === "unsupported" &&
          availability.reason === "not-enabled" &&
          !configurationReadOnly()
        ) {
          // Existing Agents turn browser chat on in Configuration JSON; the guide lists the
          // settings Create Agent's Enable browser chat writes (finding 3168).
          return element(
            "span",
            {},
            versionLink("Open draft", "draft", "configuration"),
            " · ",
            element(
              "a",
              { href: BROWSER_CHAT_GUIDE, target: "_blank", rel: "noopener noreferrer" },
              "Browser chat settings",
            ),
          );
        }
        if (status === "stopped" || status === "unsupported") {
          return versionLink("Open draft", "draft", draftLandingTab());
        }
        const latest = visibleRevisions[0];
        return status === "unavailable" && latest
          ? versionLink("View deployment", latest.id, "deployment")
          : null;
      },
      configurationEditable: () => !configurationReadOnly(),
      compact: limitedAccess,
    },
  );
  headerActions.append(nativeAdmin.launch, nativeAdmin.unavailable);
  // Recovery can remember a new denial, as can visiting the draft and coming Back.
  let updateSnapshotAccess: (() => void) | undefined;
  const recovery = createDeploymentRecovery(context, {
    path,
    selected,
    isDeleting: () => deleting,
    refresh: () => {
      renderLatestDeployment();
      updateSnapshotAccess?.();
    },
    versionLink,
  });
  const accessBadge = element("span", {
    className: "badge agent-access-badge",
    hidden: true,
    tabindex: "-1",
  });
  const overviewStatus = element(
    "div",
    { className: "agent-overview-status" },
    statCard,
    statusLine,
  );
  view.replaceChildren(
    accessBadge,
    recovery.section,
    nativeAdmin.section,
    deploymentAttention,
    overviewStatus,
    versionLayout,
  );
  // Recovery or native administration can appear above the facts. Keep the Agent heading and
  // controls in place, then reveal the overview once its first deployment reads settle.
  // The bounded wait still exposes loading, refresh and the version controls on a slow read.
  view.classList.add("agent-detail-pending");
  // Set once the page shows (after any minimum loading time), whether its first deployment
  // record is in or the wait ran out.
  let detailShown = false;
  let markRevealed: () => void;
  const revealed = new Promise<void>((resolve) => {
    markRevealed = resolve;
  });
  // Set while the page replaces its own address after an unavailable tab link: that navigation
  // keeps the shown Configuration and its note instead of rebuilding the page.
  let normalizingTabLink = false;
  if (!tabNotice.hidden) {
    void revealed.then(() => {
      if (!context.isCurrent() || deleting || tabNotice.hidden || selectedTab !== "configuration") {
        return;
      }
      // The note was written before the page was on screen: write it again so screen readers
      // announce it.
      announceAfterShown(tabNotice, tabNotice.textContent ?? "");
      // The address drops the unavailable tab, so a reload or a shared link does not repeat the
      // note (finding 2567).
      normalizingTabLink = true;
      try {
        context.navigate(target(selected, "configuration"), namespaceId, true);
      } finally {
        normalizingTabLink = false;
      }
    });
  }
  // A Logs entry that scrolls to its output also waits for that output (within the same bound)
  // and scrolls in the frame that reveals the page, never at the top first (finding 1552).
  let revealHold: Promise<void> | null = null;
  let scrollOnReveal: (() => void) | null = null;
  // Brings the version's tabs and open panel to the top of the window. A
  // click in the shown page scrolls smoothly unless the reader asked for reduced motion; a page
  // about to show scrolls at once, so it never paints at the top first (findings 1552, 1586).
  function scrollToVersionDetail({ animate = false } = {}, node: Element = detailPane) {
    const smooth = animate && !globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    node.scrollIntoView({ block: "start", behavior: smooth ? "smooth" : "instant" });
  }
  function configurationCaret(editor: HTMLTextAreaElement) {
    return editor.selectionDirection === "backward" ? editor.selectionStart : editor.selectionEnd;
  }
  function openVersionDetail({
    deploy = false,
    edit = false,
    ...options
  }: { animate?: boolean; deploy?: boolean | undefined; edit?: boolean | undefined } = {}) {
    // Edit current Configuration opens the draft with its Configuration editor open, in view and
    // focused. It switched to the draft at the top of the page, and the editor still needed an
    // Edit Configuration click far below (finding 2061).
    // A draft restored with unsaved edits is already in the editor; otherwise its Edit
    // Configuration button opens it.
    const editorTarget = () =>
      detailPane.querySelector<HTMLTextAreaElement>("#configuration-json") ??
      detailPane.querySelector<HTMLButtonElement>('button[data-opens="configuration-editor"]');
    const editStart = edit ? editorTarget() : null;
    if (edit && !editStart && !detailLoadFinished) {
      const tab = selectedTab;
      void Promise.resolve(details).then(
        () => {
          const focused = document.activeElement;
          if (
            context.isCurrent() &&
            !deleting &&
            selectedTab === tab &&
            (!focused || focused === document.body || focused === tabControls.get(tab)) &&
            editorTarget()
          ) {
            openVersionDetail({ ...options, edit });
          }
        },
        () => {},
      );
    }
    if (editStart && !editStart.disabled) {
      const resume = editStart instanceof HTMLTextAreaElement;
      if (!resume) {
        editStart.click();
      }
      const editor = detailPane.querySelector<HTMLTextAreaElement>("#configuration-json");
      if (!resume) {
        editor?.setSelectionRange(0, 0);
      }
      const field = editor?.closest(".form-field");
      if (field) {
        // The draft's "New version" notice comes to the top with the editor below it, so the
        // screen says this is now the draft (finding 2086). When the notice is too far above for
        // the editor's label and first lines (about 160 px) to show too, the editor comes to the
        // top instead.
        const notice = detailPane.querySelector(".version-selection-notice");
        const below = notice
          ? field.getBoundingClientRect().top - notice.getBoundingClientRect().top
          : -1;
        const anchor = notice && below >= 0 && below + 160 <= window.innerHeight ? notice : field;
        scrollToVersionDetail(options, anchor);
        // Fit the last line below the notice on return. Leave manual resizing available.
        if (resume && anchor === notice && !editStart.style.height) {
          const box = editStart.getBoundingClientRect();
          const available = Math.floor(window.innerHeight - box.top - 8);
          if (available >= 80 && available < box.height) {
            editStart.style.minHeight = "80px";
            editStart.style.height = `${available}px`;
          }
        }
        // Reveal the restored caret after positioning the notice, even in a long draft.
        if (resume) {
          editStart.focus();
        }
        return;
      }
    }
    // Deploy again opens the draft at its deploy step, whose card can end below a phone's
    // fold when the version detail is at the top: the card is brought to the top, with its
    // Deploy new version focused when the reader can press it (finding 1898).
    const actions = deploy ? versionSummary.querySelector(":scope > .agent-draft-actions") : null;
    if (deploy && !actions && !detailLoadFinished) {
      // The card is built once the draft's own reads land: open it then, unless the reader has
      // moved on (another tab, or focus taken elsewhere) in the meantime.
      const tab = selectedTab;
      void Promise.resolve(details).then(
        () => {
          const focused = document.activeElement;
          if (
            context.isCurrent() &&
            !deleting &&
            selectedTab === tab &&
            (!focused || focused === document.body || focused === tabControls.get(tab)) &&
            versionSummary.querySelector(":scope > .agent-draft-actions")
          ) {
            openVersionDetail({ ...options, deploy });
          }
        },
        () => {},
      );
    }
    const deployButton = actions?.querySelector<HTMLButtonElement>("button.primary");
    if (deployButton && !isUnavailable(deployButton)) {
      deployButton.focus({ preventScroll: true });
    } else {
      tabControls.get(selectedTab)?.focus({ preventScroll: true });
    }
    scrollToVersionDetail(options, actions ?? detailPane);
  }
  // Opened by a recovery link: show its tab once this page shows. Logs waits for its output
  // first and scrolls itself.
  const linkedOnLoad = takeLinkedVersionView(linkedKey());
  let repositoryReview = linkedOnLoad?.repositoryReview;
  let repositoryReviewGeneration = 0;
  if (linkedOnLoad?.open && selectedTab !== "logs") {
    scrollOnReveal = () => {
      scrollOnReveal = null;
      if (context.isCurrent() && !deleting) {
        openVersionDetail(linkedOnLoad.open);
      }
    };
  }
  // A page restored for Back mounts at its old scroll position.
  context.onResume?.(() => {
    updateSnapshotAccess?.();
    const linked = takeLinkedVersionView(linkedKey());
    if (linked && !deleting) {
      if (linked.resumeConfiguration) {
        const editor = detailPane.querySelector<HTMLTextAreaElement>("#configuration-json");
        if (editor && editor.selectionStart !== editor.selectionEnd) {
          const caret = configurationCaret(editor);
          editor.setSelectionRange(caret, caret);
        }
      }
      if (linked.open) {
        openVersionDetail(linked.open);
      }
    }
  });
  function showDetail() {
    clearTimeout(revealTimer);
    const shown = () => {
      // A note already empty gives its line back before the page first shows; one still loading
      // keeps it, so the outcome that empties it moves nothing (finding 2163).
      if (!detailShown && !latestDeploymentNote.textContent) {
        latestDeploymentNote.classList.remove("stat-help-line");
      }
      detailShown = true;
      if (view.classList.contains("agent-detail-pending")) {
        view.classList.remove("agent-detail-pending");
      }
      versionRecord?.render();
      scrollOnReveal?.();
      markRevealed();
    };
    // An Agent opened from the list shows this page in place of the list only now (finding 1516).
    // A loading page that has just appeared in its place stays a moment longer (finding 1587), so
    // the page counts as shown, and scrolls, once it replaced the stand-in.
    if (context.revealed) {
      context.revealed(shown);
    } else {
      shown();
    }
  }
  // The overview's first reads settled.
  function revealDetail() {
    if (revealHold) {
      void revealHold.then(showDetail);
    } else {
      showDetail();
    }
  }
  const revealTimer = setTimeout(showDetail, FIRST_ACTIVITY_WAIT_MS);
  // During resize, keep the arrowed-to tab in view even if it is not selected.
  function revealSelectedTab(
    shown = tabs.contains(document.activeElement)
      ? document.activeElement
      : tabControls.get(selectedTab),
  ) {
    // Resize can change which edges fade. Refresh them before reading their scroll padding.
    fadeTabEdges();
    if (!shown) {
      return;
    }
    const scrollportLeft = tabs.getBoundingClientRect().left + tabs.clientLeft;
    const scrollportRight = scrollportLeft + tabs.clientWidth;
    const style = getComputedStyle(tabs);
    const left = tabs.hasAttribute("data-more-before")
      ? scrollportLeft + (Number.parseFloat(style.scrollPaddingLeft) || 0)
      : scrollportLeft;
    const right = tabs.hasAttribute("data-more-after")
      ? scrollportRight - (Number.parseFloat(style.scrollPaddingRight) || 0)
      : scrollportRight;
    const bounds = shown.getBoundingClientRect();
    if (bounds.left < left) {
      tabs.scrollLeft += Math.floor(bounds.left - left);
    } else if (bounds.right > right) {
      tabs.scrollLeft += Math.ceil(bounds.right - right);
    } else {
      return;
    }
    fadeTabEdges();
  }
  const tabResize = new ResizeObserver(() => {
    if (!context.isCurrent() || !tabs.isConnected) {
      tabResize.disconnect();
      return;
    }
    revealSelectedTab();
  });
  tabResize.observe(tabs);
  // Detached views stop observing; Back's retained view re-arms the strip.
  context.onResume?.(() => {
    if (tabs.isConnected) {
      tabResize.observe(tabs);
    }
  });
  let details: Promise<DetailsResult> | null = null;
  // The details read that has settled, so a tab rebuilt from it shows no loading text.
  let settledDetails: Promise<DetailsResult> | null = null;
  const retainedTabs = new Map<string, MountedTab>();
  let mountedTab: MountedTab | null = null;
  // The Access tab's sharing panel, built the first time the tab opens.
  let accessPanel: ReturnType<typeof renderAgentAccess> | null = null;
  // Replaces an Access tab whose policy read was refused with Configuration, in place, once the
  // page shows (a page still behind its loading stand-in would rebuild instead) and the
  // navigation that opened the tab has finished. It says why, as a link to the tab would for a
  // known member: the refusal means the reader does not administer the Installation (finding
  // D760).
  function leaveDeniedAccess({ refocus = false } = {}) {
    void revealed.then(() => {
      const leaving = selectedTab === "access" && context.isCurrent() && !deleting;
      if (leaving) {
        context.navigate(target(selected, "configuration"), namespaceId, true);
      }
      // The navigation switched tabs in place, unless it rebuilt the page.
      if (leaving && selectedTab === "configuration" && context.isCurrent()) {
        showTabNotice(`${ACCESS_TAB_NEEDS_ADMINISTRATION} Showing Configuration.`);
      }
      if (refocus && context.isCurrent() && document.activeElement === document.body) {
        tabControls.get(selectedTab)?.focus({ preventScroll: true });
      }
    });
  }
  // Installation administration ended while the page is open: an administrator-only read, such
  // as the Access tab's recheck after a revoke, was refused and the permission answer settled
  // "not an administrator". The page kept the administrator's Deploy, saves, Stop and Delete
  // until Refresh, and Plugins sent a capabilities read the API refused (finding D795). It reads
  // the Agent's permission answer again, as Refresh would, and its controls follow that answer
  // without a reload. Views built meanwhile wait for it, so Plugins sends no read it denies.
  context.onAdministrationEnded?.(() => {
    if (!context.isCurrent() || deleting) {
      return;
    }
    agentSaveRead = rereadPermissions();
  });
  // A refocus recheck reads the permission answer again too, so a re-granted Stop, Delete or
  // draft edit applies once the reader comes back to the window, as on the Agents list; only
  // header Refresh did (r54 row 11).
  context.onRechecked?.(async (recheck) => {
    if (!context.isCurrent() || deleting) {
      return;
    }
    if (selected === "draft" && recheck.isCurrent() && agentUpdatedAt <= recheck.readStartedAt) {
      const fresh = agentForPage(recheck.agent);
      if (!fresh.configurationReadError && fresh.configurationId === agent.configurationId) {
        pluginApproversStale ||= !sameValue(fresh.pluginApprovers, draftApprovers);
      }
    }
    if (recheck.draft !== undefined && recheck.isCurrent()) {
      const draft = identifiedConfiguration(recheck.draft, agent.configurationId);
      bindingCheck.observe(requireConfiguration(draft), "foreground");
    }
    agentSaveRead = rereadPermissions(recheck);
    await agentSaveRead;
  });
  // Shown once by the tab a draft refresh rebuilds after a save (finding 1445).
  let savedNotice = "";
  let directCredentialsSavedNotice = "";
  let directCredentialsSavedTone: "warning" | null = null;
  let activityPanel = deploymentStatus;
  let activityReads: ReturnType<typeof createDeploymentStatusPanel> | null = null;
  let activityRevisionId: string | null | undefined;
  let detailLoadFinished = false;
  let latestRevisionResult: RevisionResult | null = null;
  let latestDeploymentStatus: DeploymentOutcome | null = null;
  let latestDeploymentUnavailable = false;
  let latestDeploymentReadError: unknown = null;
  let latestDeploymentRecord: AgentDeploymentStatusWire | null = null;
  // Whether the newest version's panel last failed to refresh the Agent or its versions.
  let latestOverviewUnavailable = false;
  // A transient failure keeps the last known notice (finding 2085). A successful
  // deployment alone cannot tell us whether the version is now selected for service.
  let latestNoticeStatus: DeploymentOutcome | null = null;
  // A later failed refresh cannot undo a confirmed ordering for the same two versions.
  let selectionConfirmedAfterSuccess = false;
  let versionRecord: ReturnType<typeof createVersionDeploymentEvidence> | null = null;
  const revisionsPromise = readRevisionPage(request, path).then(revisionsForPage);
  // Every revision summary listed so far, from the newest page and from older pages the viewer
  // asked for. Deployment outcomes can change; a revision appears once however pages shift.
  const listedRevisions = new Map<string, Revision>();
  const listedAsFailed = (id: string) => listedRevisions.get(id)?.deploymentStatus === "failed";
  // Whether an older page was loaded, and the cursor for the next one (null once complete).
  let olderPageLoaded = false;
  let olderCursor: string | null = null;
  let olderLoading = false;
  let olderError: unknown = null;
  // The newest revision with its saved settings, read only when a check needs them.
  let latestRevisionDetail: AgentRevisionRead | null = null;
  let latestRevisionDetailReading: string | null = null;

  function versionNotice() {
    if (selected === "draft") {
      if (selectedTab === "plugins") {
        // Plugin selections are Agent settings: a caller who may not save them reads them.
        return agentReadOnly()
          ? READ_ONLY_DRAFT_NOTICE
          : "Plugin changes to this Agent appear in the next deployment. Existing versions stay unchanged.";
      }
      return draftReadOnly() && !channelsAccessUnconfirmed()
        ? READ_ONLY_DRAFT_NOTICE
        : "New version. Changes affect future deployments using this Configuration. Admitted versions stay unchanged.";
    }
    if (selected === currentRevisionId) {
      return agentRereadFailed
        ? "Last known selection · read-only admitted snapshot."
        : "Current version · read-only admitted snapshot.";
    }
    if (deployingRevision()?.id === selected) {
      return "Deploying version · read-only admitted snapshot.";
    }
    if (deployedRevision()?.id === selected) {
      return "Deployed version · read-only admitted snapshot. Its deployment completed, but the current version could not be refreshed.";
    }
    const key = failedVersionKey(path, selected);
    if (failedVersions.has(key)) {
      return "Failed version · read-only admitted snapshot. Its deployment did not complete.";
    }
    const outcome = neutralVersions.get(key);
    if (outcome) {
      return NEUTRAL_VERSION_NOTICES[outcome];
    }
    const latest = visibleRevisions[0];
    const older =
      viewedSnapshot &&
      "revision" in viewedSnapshot &&
      ((latest && viewedSnapshot.revision < latest.revision) ||
        acceptedHiddenVersion(viewedSnapshot.revision) !== undefined);
    const completed = activityRevisionId === selected && latestNoticeStatus === "succeeded";
    return older || formerCurrent.has(selected) || completed
      ? "Historical version · read-only admitted snapshot. Browsing it does not change the current version."
      : "Read-only admitted snapshot.";
  }

  // The newest version whose deployment is queued or running, including while it is selected
  // for service and activation is still in progress.
  function deployingRevision() {
    const latest = visibleRevisions[0];
    return latest && activityRevisionId === latest.id && deploymentPending(latestNoticeStatus)
      ? latest
      : null;
  }

  function draftPendingDeploymentHint() {
    const pending = deployingRevision();
    // The picker retains earlier pages, but the newest page must still list this version.
    if (
      !pending ||
      latestRevisionResult?.status !== "fulfilled" ||
      latestRevisionResult.value.revisions[0]?.id !== pending.id ||
      unlisted(currentRevisionId) ||
      acceptedHiddenVersion(pending.revision)
    ) {
      return null;
    }
    const state = latestNoticeStatus === "queued" ? "queued" : "in progress";
    return `v${pending.revision} was ${state} at the last check.`;
  }

  // The newest version once its deployment completed, while the Agent reread that would make it
  // current failed. It is not Deploying beside "Completed" (finding 2085), nor Historical: the
  // page cannot yet tell. Only that failed reread says so; a stopped Agent's last version, say,
  // also has a completed record and no current version, and stays Historical, as does one under
  // a known newer current version the viewer cannot read.
  function deployedRevision() {
    const latest = visibleRevisions[0];
    return latest &&
      latest.id !== currentRevisionId &&
      activityRevisionId === latest.id &&
      latestNoticeStatus === "succeeded" &&
      agentRereadFailed &&
      !(selectionConfirmedAfterSuccess && revisionHidden(currentRevisionId))
      ? latest
      : null;
  }

  function renderVersionNotice() {
    const notice = content.querySelector(".version-selection-notice");
    if (notice) {
      // Deployment polls call this too; an unchanged notice is left untouched.
      setText(notice, versionNotice());
    }
  }

  function renderDetailHeading() {
    detailHeading.hidden = false;
    // Agent-wide headings introduce their tab; version metadata stays above the tabs.
    const agentWide = ["access", "workspace", "automations"].includes(selectedTab);
    if (agentWide && detailHeading.parentElement !== detailPane) {
      detailPane.prepend(detailHeading);
    } else if (!agentWide && detailHeading.parentElement !== versionSummary) {
      versionSummary.prepend(detailHeading);
    }
    if (selectedTab === "access") {
      detailHeading.replaceChildren(
        element(
          "div",
          {},
          element("h2", {}, "Agent-wide access"),
          element(
            "p",
            { className: "muted" },
            "Sharing applies to the whole Agent, not to one version.",
          ),
        ),
      );
      return;
    }
    if (selectedTab === "workspace") {
      detailHeading.hidden = limitedAccess();
      detailHeading.replaceChildren(
        element(
          "div",
          {},
          element("h2", {}, "Live Agent workspace"),
          element(
            "p",
            { className: "muted" },
            "Workspace files are live Agent data, not part of a version snapshot.",
          ),
        ),
      );
      return;
    }
    if (selectedTab === "automations") {
      detailHeading.replaceChildren();
      detailHeading.hidden = true;
      return;
    }
    // A draft's next-step card names it and its Configuration, so the heading steps aside for it
    // (UX spec 3.7).
    if (selected === "draft" && versionSummary.querySelector(":scope > .agent-draft-actions")) {
      detailHeading.replaceChildren();
      detailHeading.hidden = true;
      return;
    }
    const snapshot = viewedSnapshot;
    const heading = element(
      "div",
      {},
      element(
        "span",
        { className: "eyebrow" },
        selected === "draft" ? "Editable Configuration" : "Immutable snapshot",
      ),
      element(
        "h2",
        // A read that settles within 250 ms never shows its loading text (finding 1449).
        selected !== "draft" && !snapshot && !detailLoadFinished
          ? { className: "delayed-status" }
          : {},
        selected === "draft"
          ? "Create new version"
          : snapshot && "revision" in snapshot
            ? `Version v${snapshot.revision}`
            : detailLoadFinished
              ? "Version unavailable"
              : "Loading version details…",
      ),
    );
    if (snapshot && "revision" in snapshot) {
      heading.append(
        element(
          "p",
          { className: "muted" },
          snapshot.development ? "Development mode on" : "Development mode off",
        ),
      );
    }
    if (snapshot) {
      const metadata = element(
        "details",
        { className: "agent-version-metadata" },
        element("summary", {}, "Version details"),
      );
      metadata.open =
        detailHeading.querySelector<HTMLDetailsElement>(".agent-version-metadata")?.open ?? false;
      if (selected !== "draft") {
        metadata.append(element("p", { className: "resource-id" }, snapshot.id));
      }
      if (!("configurationReadError" in snapshot)) {
        const draft = "generation" in snapshot;
        metadata.append(
          element(
            "p",
            { className: "muted" },
            `${draft ? "Configuration" : "Source Configuration"} ${draft ? snapshot.id : snapshot.configurationId} · generation ${draft ? snapshot.generation : snapshot.configurationGeneration}`,
          ),
        );
      }
      heading.append(metadata);
    }
    // History can arrive after the reader has tabbed to either heading control.
    patchChildren(detailHeading, [
      heading,
      selected !== "draft" &&
      currentRevisionId &&
      selected !== currentRevisionId &&
      visibleRevisions.some((revision) => revision.id === currentRevisionId)
        ? viewSelection
        : null,
    ]);
  }

  // Disconnecting an open native select can commit the highlighted option. Keep the
  // chooser and its options attached while history and deployment reads settle.
  const draftOption = element("option", { value: "draft" });
  const chooser = element("select", { id: "revision-selector" }, draftOption);
  chooser.addEventListener("change", () => {
    const requested = chooser.value;
    // Navigation can retain this page and restore its picker on a later visit.
    chooser.value = selected;
    if (sharingWrite) {
      showLeaveBlock();
      return;
    }
    if (requested !== "draft" || draftAvailable()) {
      change(requested, requested === "draft" ? draftLandingTab() : "configuration");
    }
  });
  trackRevisionControl(chooser);
  const versionDate = element("span", { className: "agent-version-date" });
  const readDenied = element(
    "span",
    { id: `${tabIds}-read-denied`, className: "badge", "data-tone": "warning", hidden: true },
    "Read denied",
  );
  const versionInfo = element("span", { className: "agent-version-info" }, readDenied, versionDate);
  const versionToolbar = element(
    "div",
    { className: "agent-version-toolbar" },
    element(
      "div",
      { className: "agent-version-control" },
      element("label", { for: chooser.id }, "Viewing version"),
      chooser,
    ),
    versionInfo,
  );

  function markVersionOutcomes() {
    for (const option of chooser.options) {
      const revision = visibleRevisions.find((revision) => revision.id === option.value);
      if (!revision) {
        continue;
      }
      const labels = [`v${revision.revision}`];
      if (revision.id === currentRevisionId) {
        labels.push(selectionLabel());
      }
      if (
        revision.id === activityRevisionId &&
        latestDeploymentStatus &&
        latestDeploymentStatus !== "succeeded"
      ) {
        labels.push(outcomeLabel(latestDeploymentStatus));
      } else if (failedVersions.has(failedVersionKey(path, revision.id))) {
        labels.push("Failed");
      } else {
        const neutral = neutralVersions.get(failedVersionKey(path, revision.id));
        if (neutral) {
          labels.push(outcomeLabel(neutral));
        }
      }
      setText(option, labels.join(" · "));
    }
  }
  function snapshotUnavailable() {
    return (
      selected !== "draft" &&
      (selected === currentRevisionId || formerCurrent.has(selected)) &&
      (selectedSnapshotDenied || (revisionHidden(selected) && !viewedSnapshot))
    );
  }

  // An explicit historical link can point at a missing version. Preserve its recovery panel.
  function explicitVersionUnavailable() {
    return (
      url.searchParams.has("revision") &&
      selected !== "draft" &&
      selected !== currentRevisionId &&
      !formerCurrent.has(selected) &&
      !viewedSnapshot &&
      detailLoadFinished
    );
  }

  function updateDetailAccess() {
    const limited = limitedAccess();
    const unavailable = snapshotUnavailable();
    const permissions = callerPermissions;
    nativeAdmin.updatePresentation();
    const accessLabel =
      permissions?.operate || permissions?.administer || permissions?.delete
        ? "Operator access"
        : "View access";
    setText(accessBadge, accessLabel);
    setHidden(accessBadge, !limited);

    const focused = document.activeElement;
    if (headerNewVersion) {
      setHidden(headerNewVersion, !draftAvailable());
    }
    const hiddenTabs = new Set<string>();
    if (limited) {
      if (unavailable) {
        for (const id of ["configuration", "plugins", "channels", "repositories", "credentials"]) {
          hiddenTabs.add(id);
        }
      }
      if (!currentRevisionId) {
        hiddenTabs.add("workspace");
      }
      if (permissions?.sandboxPolicyRead === false) {
        hiddenTabs.add("policy");
      }
      if (permissions?.readLogs === false && (!permissions.operate || unavailable)) {
        hiddenTabs.add("logs");
      }
      if (
        !visibleRevisions.length &&
        visibleRevisionsLoaded &&
        (selected === "draft" || !viewedSnapshot)
      ) {
        hiddenTabs.add("deployment");
      }
    }
    for (const [id, control] of tabControls) {
      if (id === "logs") {
        setText(control, runtimeOnly() ? "Runtime" : "Logs");
      }
      if (id !== "access") {
        const hidden = hiddenTabs.has(id);
        setHidden(control, hidden);
        if (hidden) {
          retainedTabs.delete(id);
        }
      }
    }
    const fallback = availableTab(null);
    setHidden(tabs, fallback === "");
    setHidden(
      pageDisclosure,
      limited || (selected !== "draft" && !["deployment", "access"].includes(selectedTab)),
    );
    // A refused Access read owns its own navigation and announcement.
    if (selectedTab !== "access" && selectedTab !== availableTab(selectedTab)) {
      selectedTab = fallback;
      if (selectedTab !== "configuration") {
        showTabNotice("");
      }
      if (mountedTab) {
        // Discard the parked view if its read permission is withdrawn.
        mountedTab.reusable = false;
        void renderTab();
      }
    }
    setLayoutShape();
    mountedTab?.applyLogVisibility?.();
    if (
      focused instanceof HTMLElement &&
      (!focused.isConnected || focused.hidden || focused.closest("[hidden]"))
    ) {
      const next = tabControls.get(selectedTab) ?? (limited ? accessBadge : null);
      next?.focus({ preventScroll: true });
    }
  }

  function availableTab(requested: string | null) {
    if (requested && tabControls.get(requested)?.hidden === false) {
      return requested;
    }
    return [...tabControls].find(([, control]) => !control.hidden)?.[0] ?? "";
  }

  function labelDraftEntry() {
    setHidden(draftOption, selected !== "draft" && !draftAvailable());
    draftOption.disabled = selected === "draft" && limitedAccess();
    setText(
      draftOption,
      callerPermissions === unconfirmedPermissions
        ? "Draft · Edit access unconfirmed"
        : configurationReadOnly()
          ? "Draft · Read-only Configuration"
          : "Draft · Editable Configuration",
    );
  }
  // History only grows on this page. Append new choices so an open native menu keeps
  // the same version at its highlighted index, even when a newer version arrives.
  const revisionOptions = new Map<string, HTMLOptionElement>();
  function revisionOption(id: string) {
    let option = revisionOptions.get(id);
    if (!option) {
      option = element("option", { value: id });
      revisionOptions.set(id, option);
      chooser.append(option);
    }
    return option;
  }
  let orderFrame: number | undefined;
  function orderWhenClosed() {
    if (chooser.matches(":open")) {
      orderFrame = requestAnimationFrame(orderWhenClosed);
      return;
    }
    orderFrame = undefined;
    orderVersionOptions();
  }
  // A new interaction can arrive after dismissal but before the next frame.
  // Restore the closed menu's order before the browser handles that input.
  function beforePickerInput() {
    if (orderFrame !== undefined) {
      cancelAnimationFrame(orderFrame);
      orderWhenClosed();
    }
  }
  chooser.addEventListener("keydown", beforePickerInput);
  chooser.addEventListener("pointerdown", beforePickerInput);
  function orderVersionOptions() {
    if (orderFrame !== undefined) {
      return;
    }
    for (const [index, revision] of visibleRevisions.entries()) {
      const option = revisionOptions.get(revision.id);
      const atIndex = chooser.options.item(index + 1);
      if (option && option !== atIndex) {
        if (CSS.supports("selector(:open)") && chooser.matches(":open")) {
          orderFrame = requestAnimationFrame(orderWhenClosed);
          return;
        }
        chooser.insertBefore(option, atIndex);
      }
    }
    if (chooser.value !== selected) {
      chooser.value = selected;
    }
  }
  function renderVersions(
    revisions: Revision[],
    snapshot: Snapshot | null,
    revisionResult: RevisionResult,
  ) {
    const limited = limitedAccess();
    for (const revision of revisions) {
      const option = revisionOption(revision.id);
      if (option.disabled) {
        option.disabled = false;
      }
    }
    if (selected !== "draft" && !revisions.some((revision) => revision.id === selected)) {
      const option = revisionOption(selected);
      option.disabled = !snapshot;
      setText(
        option,
        snapshot && "revision" in snapshot
          ? `v${snapshot.revision} · Viewed version`
          : limited
            ? "Choose a version"
            : unavailableVersionLabel(),
      );
    }
    orderVersionOptions();
    const previousOlder = versionToolbar.querySelector<HTMLButtonElement>(".version-older");
    const restoreOlderFocus = previousOlder?.matches(":focus");
    if (previousOlder) {
      revisionControls.delete(previousOlder);
      previousOlder.remove();
    }
    const older =
      olderCursor && revisionResult.status === "fulfilled"
        ? button(
            olderLoading ? "Loading older versions…" : "Load older versions",
            () => void loadOlderRevisions(),
            {
              className: "version-older",
              ...(olderLoading ? { "aria-disabled": "true", "aria-busy": "true" } : {}),
            },
          )
        : null;
    if (older) {
      versionInfo.before(older);
      trackRevisionControl(older);
    }
    const viewed = revisions.find((revision) => revision.id === selected);
    let viewing = "Saved draft for a future deployment";
    if (selected !== "draft") {
      viewing = viewed ? displayDate(viewed.createdAt) : "";
    }
    setText(versionDate, viewing);
    const denied = selected !== "draft" && viewed !== undefined && selectedSnapshotDenied;
    setHidden(readDenied, !denied);
    setDescription(chooser, readDenied.id, denied);
    // An older page can identify the version without retrying the snapshot read.
    if (selected !== "draft" && selectedSnapshotDenied) {
      updateVersionDenial();
    }
    patchChildren(selector, [
      versionToolbar,
      ...(!limited || selected === "draft"
        ? [element("p", { className: "agent-version-context" }, versionContext())]
        : []),
      ...(olderError
        ? [statusBlock("danger", null, `Older versions unavailable. ${message(olderError)}`)]
        : []),
      ...(revisionResult.status === "rejected"
        ? [
            statusBlock(
              "danger",
              null,
              `Version history unavailable. ${message(revisionResult.reason)}`,
            ),
          ]
        : []),
      ...(!limited && revisionResult.status === "fulfilled" && !revisions.length
        ? [
            element(
              "p",
              { className: "muted" },
              currentRevisionId || currentRuntimeState === "running"
                ? `No readable versions. This Agent has versions your access does not include. ${askForGrant("AgentRevision read on them")}`
                : "No readable versions. Creating an Agent alone does not create a version; if this Agent was deployed before, your access does not include its versions.",
            ),
          ]
        : []),
    ]);
    setLayoutShape();
    labelDraftEntry();
    markVersionOutcomes();
    updateNavigationControls();
    if (restoreOlderFocus) {
      (older ?? chooser).focus({ preventScroll: true });
    }
  }

  // The line under the version chooser. Its current version's words can change when the newest
  // version's deployment status arrives, so renderLatestDeployment rewrites it too.
  function versionContext() {
    let selection: string;
    if (agentRereadFailed) {
      selection = currentRevisionId
        ? `The last known selection was ${unreadableCurrentLabel()?.toLowerCase() ?? currentVersionLabel()}.`
        : "No version was selected at the last check.";
    } else {
      selection = currentRevisionId
        ? `${currentVersionLabel()} remains selected for service.`
        : "No version is selected for service.";
    }
    const browsing =
      selected === "draft"
        ? "Deploy new version creates an immutable version from the saved draft."
        : "Browsing does not deploy or roll back.";
    return `${selection} ${browsing}`;
  }

  // Without a version list yet (still loading), its first render shows the new state.
  function updateCurrentAgent(
    next: unknown,
    revisionResult: RevisionResult | null,
    snapshot: Snapshot | null,
    afterSuccess = false,
  ) {
    const freshAgent = agentForPage(next);
    // A read answered after deletion was shown has nothing left to update.
    if (deleting) {
      return;
    }
    if (freshAgent.status === "deleting") {
      enterDeletionView();
      return;
    }
    agentUpdates += 1;
    agentUpdatedAt = performance.now();
    agentRereadFailed = false;
    if (currentRevisionId) {
      formerCurrent.add(currentRevisionId);
    }
    const revisionChanged = freshAgent.activeRevisionId !== currentRevisionId;
    if (revisionChanged || afterSuccess) {
      selectionConfirmedAfterSuccess = afterSuccess;
    }
    const workspaceAvailabilityChanged =
      Boolean(freshAgent.activeRevisionId) !== Boolean(currentRevisionId);
    // The new heading and version notice can move a tab or snapshot link the reader is using.
    const action = revisionChanged ? inUseSnapshotAction() : null;
    const stripTop = revisionChanged && !action ? inUseTabStripTop() : null;
    const servingChanged =
      revisionChanged || freshAgent.desiredRuntimeState !== currentRuntimeState;
    currentRevisionId = freshAgent.activeRevisionId;
    currentRuntimeState = freshAgent.desiredRuntimeState;
    currentAgent = freshAgent;
    stopPanel.updateAgent(freshAgent);
    if (servingChanged) {
      servingProjectionPending = false;
      renderLiveServing();
      retainedTabs.clear();
      if (mountedTab) {
        // Leaving must not put a tab built for the old serving state back in the cache.
        mountedTab.reusable = false;
        if (workspaceAvailabilityChanged && mountedTab.id === "workspace") {
          // Capture drafts and retire the old file controls now, not on the next tab visit.
          void renderTab();
        } else if (revisionChanged && mountedTab.id === "workspace") {
          // Another current version keeps the editors, so a reader typing keeps focus, caret
          // and edits; files without unsaved edits are reread from it (finding 1836).
          mountedTab.refresh?.();
        } else if (mountedTab.id === "automations") {
          mountedTab.servingChanged?.();
        } else if (
          mountedTab.pending === 0 &&
          content.querySelector(".direct-credentials-status") !== null
        ) {
          // Withdrawal status and its actions describe the serving revision: a stop or another
          // revision rebuilds them, so a retired revision is never shown as active.
          void renderTab();
        }
      }
      // Native admin access depends on the serving version, so a finished deployment rereads it.
      nativeAdmin.refresh();
    }
    if (revisionResult) {
      renderOverview(revisionResult, snapshot);
    } else {
      renderCurrentVersion();
    }
    renderDetailHeading();
    renderVersionNotice();
    versionRecord?.renderDiagnostics();
    logsServingChange?.(servingChange());
    restoreVerticalPosition(action?.top ?? stripTop, action?.link);
  }

  // The Logs view of a version with no running Pod asks which version serves now. A stop and
  // redeploy from elsewhere left this page on the stopped version, still named as selected for
  // service, with no hint (finding 2975). The reread updates the page in place, as a finished
  // deployment does; a new current version also needs the version list for its label.
  let servingReread: Promise<void> | null = null;
  // When this reread last listed the versions to look for a newer one.
  let newerVersionListedAt = Number.NEGATIVE_INFINITY;
  // A refocus recheck passes the Agent it read and when that read started (finding 3000).
  async function rereadServing(recheck?: AgentRecheck) {
    // A Stop accepted on this page, or a finished deployment's reread, can land while this read
    // is in flight. Its answer is then older than the page: applying it showed "Stop Agent" and
    // "Not running" again over "Stop requested" until the next poll (finding 2998).
    const updates = agentUpdates;
    // A recheck's read started before this call: a state applied since it started is newer.
    const superseded = () =>
      !context.isCurrent() ||
      deleting ||
      agentUpdates !== updates ||
      (recheck !== undefined && agentUpdatedAt > recheck.readStartedAt);
    const fresh = recheck ? agentForPage(recheck.agent) : await readAgent();
    if (superseded()) {
      return;
    }
    const changed =
      fresh.status === "deleting" ||
      fresh.activeRevisionId !== currentRevisionId ||
      fresh.desiredRuntimeState !== currentRuntimeState;
    // A deployment requested elsewhere sets the Agent running and selects its version only once
    // it succeeds. Running with no version selected, while the newest listed version's own
    // deployment is not in progress, can mean a newer version exists: list it, so its deployment
    // panel reads its outcome. A failed redeploy otherwise left the page on the stopped version's
    // "Completed" until a reload (finding 2978). The Agent read does not change when a second
    // redeploy follows a failed one, and a newer version the caller cannot read is never listed,
    // so with no change the list is read at most once a minute, not on every 10 s poll (finding
    // 2988).
    const newerDeployment =
      fresh.status !== "deleting" &&
      fresh.desiredRuntimeState === "running" &&
      !fresh.activeRevisionId &&
      !deploymentPending(latestDeploymentStatus) &&
      (changed || Date.now() - newerVersionListedAt >= NEWER_VERSION_REREAD_MS);
    const keepSelection = !changed && !agentRereadFailed;
    if (keepSelection && !newerDeployment) {
      return;
    }
    const unknownVersion =
      newerDeployment ||
      (changed &&
        fresh.activeRevisionId !== undefined &&
        !listedRevisions.has(fresh.activeRevisionId));
    if (newerDeployment) {
      newerVersionListedAt = Date.now();
    }
    const result = unknownVersion ? await readRevisionPage(request, path) : null;
    if (superseded()) {
      return;
    }
    const page = result ? revisionsForPage(result) : null;
    // A list with no new version or outcome changes nothing: the version chooser is not
    // rebuilt, so an open dropdown stays open and keeps focus.
    if (
      keepSelection &&
      page &&
      latestRevisionResult?.status === "fulfilled" &&
      page.revisions.every((revision) => {
        const listed = listedRevisions.get(revision.id);
        return (
          listed?.deploymentStatus === revision.deploymentStatus &&
          listed.deploymentErrorCode === revision.deploymentErrorCode
        );
      })
    ) {
      return;
    }
    updateCurrentAgent(
      fresh,
      page ? { status: "fulfilled", value: page } : latestRevisionResult,
      viewedSnapshot,
      // The guards above discard a read that predates an accepted Agent update.
      selectionConfirmedAfterSuccess,
    );
  }
  // A refocus recheck read the Agent to check that the page is still readable, and the page
  // applied nothing it read. Where no Logs poll rereads the Agent, as on a current version the
  // reader cannot read, a stop and redeploy made elsewhere showed only after a reload (finding
  // 3000). The recheck's answer now updates the page as a poll's does, under the same guards,
  // without a second read.
  context.onRechecked?.((recheck) => {
    if (!recheck.isCurrent() || deleting || agentUpdatedAt > recheck.readStartedAt) {
      return;
    }
    const fresh = agentForPage(recheck.agent);
    const servingUnchanged =
      fresh.status === "active" &&
      fresh.activeRevisionId === currentRevisionId &&
      fresh.desiredRuntimeState === currentRuntimeState;
    if (!servingUnchanged || servingProjectionPending) {
      // Admission has newer lifecycle evidence than the rendered summary. Retire the old
      // Sandbox now, even if the extra version list needed to update that summary fails.
      agentUpdates += 1;
      servingProjectionPending = !servingUnchanged;
      if (servingProjectionPending) {
        renderLiveServing();
      }
    }
    if (servingUnchanged && harnessExpected()) {
      return syncHarnessRead(recheck);
    }
    // The lifecycle projection can need an extra version list. It remains best effort
    // after admission and can neither hold admission open nor report a Sandbox refusal.
    void rereadServing(recheck).catch(() => {});
  });
  let clearLogsRunningVersion: (() => void) | null = null;
  async function runningVersion() {
    servingReread ??= rereadServing().finally(() => {
      servingReread = null;
    });
    await servingReread;
    const serving =
      currentRuntimeState === "running" && currentRevisionId !== selected
        ? visibleRevisions.find(({ id }) => id === currentRevisionId)
        : undefined;
    if (!context.isCurrent() || deleting || agentRereadFailed || !serving) {
      return null;
    }
    const label = `v${serving.revision}`;
    return { label, link: versionLink(`Open ${label} Logs`, serving.id, "logs") };
  }

  // What the open Logs view says in place once a stop, or another version, takes the place of the
  // viewed version that was selected for service. The view shows it only for a version the reader
  // cannot read, whose runtime status it does not read: the stop showed only in the summary, off
  // screen at phone width (finding 3012). It says no more than the summary does.
  let logsServingChange: ((text: string | null) => void) | null = null;
  function servingChange() {
    if (selected !== currentRevisionId && !formerCurrent.has(selected)) {
      return null;
    }
    if (currentRuntimeState === "stopped") {
      return "Stop requested. This Agent will not start again until a new version is deployed.";
    }
    return selected === currentRevisionId
      ? null
      : "This version is no longer selected for service.";
  }

  // The failed version the recovery block leads with, if any. The viewed version's record does
  // not repeat that version's error below it (finding 2368).
  let recoveryRevisionId: string | null = null;
  // The recovery card's failure in one line, and the open Logs view that repeats it in place
  // (finding 2993).
  let recoveryLine: ReturnType<typeof recovery.show> = null;
  let logsFailure: ((line: typeof recoveryLine) => void) | null = null;
  function showRecovery(failure: Parameters<typeof recovery.show>[0]) {
    recoveryLine = recovery.show(failure);
    recoveryRevisionId = failure?.latest.id ?? null;
    versionRecord?.setFailureShownAbove(recoveryRevisionId === selected);
    logsFailure?.(recoveryLine);
  }

  // The selected version can still have a permission-dependent failure after a newer success.
  function refreshDeploymentGuidance() {
    if (latestDeploymentStatus === "failed") {
      renderLatestDeployment();
    } else {
      versionRecord?.rerender();
    }
  }

  function renderLatestDeployment() {
    const active = document.activeElement;
    const keyboardFocus = active?.matches(":focus-visible") ? active : null;
    const focusOutsideTabs = keyboardFocus !== null && !tabs.contains(keyboardFocus);
    const pending = deploymentPending(latestDeploymentStatus);
    let stripTop: number | null = null;
    let focusedTop: number | null = null;
    if (!pending && latestDeploymentStatus !== null) {
      // Recovery can move an in-use tab as the outcome, permissions or revision details arrive.
      stripTop = inUseTabStripTop();
      if (stripTop !== null && focusOutsideTabs) {
        focusedTop = fullyVisibleTop(keyboardFocus);
      }
    } else if (pending && deploymentAttention.hidden && detailShown && !focusOutsideTabs) {
      // Keep a parked pointer on its tab unless keyboard focus is elsewhere on the page.
      stripTop = inUseTabStripTop("button:enabled:hover");
      if (stripTop === null && keyboardFocus) {
        focusedTop = fullyVisibleTop(keyboardFocus);
      }
    }
    const shortcut =
      active instanceof HTMLAnchorElement && deploymentAttention.contains(active) ? active : null;
    const shortcutBounds = shortcut?.getBoundingClientRect();

    updateLatestDeployment();
    if (!pending || !deploymentAttention.hidden) {
      restoreVerticalPosition(stripTop);
      // Follow the same control only if the update or the tab scroll pushed it out of view.
      if (
        focusedTop !== null &&
        active &&
        document.activeElement === active &&
        fullyVisibleTop(active) === null
      ) {
        restoreVerticalPosition(focusedTop, active);
      }
    }

    if (
      !shortcut ||
      !deploymentAttention.hidden ||
      selectedTab === "deployment" ||
      latestDeploymentUnavailable ||
      !latestDeploymentRecord ||
      latestDeploymentRecord.deploymentId !== visibleRevisions[0]?.id
    ) {
      return;
    }
    // Hiding the warning can blur its shortcut during layout or after this render.
    const focused = document.activeElement;
    if (focused !== shortcut && focused !== document.body) {
      return;
    }
    const summaryLink = latestDeploymentValue.querySelector<HTMLAnchorElement>(":scope > a");
    if (summaryLink?.href === shortcut.href) {
      summaryLink.focus({ preventScroll: true });
      if (shortcutBounds && shortcutBounds.bottom > 0 && shortcutBounds.top < window.innerHeight) {
        summaryLink.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      }
    }
  }

  function updateLatestDeployment() {
    markVersionOutcomes();
    // A post-completion overview can change the label of an unreadable selection.
    renderCurrentVersion();
    nativeAdmin.updateTarget();
    const versionContextLine = selector.querySelector(".agent-version-context");
    if (versionContextLine) {
      setText(versionContextLine, versionContext());
    }
    const selectionDescription = agentRereadFailed ? "last known selection" : "current version";
    const latest = visibleRevisions[0];
    const limited = limitedAccess();
    setHidden(
      selectedVersionFact,
      limited &&
        (currentRevisionId
          ? !visibleRevisions.some(({ id }) => id === currentRevisionId) &&
            viewedSnapshot?.id !== currentRevisionId
          : !latest),
    );
    setHidden(latestDeploymentFact, limited && !latest);
    setHidden(
      overviewStatus,
      limited &&
        selectedVersionFact.hidden &&
        latestDeploymentFact.hidden &&
        !runtimeFact.isConnected &&
        !explicitVersionUnavailable(),
    );
    setHidden(deploymentEmpty, Boolean(latest) || latestRevisionResult?.status !== "fulfilled");
    // Keep an existing notice in place until permissions settle and recovery can render.
    const awaitingFailureRecovery =
      latestDeploymentStatus === "failed" &&
      !callerPermissionsSettled &&
      !deploymentAttention.hidden &&
      deploymentAttention.dataset.rendered === latest?.id;
    const needsAttention =
      latest &&
      (deploymentPending(latestDeploymentStatus) ||
        awaitingFailureRecovery ||
        latestOverviewUnavailable ||
        latestDeploymentRecord?.warnings?.length ||
        (latestDeploymentRecord?.cleanup && latestDeploymentRecord.cleanup.status !== "succeeded"));
    setHidden(deploymentAttention, !needsAttention || selectedTab === "deployment");
    let attentionText = awaitingFailureRecovery
      ? "The latest visible deployment failed."
      : "A deployment is queued or in progress.";
    if (latestDeploymentRecord?.warnings?.length) {
      attentionText = "The latest deployment has startup warnings.";
    }
    if (latestDeploymentRecord?.cleanup && latestDeploymentRecord.cleanup.status !== "succeeded") {
      attentionText = "Deployment resource cleanup needs attention.";
    }
    if (latestOverviewUnavailable) {
      attentionText = "Current version and version history could not be refreshed.";
    }
    const attentionKey = needsAttention ? `${latest.id}:${attentionText}` : "";
    if (deploymentAttention.dataset.message !== attentionKey) {
      deploymentAttention.dataset.message = attentionKey;
    }
    if (needsAttention) {
      const message = deploymentAttention.firstElementChild;
      if (message && deploymentAttention.dataset.rendered === latest.id) {
        // Update the status without removing the link from the keyboard's focus.
        setText(message, attentionText);
      } else {
        deploymentAttention.dataset.rendered = latest.id;
        deploymentAttention.replaceChildren(
          element("p", {}, attentionText),
          versionLink("View deployment", latest.id, "deployment"),
        );
      }
    }
    if (!latest) {
      showRecovery(null);
      delete latestDeploymentValue.dataset.outcome;
      const accepted = acceptedHiddenVersion(0);
      if (latestRevisionResult) {
        const rejected = latestRevisionResult.status === "rejected";
        // A version this tab deployed exists, so a first deployment the caller cannot read gets
        // the same card as a redeploy, not "None" (finding D755).
        setText(
          latestDeploymentValue,
          rejected ? "Unavailable" : accepted ? "Deployment accepted" : "None",
        );
        setText(
          latestDeploymentNote,
          rejected
            ? "Version history could not be read."
            : accepted
              ? DEPLOYED_VERSION_UNREADABLE
              : "No readable deployments.",
        );
      } else {
        setDelayedText(latestDeploymentValue, "", "Loading…");
        setDelayedText(latestDeploymentNote, "", "Reading deployment history.");
      }
      const hidden = accepted ?? [selected, currentRevisionId].find(revisionHidden);
      setHidden(statusLine, (limited && !explicitVersionUnavailable()) || hidden === undefined);
      // The current version is known to exist, and so is one this tab deployed; a requested one
      // that is neither, such as one from an edited link, may not (findings D750, D751).
      setText(
        statusLine,
        !hidden
          ? ""
          : deployedHere(hidden)
            ? deployAcceptedVersionUnreadable(shortId(hidden))
            : hidden === currentRevisionId
              ? `You cannot read the ${selectionDescription}, so its progress and outcome are not shown here. ${readAccessHint}`
              : formerCurrent.has(hidden)
                ? FORMER_CURRENT_VERSION_UNREADABLE
                : requestedVersionUnavailable(shortId(hidden)),
      );
      setLiveServing(false);
      // This viewer reads no deployment, so Stop keeps its row and says it may cancel one or
      // interrupt a gateway (finding D691); the API answers if nothing runs.
      stopPanel.setLatestDeployment(null);
      return;
    }
    // This tab deployed a version newer than every listed one, which the caller cannot read: the
    // listed latest outcome is an earlier version's, whichever entry is viewed (finding D751).
    const acceptedId = acceptedHiddenVersion(latest.revision);
    const acceptedHidden = acceptedId !== undefined;
    // The latest readable outcome sets only Stop's confirmation copy: it says Stop cancels a first
    // deployment still queued or in progress (findings 2385, 2580, D691). A failed one can hide
    // newer queued work, so Stop stays (finding 2764). A failed read is unknown, not failed, and
    // so is a newer deployment the caller cannot read.
    stopPanel.setLatestDeployment(acceptedHidden ? null : latestDeploymentStatus);
    const label = latestDeploymentStatus ? outcomeLabel(latestDeploymentStatus) : undefined;
    // A superseded or stopped deployment is neutral: it raises no banner and says nothing about
    // serving.
    const neutral = latestDeploymentStatus === "superseded" || latestDeploymentStatus === "stopped";
    const current = visibleRevisions.find((revision) => revision.id === currentRevisionId);
    const currentLabel = current ? `v${current.revision}` : shortId(currentRevisionId ?? "");
    // The caller cannot read the current version, so it may be newer than every version shown.
    const currentHidden = currentRevisionId !== latest.id && revisionHidden(currentRevisionId);
    // The current version is not on the pages loaded so far, yet not known to be hidden either:
    // it may be on an older page or one the caller cannot read (finding 1477).
    const currentUnknown = Boolean(currentRevisionId) && !current && !currentHidden;
    const newerHidden =
      selectionConfirmedAfterSuccess && latestDeploymentStatus === "succeeded" && currentHidden;
    // A failed deployment never becomes current, so a hidden current version may be newer or
    // older: the page cannot say whether that failure still matters (finding 1458).
    const failureBehindHidden = latestDeploymentStatus === "failed" && currentHidden;
    const failureBehindUnknown = latestDeploymentStatus === "failed" && currentUnknown;
    // Likewise a succeeded deployment behind an unlisted current version may be older than a
    // hidden newer one (finding 1485).
    const successBehindUnknown = latestDeploymentStatus === "succeeded" && currentUnknown;
    const requestedHidden = selected !== currentRevisionId && revisionHidden(selected);
    // Deploying a dedicated Agent stops the previous version's workload before the new
    // one starts, so a failed newer deployment usually leaves nothing serving.
    const replacementFailed =
      latestDeploymentStatus === "failed" &&
      currentRuntimeState === "running" &&
      current !== undefined &&
      current.revision < latest.revision &&
      latest.harness?.mode === "dedicated";
    // Embedded activation selects the new version before its gateway is ready, and that
    // gateway replaces the previous one, so a failed selected version is the only one left.
    const selectedFailed =
      latestDeploymentStatus === "failed" &&
      currentRuntimeState === "running" &&
      current !== undefined &&
      current.id === latest.id;
    // Each poll rereads the same record, so every text is written once with its final value.
    if (acceptedHidden) {
      setText(latestDeploymentValue, "Deployment accepted");
      setText(
        latestDeploymentNote,
        `${DEPLOYED_VERSION_UNREADABLE} v${latest.revision}${label ? ` (${label})` : ""} is older.`,
      );
    } else if (newerHidden && !limited) {
      setText(latestDeploymentValue, "Newer version hidden");
      setText(
        latestDeploymentNote,
        `You cannot read the ${selectionDescription}. v${latest.revision} (${label}) is older.`,
      );
    } else if (!latestDeploymentStatus && !latestDeploymentUnavailable) {
      setDeploymentOutcome(latest, null);
      setDelayedText(latestDeploymentNote, "", "Reading recorded deployment status.");
    } else {
      setDeploymentOutcome(
        latest,
        label ?? (latestDeploymentUnavailable ? "Unavailable" : "Loading…"),
        latestDeploymentStatus ? DEPLOYMENT_OUTCOME_TONES[latestDeploymentStatus] : undefined,
      );
      let note = latestDeploymentUnavailable ? "Update delayed." : "";
      if (neutral) {
        note =
          latestDeploymentStatus === "stopped"
            ? `${NEUTRAL_DEPLOYMENT_NOTES.stopped}. Deploy a new version when you want it running.`
            : `${NEUTRAL_DEPLOYMENT_NOTES.superseded}.`;
      } else if (!latestDeploymentStatus) {
        note = "Recorded deployment status could not be read.";
      } else if (deploymentPending(latestDeploymentStatus)) {
        const wait = latestDeploymentRecord?.progress?.lastAttempt?.message;
        if (wait) {
          note = latestDeploymentUnavailable ? `Update delayed. Last recorded: ${wait}` : wait;
        }
      }
      if (latestOverviewUnavailable) {
        const warning = "Current version and history may be out of date.";
        note = note ? `${warning} ${note}` : warning;
      }
      setText(latestDeploymentNote, note || "Latest update received.");
    }
    const mayBeOffline = replacementFailed || selectedFailed;
    // Even the entry read may have started before this failure. Check once per replacement.
    if (replacementFailed && failedReplacementId !== latest.id) {
      failedReplacementId = latest.id;
      void syncHarnessRead("replacement-failed");
    }
    setLiveServing(mayBeOffline);
    const outcome = newerHidden || acceptedHidden ? "" : (latestDeploymentStatus ?? "");
    if (latestDeploymentValue.dataset.outcome !== outcome) {
      latestDeploymentValue.dataset.outcome = outcome;
    }
    // The accepted version may be the current one too (embedded activation selects it at once);
    // the page then says it once.
    const currentIsAccepted = acceptedHidden && currentRevisionId === acceptedId;
    const hiddenNotice = requestedHidden || acceptedHidden || newerHidden || failureBehindHidden;
    setHidden(
      statusLine,
      (limited && !explicitVersionUnavailable()) ||
        (!hiddenNotice && !failureBehindUnknown && !successBehindUnknown),
    );
    if (!statusLine.hidden) {
      const unlistedSelection = `The ${selectionDescription}, ${shortId(currentRevisionId ?? "")},`;
      setText(
        statusLine,
        [
          acceptedId ? deployAcceptedVersionUnreadable(shortId(acceptedId)) : null,
          requestedHidden && selected !== acceptedId
            ? deployedHere(selected)
              ? deployAcceptedVersionUnreadable(shortId(selected))
              : formerCurrent.has(selected)
                ? FORMER_CURRENT_VERSION_UNREADABLE
                : requestedVersionUnavailable(shortId(selected))
            : null,
          newerHidden && !currentIsAccepted
            ? `The ${selectionDescription} is one you cannot read; v${latest.revision} is an older version.`
            : null,
          failureBehindHidden && !currentIsAccepted
            ? `The ${selectionDescription} is one you cannot read, so this page cannot tell whether the failed v${latest.revision} deployment affects it.`
            : null,
          failureBehindUnknown
            ? `${unlistedSelection} is not among the versions listed, so this page cannot tell whether the failed v${latest.revision} deployment affects it.${olderCursor ? " Load older versions to check." : ""}`
            : null,
          successBehindUnknown
            ? `${unlistedSelection} is not among the versions listed, so this page cannot tell whether it is newer than v${latest.revision}.${olderCursor ? " Load older versions to check." : ""}`
            : null,
          // The hint is about versions known to exist; a requested one may not (finding D750).
          (newerHidden || failureBehindHidden) && !currentIsAccepted ? readAccessHint : null,
        ]
          .filter(Boolean)
          .join(" "),
      );
    }

    // Recovery speaks for the current version, so it needs that version to be readable. It
    // waits for the caller's permission answer, which decides its draft link, so it never
    // shows a draft link the answer then withdraws (finding 1478). That read starts first, so
    // it has usually settled by now.
    // A deployment accepted after the failed one leaves its recovery behind (finding D751).
    const hideRecovery =
      latestDeploymentStatus !== "failed" ||
      acceptedHidden ||
      currentHidden ||
      currentUnknown ||
      !callerPermissionsSettled;
    showRecovery(
      hideRecovery
        ? null
        : {
            latest,
            record: latestDeploymentRecord,
            failedModel:
              latestRevisionDetail?.id === latest.id && "configuration" in latestRevisionDetail
                ? configuredModel(latestRevisionDetail.configuration)
                : undefined,
            agent: currentAgent,
            permissions: callerPermissions,
            agentEditable: canUpdateAgent(),
            configurationCheck:
              confirmedPermissions()?.configurationUpdate === false ||
              confirmedPermissions()?.configurationRead === false
                ? undefined
                : bindingCheck.reason,
            credentialAdvice: rejectedCredentialAdvice(latestDeploymentRecord?.error?.code),
            currentLabel,
            selectionStale: agentRereadFailed,
            servingImpact: replacementFailed
              ? "replacement-failed"
              : selectedFailed
                ? "selected-failed"
                : null,
            overviewUnavailable: latestOverviewUnavailable,
            activityPanel,
          },
    );
    // The permission answer this waits for words the recorded failure too (finding D752).
    rerenderRecordedFailures();
  }
  // The newest version's credential binding, once read, differs from the Agent's: the Agent was
  // given another credential since that version was deployed.
  function credentialReplacedSince(revisionId: string) {
    return (
      currentAgent.harnessAuth != null &&
      latestRevisionDetail !== null &&
      "harnessAuth" in latestRevisionDetail &&
      latestRevisionDetail.id === revisionId &&
      latestRevisionDetail.id === visibleRevisions[0]?.id &&
      JSON.stringify(latestRevisionDetail.harnessAuth) !== JSON.stringify(currentAgent.harnessAuth)
    );
  }
  // Match the recovery banner to this caller's permissions (finding D752).
  function rejectedCredentialAdvice(code: string | null | undefined) {
    return credentialRejectedAsk(
      code,
      currentAgent.harnessAuth,
      knownPermissions(),
      Boolean(bindingCheck.reason),
    );
  }

  // Once the Agent binds another credential, the recorded failure is no longer an alert.
  function recordedFailureText(error: { code: string }, revisionId: string) {
    if (error.code !== "RUNTIME_AUTHENTICATION_FAILED") {
      return undefined;
    }
    if (credentialReplacedSince(revisionId)) {
      return { text: MODEL_CREDENTIAL_REJECTED_REPLACED, settled: true };
    }
    const ask = rejectedCredentialAdvice(error.code);
    return ask === undefined ? undefined : { text: ask };
  }
  // The answers recordedFailureText reads changed: the permission answer, the Agent's binding or
  // the newest version's detail.
  function rerenderRecordedFailures() {
    if ("rerender" in activityPanel && typeof activityPanel.rerender === "function") {
      activityPanel.rerender();
    }
    versionRecord?.rerender();
  }
  // Read the failed version’s model or credential binding. The draft may already have changed.
  async function readLatestRevisionDetail(revision: Revision) {
    if (latestRevisionDetail?.id === revision.id || latestRevisionDetailReading === revision.id) {
      return;
    }
    latestRevisionDetailReading = revision.id;
    try {
      const detail =
        viewedSnapshot && "revision" in viewedSnapshot && viewedSnapshot.id === revision.id
          ? viewedSnapshot
          : revisionForPage(
              await request(`${path}/revisions/${encodeURIComponent(revision.id)}`),
              revision.id,
            );
      if (!context.isCurrent() || deleting || visibleRevisions[0]?.id !== revision.id) {
        return;
      }
      latestRevisionDetail = detail;
      activeRevisionsById.set(detail.id, detail);
      refreshDeployControls();
      renderLatestDeployment();
    } catch {
      // Without the detail the hint stays generic; the deployment status still shows.
    } finally {
      if (latestRevisionDetailReading === revision.id) {
        latestRevisionDetailReading = null;
      }
    }
  }

  async function loadOlderRevisions() {
    if (olderLoading || !olderCursor) {
      return;
    }
    olderLoading = true;
    olderError = null;
    if (latestRevisionResult) {
      renderOverview(latestRevisionResult, viewedSnapshot);
    }
    let older: readonly Revision[] = [];
    try {
      const result = await readRevisionPage(request, path, olderCursor);
      if (!context.isCurrent() || deleting) {
        return;
      }
      const page = revisionsForPage(result);
      older = page.revisions;
      olderPageLoaded = true;
      olderCursor = page.nextCursor;
    } catch (error) {
      if (!context.isCurrent() || deleting) {
        return;
      }
      if (requestFailure(error).status === 401) {
        context.onExpired();
        return;
      }
      olderError = error;
    } finally {
      olderLoading = false;
    }
    if (latestRevisionResult) {
      renderOverview(latestRevisionResult, viewedSnapshot, older);
    }
    renderDetailHeading();
  }

  function renderOverview(
    revisionResult: RevisionResult,
    snapshot: Snapshot | null,
    older: readonly Revision[] = [],
  ) {
    latestRevisionResult = revisionResult;
    const newest = revisionResult.status === "fulfilled" ? revisionResult.value.revisions : [];
    // Until an older page is loaded, the newest page's cursor says whether older ones exist.
    // After that the older pages' own cursor continues, so a refresh never loses the place.
    if (!olderPageLoaded && revisionResult.status === "fulfilled") {
      olderCursor = revisionResult.value.nextCursor;
    }
    const newlyFailed = new Set<string>();
    for (const revision of [...older, ...newest]) {
      // An overlapping page can predate the terminal result already accepted for this version.
      if (listedAsFailed(revision.id) && revision.deploymentStatus !== "failed") {
        continue;
      }
      if (revision.deploymentStatus === "failed" && !listedAsFailed(revision.id)) {
        newlyFailed.add(revision.id);
      }
      listedRevisions.set(revision.id, revision);
    }
    const revisions = [...listedRevisions.values()].sort((a, b) => b.revision - a.revision);
    visibleRevisions = revisions;
    visibleRevisionsLoaded = revisionResult.status === "fulfilled";
    const mostRecent = revisions[0];
    const activityChanged = activityRevisionId !== (mostRecent?.id ?? null);
    if (activityChanged) {
      selectionConfirmedAfterSuccess = false;
    }
    stopPanel.setNoReadableVersions(visibleRevisionsLoaded ? revisions.length === 0 : null);
    const labels = new Map(revisions.map((revision) => [revision.id, `v${revision.revision}`]));
    // A current version the caller cannot read keeps the page's words, not its ID (finding D791).
    stopPanel.setVersionLabel(
      (id) =>
        labels.get(id) ?? (id === currentRevisionId ? unreadableCurrentLabel() : null) ?? undefined,
    );
    renderCurrentVersion();
    nativeAdmin.updateTarget();
    renderVersions(revisions, snapshot, revisionResult);
    updateDetailAccess();
    // Reconcile each newly listed failure once. Activity owns the shared read while
    // the viewed version is still the newest; otherwise the viewed version reads its own.
    if (mostRecent && !activityChanged && newlyFailed.has(mostRecent.id)) {
      activityReads?.recheckFailure();
    }
    if (selected !== mostRecent?.id && newlyFailed.has(selected)) {
      versionRecord?.recheckFailure();
    }
    if (activityChanged) {
      activityRevisionId = mostRecent?.id ?? null;
      // The version's record panel no longer gets this panel's reads.
      versionRecord?.release();
      latestDeploymentStatus = null;
      latestNoticeStatus = null;
      latestDeploymentRecord = null;
      latestOverviewUnavailable = false;
      latestDeploymentUnavailable = false;
      latestDeploymentReadError = null;
      // On first load the newest version's panel replaces the loading placeholder once its
      // first status read settles, in the same frame as the summary and status line, so the
      // page below moves once instead of once for an empty panel and again for the status.
      // A newer version found later replaces the shown (older) panel at once.
      const firstLoad = activityPanel === deploymentStatus;
      // A failed version's banner also waits for the caller's permission answer (finding
      // 1478), so the overview waits for it too rather than move when the banner lands.
      const showPanel = (panel: HTMLElement, failed = false) => {
        if (activityPanel !== panel) {
          const focused = document.activeElement;
          const refreshFocused =
            focused instanceof HTMLButtonElement && focused.parentElement === activityPanel;
          const summarySelector = ":scope > details > summary";
          const summaryFocused =
            focused !== null && focused === activityPanel.querySelector(summarySelector);
          const openHeight = activityPanel.querySelector(":scope > details[open]")
            ? activityPanel.offsetHeight
            : 0;
          activityPanel.replaceWith(panel);
          activityPanel = panel;
          if (openHeight) {
            nextActivity?.showLoadingDetails(openHeight);
          }
          // The panel's direct button refreshes whichever deployment is now shown.
          if (refreshFocused) {
            panel
              .querySelector<HTMLButtonElement>(":scope > button")
              ?.focus({ preventScroll: true });
          } else if (summaryFocused) {
            panel.querySelector<HTMLElement>(summarySelector)?.focus({ preventScroll: true });
          }
        }
        void Promise.all([nativeAdmin.ready, failed ? callerPermissionsRead : null]).then(
          revealDetail,
        );
      };
      const nextActivity = mostRecent
        ? createDeploymentStatusPanel(
            {
              ...context,
              isCurrent: () => context.isCurrent() && activityRevisionId === mostRecent.id,
              listedAsFailed,
              failureText: (error) => recordedFailureText(error, mostRecent.id),
            },
            path,
            mostRecent,
            () => {
              const updates = agentUpdates;
              const revisionsAtStart = latestRevisionResult;
              return {
                apply(freshAgent, freshRevisions, afterSuccess) {
                  const next = agentForPage(freshAgent);
                  const agentCurrent = !deleting && updates === agentUpdates;
                  // A newer Agent state can supersede the selection while this list is still
                  // the newest. Validate both answers before applying either one.
                  const applyRevisions =
                    !deleting && (agentCurrent || revisionsAtStart === latestRevisionResult);
                  const value = revisionsForPage(freshRevisions, {
                    recordOutcomes: applyRevisions,
                  });
                  const result = { status: "fulfilled", value } as const;
                  if (agentCurrent) {
                    updateCurrentAgent(next, result, snapshot, afterSuccess);
                  } else if (applyRevisions) {
                    renderOverview(result, viewedSnapshot);
                    renderDetailHeading();
                  }
                  return !servingProjectionPending;
                },
                failed() {
                  if (!deleting && updates === agentUpdates) {
                    // A Logs read already in flight cannot reconfirm this selection.
                    agentUpdates += 1;
                    agentUpdatedAt = performance.now();
                    agentRereadFailed = true;
                    clearLogsRunningVersion?.();
                  }
                },
              };
            },
            ({
              outcome: status,
              readFailed,
              readError,
              record,
              overviewUnavailable,
              overviewSettled,
              transientFailure,
            }) => {
              if (
                !context.isCurrent() ||
                activityRevisionId !== mostRecent.id ||
                (record &&
                  (record.deploymentId !== mostRecent.id ||
                    record.namespaceId !== namespaceId ||
                    record.agentId !== agentId))
              ) {
                return;
              }
              showPanel(nextPanel, status === "failed");
              latestDeploymentStatus = status;
              if (status === "failed") {
                failedVersions.add(failedVersionKey(path, mostRecent.id));
              } else if (status === "superseded" || status === "stopped") {
                neutralVersions.set(failedVersionKey(path, mostRecent.id), status);
              }
              // A refused or missing record ends the wait, so it no longer labels the version.
              if (record || !transientFailure) {
                latestNoticeStatus = status === "succeeded" && !overviewSettled ? null : status;
                if (status !== "succeeded") {
                  selectionConfirmedAfterSuccess = false;
                }
              }
              latestOverviewUnavailable = overviewUnavailable;
              latestDeploymentUnavailable = readFailed;
              latestDeploymentReadError = readError;
              // An already viewed version can update the recovery banner synchronously.
              latestDeploymentRecord = record;
              if (
                record?.error?.code === "RUNTIME_AUTHENTICATION_FAILED" ||
                modelUnavailable(record?.error)
              ) {
                void readLatestRevisionDetail(mostRecent);
              }
              if (mostRecent.id === selected) {
                // Share success and failure only with this same selected version.
                if (record) {
                  versionRecord?.show(record, readError);
                } else if (readFailed) {
                  versionRecord?.fail(readError);
                } else {
                  versionRecord?.waitForShared();
                }
              }
              renderLatestDeployment();
              renderVersionNotice();
              refreshDeployControls();
            },
            // A newer version found later is one the reader is following: its first record
            // opens the details as any new outcome does.
            firstLoad ? () => detailShown : undefined,
          )
        : null;
      activityReads = nextActivity;
      const nextPanel: HTMLElement =
        nextActivity ??
        element(
          "section",
          // With no versions the card would repeat the facts' "No readable deployments", so it
          // stays out of the way of the draft's next step (UX spec 3.7).
          {
            className: "agent-card deployment-status",
            hidden: revisionResult.status !== "rejected",
          },
          element("h2", {}, "Deployment activity"),
          element(
            "p",
            { className: "muted" },
            revisionResult.status === "rejected"
              ? "Version history is unavailable."
              : "No readable deployment records.",
          ),
        );
      if (!mostRecent || !firstLoad) {
        showPanel(nextPanel);
      }
      nextPanel.addEventListener(
        "toggle",
        () => {
          if (context.isCurrent() && activityPanel === nextPanel) {
            versionRecord?.render();
          }
        },
        true,
      );
      versionRecord?.render();
    }
    renderLatestDeployment();
    refreshDeployControls();
    return revisions;
  }

  async function loadOverview() {
    const [revisionResult] = await Promise.allSettled([revisionsPromise]);
    if (!context.isCurrent() || deleting) {
      return;
    }
    if (
      revisionResult.status === "rejected" &&
      requestFailure(revisionResult.reason).status === 401
    ) {
      context.onExpired();
      return;
    }
    renderOverview(revisionResult, viewedSnapshot);
    renderDetailHeading();
  }
  let refreshDeployControls = () => {};
  void callerPermissionsRead.then((permissions) => {
    if (!context.isCurrent()) {
      return;
    }
    if (deleting) {
      return;
    }
    if (permissions && latestRevisionResult) {
      renderVersions(visibleRevisions, viewedSnapshot, latestRevisionResult);
    }
    applyDraftAccess();
    renderLatestDeployment();
  });

  const draftPath = `${namespacePath(namespaceId)}/configurations/${encodeURIComponent(agent.configurationId)}`;
  if (retryDeniedReads) {
    // Explicit Agent Refresh retries only this Agent's exact draft Configuration.
    context.deniedReads?.forget(draftPath);
  }
  const snapshotPath =
    selected === "draft" ? draftPath : `${path}/revisions/${encodeURIComponent(selected)}`;

  // A version this tab's Deploy created that the newest page of versions leaves out is one the
  // caller may not read: the list returns only readable versions, newest first, and it is newer
  // than each listed one. Its read would only be refused and audited (finding D758).
  async function deployedVersionUnlisted() {
    const deployed = deployedVersions.get(path)?.get(selected);
    if (deployed === undefined) {
      return false;
    }
    const [listed] = await Promise.allSettled([revisionsPromise]);
    return (
      listed.status === "fulfilled" &&
      listed.value.revisions.every(({ id, revision }) => id !== selected && revision < deployed)
    );
  }

  // The current version, viewed, when the newest page of versions lists every version the caller
  // can read and leaves it out: the API sends a cursor only when an older readable version exists,
  // so it is one the caller cannot read. Its read was an audited 403 on the first view per tab;
  // the Agents list skips it on the same proof (findings D789, D791).
  async function currentVersionUnlisted() {
    if (selected === "draft" || selected !== currentRevisionId) {
      return false;
    }
    const [listed] = await Promise.allSettled([revisionsPromise]);
    return (
      listed.status === "fulfilled" &&
      listed.value.nextCursor === null &&
      !listed.value.revisions.some(({ id }) => id === selected)
    );
  }

  async function readSnapshot(generation: number) {
    // A denied read is audited, so reuse this tab's settled denial instead of asking per view.
    if (
      context.deniedReads?.has(snapshotPath) ||
      (await deployedVersionUnlisted()) ||
      (await currentVersionUnlisted())
    ) {
      throw Object.assign(new Error("Access denied."), {
        status: 403,
        code: "FORBIDDEN",
        remembered: true,
      });
    }
    try {
      const value = await request(snapshotPath);
      if (generation === detailsGeneration) {
        allowedReads.add(snapshotPath);
      }
      if (selected !== "draft") {
        return revisionForPage(value, selected);
      }
      return requireConfiguration(identifiedConfiguration(value, agent.configurationId));
    } catch (error) {
      if (generation === detailsGeneration && requestFailure(error).status === 403) {
        context.deniedReads?.remember(snapshotPath);
      }
      throw error;
    }
  }

  let detailsGeneration = 0;
  async function loadDetails(reload?: number): Promise<DetailsResult> {
    const generation = reload ?? ++detailsGeneration;
    activeCredentials?.applyAccess();
    const results = await Promise.allSettled([
      revisionsPromise,
      selected === "draft" && agent.configurationReadError
        ? Promise.resolve(null)
        : readSnapshot(generation),
    ]);
    if (!context.isCurrent() || deleting) {
      return;
    }
    if (
      results.some(
        (result) => result.status === "rejected" && requestFailure(result.reason).status === 401,
      )
    ) {
      context.onExpired();
      return;
    }
    if (generation !== detailsGeneration) {
      const late = results[1].status === "fulfilled" ? results[1].value : null;
      if (late && !("revision" in late)) {
        observeUnshownDraft(late);
      }
      return;
    }
    const revisionResult = latestRevisionResult ?? results[0];
    // Check at installation, after both reads settle. A foreground read or save may have
    // advanced the Configuration while the version list was still loading.
    // Workspace can stay open through permission changes without ever reading the draft.
    // Its first editor needs an answer for the bindings it actually opens.
    const deferredDraft =
      selected === "draft" &&
      reload === undefined &&
      (tab === "workspace" || permissionsRereads > 0);
    const firstDraft = deferredDraft && permissionsRereads === 0 && !bindingCheck.hasDraft;
    let read = results[1];
    if (
      read.status === "fulfilled" &&
      read.value &&
      !("revision" in read.value) &&
      !bindingCheck.observe(read.value, deferredDraft ? "foreground" : "snapshot")
    ) {
      read = {
        status: "rejected",
        reason: new Error(
          "The Configuration did not match the saved changes. Select Refresh to try again.",
        ),
      };
    }
    const found = read.status === "fulfilled" ? read.value : null;
    if (selected === "draft") {
      // The draft's own read is the Configuration read; recovery waits for it.
      recovery.noteDraftRead(found?.id ?? null);
    }
    detailLoadFinished = true;
    selectedSnapshotDenied =
      read.status === "rejected" && requestFailure(read.reason).status === 403;
    viewedSnapshot = found;
    // Reload can discover a replacement made in another window. Start its read only once
    // we know which bindings we will show. The opening read may have arrived before its draft.
    if (
      reload !== undefined ||
      (deferredDraft && found) ||
      (bindingCheck.reason && !openingIsCurrent())
    ) {
      agentSaveRead = rereadPermissions("draft", firstDraft);
    } else if (callerPermissionsSettled || appliedReread > 0) {
      applyOpeningAnswer();
    }
    if (found && "revision" in found) {
      activeRevisionsById.set(found.id, found);
    }
    renderOverview(revisionResult, found);
    renderDetailHeading();
    if (selected === "draft" && agent.configurationReadError) {
      return { error: agent.configurationReadError };
    }
    if (!found) {
      return {
        error: read.status === "rejected" ? read.reason : new Error("Configuration unavailable."),
      };
    }
    if ("configurationReadError" in found) {
      return { error: found.configurationReadError };
    }
    if ("revision" in found) {
      versionRecord = createVersionDeploymentEvidence(
        {
          ...context,
          listedAsFailed,
          failureText: (error) => recordedFailureText(error, selected),
        },
        path,
        found,
        {
          shared: activityRevisionId === selected,
          onInvalidRecord: (cause) => {
            if (context.isCurrent() && activityRevisionId === selected) {
              activityReads?.invalidate(cause);
            }
          },
          onFreshRecord: (record) => {
            if (
              context.isCurrent() &&
              activityRevisionId === selected &&
              record.deploymentId === selected &&
              record.namespaceId === namespaceId &&
              record.agentId === agentId
            ) {
              activityReads?.accept(record);
            }
          },
          hasVisibleReadError: (cause) => {
            if (activityRevisionId !== selected || !latestDeploymentUnavailable) {
              return false;
            }
            const primary = requestFailure(latestDeploymentReadError);
            const selectedError = requestFailure(cause);
            // An independent record read keeps its alert unless the same failure is visible above.
            const sameFailure =
              latestDeploymentReadError === cause ||
              (primary.status !== undefined &&
                primary.status === selectedError.status &&
                primary.code === selectedError.code);
            return (
              sameFailure &&
              Boolean(
                activityPanel
                  .querySelector<HTMLElement>(".deployment-evidence-content > [role=alert]")
                  ?.checkVisibility({ visibilityProperty: true }),
              )
            );
          },
          operateAllowed: latestPermissionsRead.then((permissions) => permissions?.operate),
          compact: limitedAccess,
          isCurrentVersion: () => currentRevisionId === selected,
          // After a reload only the latest record feeds the cache, so an earlier failed version
          // read "Historical" with no mark beside its own "Failed" record (finding 2407).
          onRecord: (record) => {
            const key = failedVersionKey(path, selected);
            const outcome = deploymentOutcome(record);
            if (outcome === "failed" && !failedVersions.has(key)) {
              failedVersions.add(key);
              renderVersionNotice();
              markVersionOutcomes();
            } else if (
              (outcome === "superseded" || outcome === "stopped") &&
              !neutralVersions.has(key)
            ) {
              neutralVersions.set(key, outcome);
              renderVersionNotice();
              markVersionOutcomes();
            }
          },
        },
      );
      versionEvidence.append(...versionRecord.panels);
      versionRecord.setFailureShownAbove(recoveryRevisionId === selected);
      if (latestDeploymentRecord?.deploymentId === selected) {
        versionRecord.show(latestDeploymentRecord, latestDeploymentReadError);
      } else if (activityRevisionId === selected && latestDeploymentUnavailable) {
        versionRecord.fail(latestDeploymentReadError);
      }
      return {
        snapshot: found,
        values: found.configuration,
        draft: false,
        executionMode: found.harness.mode,
      };
    }
    let snapshot: Configuration = found;
    let values = snapshot.values;
    const executionMode = agent.executionMode;
    const embeddedStartup =
      executionMode === "embedded" && configuredHarnessId(values) === "openclaw";
    const harnessSourceId =
      agent.harnessAuth?.method === "credential_source" &&
      (embeddedStartup ||
        (executionMode === "dedicated" && configuredHarnessId(values) === "codex"))
        ? agent.harnessAuth.sourceId
        : undefined;
    let sourceDestinationChecking = harnessSourceId !== undefined;
    let deployPending = false;
    let deployReloadMessage = "";
    const repositoryDeploymentWarning = element(
      "p",
      { className: "hint", hidden: true },
      FIRST_REPOSITORY_DEPLOYMENT_WARNING,
    );
    // A normal Agent link has no creation receipt. The same GitHub credential
    // profile supports legacy access and saved grants, including deny-all.
    const automaticGit = Boolean(
      agent.repositoryAccess?.githubAppClientId && agent.repositoryAccess.repositories.length,
    );
    if (automaticGit) {
      reviewRepositories = false;
    }
    const firstGitHubDraft =
      !automaticGit &&
      revisionResult.status === "fulfilled" &&
      revisionResult.value.revisions.length === 0 &&
      repositorySelections(agent.repositoryAccess).some(
        ({ profile }) => profile === "github-repository",
      );
    async function hasRepositoryPolicy() {
      const permissions = await latestPermissionsRead;
      if (generation !== detailsGeneration) {
        return false;
      }
      // OCC requires policy read for scoped deployments. Legacy deployers can
      // deploy without it and should not be sent a forbidden policy read.
      if (permissions?.deploy === false || permissions?.sandboxPolicyRead === false) {
        return false;
      }
      const view = await request(`${path}/sandbox-policy/networking`, { expectedStatus: 200 });
      const policy = repositoryPolicyFrom(view, namespaceId, agent.id);
      if (!policy) {
        throw new Error("Could not check saved GitHub access.");
      }
      return policy.grants !== undefined;
    }
    if (firstGitHubDraft && !reviewRepositories) {
      try {
        const scoped = await hasRepositoryPolicy();
        if (generation === detailsGeneration) {
          reviewRepositories = scoped;
        }
      } catch (cause) {
        if (requestFailure(cause).status === 401) {
          context.onExpired();
          return;
        }
        deployReloadMessage =
          "Could not check saved GitHub access. Reload this draft before deploying.";
      }
      if (!context.isCurrent() || generation !== detailsGeneration || deleting) {
        return;
      }
    }
    let deployFeedbackIsCredentialRefusal = false;
    // A refusal only Kubernetes Compute gives, with its step (checkComputeEntryKeys).
    let computeEntryKeyRefusal: { readonly message: string; readonly step: string } | null = null;
    let computeEntryKeyChecking = false;
    let computeEntryKeyValues: unknown;
    const modePermission = element("p", { className: "hint" });
    const managedMode: DraftDetails["managedMode"] = {
      value: document.createTextNode(agent.gatewayManagedMode ? "On" : "Off"),
      action: null,
      control: null,
    };
    let proxyDirty = false;
    let proxyUnknown = false;
    const proxyValue = document.createTextNode(agent.networkProxy?.url ?? "None");
    const proxyCredential = document.createTextNode(
      agent.networkProxy?.credentialSourceId ?? "None",
    );
    const proxyFeedback = element("p", { className: "hint", role: "status" });
    const proxyPermission = element("p", { className: "hint" });
    const proxyFields = createNetworkProxyFields({
      context,
      id: "agent-network-proxy",
      ...(agent.networkProxy === undefined ? {} : { initial: agent.networkProxy }),
      onChange: syncProxyEdit,
    });
    const proxyReload = button("Reload draft", () => void reloadDraftInPlace(context, {}), {
      hidden: true,
    });
    const proxySave = button("Save Network proxy for next deployment", () => void saveProxy());
    const proxyCancel = button("Cancel proxy edits", () => {
      proxyFields.reset(agent.networkProxy);
      proxyFeedback.textContent = "";
    });
    const proxyClear = button("Clear proxy for next deployment", () => {
      proxyFields.reset(undefined);
      void saveProxy();
    });
    const proxyControl = element(
      "section",
      // The card that holds this editor on the Configuration tab has the heading.
      { className: "network-proxy-editor" },
      proxyFields.node,
      proxyPermission,
      element(
        "div",
        { className: "form-actions" },
        proxySave,
        proxyCancel,
        proxyClear,
        proxyReload,
      ),
      proxyFeedback,
    );
    const networkProxy: DraftDetails["networkProxy"] = {
      value: proxyValue,
      credential: proxyCredential,
      control: proxyControl,
    };
    function syncProxyEdit() {
      const previousBlock = networkProxyNavigationBlock;
      const draft = proxyFields.draft();
      proxyDirty =
        proxyFields.input.value !== (agent.networkProxy?.url ?? "") ||
        draft.credentialSourceId !== agent.networkProxy?.credentialSourceId;
      if (proxyDirty && proxyFeedback.dataset.tone === "success") {
        proxyFeedback.textContent = "";
        setStatusTone(proxyFeedback, null);
      }
      if (proxyUnknown) {
        networkProxyNavigationBlock =
          "Reload the draft before changing or deploying the Network proxy.";
      } else if (networkProxySaving) {
        networkProxyNavigationBlock = "Wait for the Network proxy save to finish.";
      } else if (proxyFields.selectingCredential || proxyDirty) {
        networkProxyNavigationBlock =
          "In Gateway channel proxy, save your changes or choose “Cancel proxy edits” to discard them.";
      } else {
        networkProxyNavigationBlock = null;
      }
      if (networkProxyNavigationBlock !== previousBlock) {
        networkProxy.refreshConfigurationSave?.();
      }
      updateNavigationControls();
      updateDeployControls();
    }
    async function saveProxy() {
      if (!canUpdateAgent()) {
        return;
      }
      let selection;
      try {
        selection = proxyFields.read();
      } catch (error) {
        proxyFields.showValidation(
          error instanceof Error ? error.message : "The Network proxy selection is invalid.",
        );
        return;
      }
      networkProxySaving = true;
      proxyFeedback.textContent = "";
      syncProxyEdit();
      try {
        const saved = agentForPage(
          await request(path, { method: "PATCH", body: { networkProxy: selection ?? null } }),
        );
        if ("configurationReadError" in saved || !sameValue(saved.networkProxy, selection)) {
          throw new Error("The Agent response did not confirm the Network proxy selection.");
        }
        if (context.isCurrent()) {
          agent = saved;
          proxyValue.textContent = agent.networkProxy?.url ?? "None";
          proxyCredential.textContent = agent.networkProxy?.credentialSourceId ?? "None";
          proxyUnknown = false;
          proxyFields.reset(agent.networkProxy);
          proxyFeedback.textContent = "Network proxy saved. Deploy a new version to apply it.";
          setStatusTone(proxyFeedback, "success");
        }
      } catch (error) {
        if (!context.isCurrent()) {
          return;
        }
        const failure = requestFailure(error);
        proxyUnknown = failure.status === undefined || failure.status >= 500;
        proxyReload.hidden = !proxyUnknown;
        if (proxyUnknown) {
          const reason = failure.status === 503 ? failure.serverMessage : undefined;
          proxyFeedback.textContent = reason
            ? `${reason} Reload this draft before continuing because the save outcome could not be confirmed.`
            : "The Network proxy may have been saved. Reload this draft before continuing.";
        } else {
          proxyFeedback.textContent = describeFailure(error, { mutation: true, form: true });
        }
        setStatusTone(proxyFeedback, "danger");
      } finally {
        networkProxySaving = false;
        syncProxyEdit();
      }
    }
    let authenticationForm: HTMLElement | undefined;
    let directCredentialsForm: HTMLElement | undefined;
    const retainedAuthentication = context.drafts.get("authentication") as
      AuthenticationDraft | undefined;
    // A member's save is finished when it saves and is never retained, so it holds nothing
    // (findings 2547, D748).
    let authenticationPending = Boolean(
      retainedAuthentication?.outcomeUnknown || retainedAuthentication?.savedAuthentication,
    );
    let managedGrantState: "checking" | "missing" | "clear" = "clear";
    // Authentication edits staged in Credentials but not yet saved.
    let authenticationUnsaved = false;
    const retainedDirect = context.drafts.get("directCredentials") as
      DirectCredentialsDraft | undefined;
    let directCredentialsUnsaved = Boolean(
      retainedDirect &&
      !retainedDirect.outcomeUnknown &&
      !sameValue(retainedDirect.rows, retainedDirect.originalRows),
    );
    if (retainedDirect?.outcomeUnknown) {
      directCredentialsSaveState = "uncertain";
    }
    const retainedEditor = context.drafts.get("configuration") as ConfigurationDraft | undefined;
    const draftEditorState = {
      dirty: Boolean(
        retainedEditor &&
        (retainedEditor.text !== retainedEditor.initialText ||
          !sameValue(
            retainedEditor.secretBindings ?? {},
            retainedEditor.initialSecretBindings ?? {},
          )),
      ),
      saving: false,
      outcomeUnknown: retainedEditor?.outcomeUnknown ?? false,
      reloadRequired: retainedEditor?.reloadRequired ?? false,
    };
    const retainedPlugins = context.drafts.get("plugins") as Partial<EditorState> | undefined;
    const pluginEditorState = {
      dirty: Boolean(retainedPlugins?.dirty),
      saving: false,
      outcomeUnknown: retainedPlugins?.outcomeUnknown ?? false,
      reloadRequired: retainedPlugins?.reloadRequired ?? false,
    };
    const runtimeAuth = agent.harnessAuth?.method === "runtime";
    // The carried choices apply once, to the panel built from the reread.
    const carriedSecrets =
      carriedChannelSources ??
      (context.drafts.get("channelCredentialSources") as CarriedChannelSources | undefined) ??
      null;
    carriedChannelSources = null;
    context.drafts.forget("channelCredentialSources");
    // Reload can leave the previous panel mounted while the new draft checks repository
    // policy. Its pickers and saves must never use denials for the new draft's bindings.
    const credentialAccess = () =>
      generation === detailsGeneration
        ? channelAccess(values)
        : {
            replace: null,
            reason: "Wait for the draft to finish updating before editing channel credentials.",
          };
    const credentials = !runtimeAuth
      ? createChannelCredentialsPanel({
          context,
          path,
          agent,
          configuration: snapshot,
          values,
          revisionsLoaded: revisionResult.status === "fulfilled",
          carried: carriedSecrets,
          sourceDiscoveryActive: selectedTab === "credentials",
          // Source bindings save the Configuration.
          readOnly: () => Boolean(credentialAccess().reason),
          readOnlyReason: () => credentialAccess().reason ?? "",
          bindingsToReplace: () => credentialAccess().replace,
          readConfiguration: readPreflight,
          onReadDenied: context.onProtectedReadDenied,
          onChange() {
            updateNavigationControls();
            updateDeployControls();
          },
          onConfigurationChange(configuration) {
            if (generation !== detailsGeneration) {
              observeUnshownDraft(configuration);
              return;
            }
            bindingCheck.observe(configuration, "save");
            viewedSnapshot = configuration;
            snapshot = configuration;
            values = configuration.values;
            renderDetailHeading();
            void checkComputeEntryKeys();
            updateDeployControls();
            // The answer's denied binding names describe the bindings before this save. Read it
            // again, so the panel and the Channels drawer stop asking to replace a binding the
            // save rebound (findings 2444, 2457), and Deploy names the Credential Sources now bound.
            void rereadPermissions("draft");
          },
          onReload: (carried = null) => {
            carriedChannelSources = carried;
            if (carried) {
              context.drafts.track("channelCredentialSources", () => carried);
              // Saved Secrets the reloaded draft references: nothing a reload would lose.
              context.drafts.unsavedWhen("channelCredentialSources", () => false);
            } else {
              context.drafts.forget("channelCredentialSources");
            }
            return reloadDraftInPlace(context, {
              saved: "Draft reloaded.",
              focus: ["Save channel credentials"],
            });
          },
        })
      : null;
    // Operator-managed credentials build no channel credentials panel to say so (finding 1525).
    const channelSourcesNote =
      runtimeAuth && carriedSecrets
        ? "Your channel Credential Source choices were not reapplied: this Agent now uses operator-managed credentials."
        : "";
    activeCredentials = credentials;
    function deployCredentialOperateReason() {
      const sourceIds = deniedConfigurationSourceIds();
      if (bindingCheck.reason) {
        return bindingCheck.reason;
      }
      return sourceIds.length
        ? `Deploying needs Credential Source operate on ${sourceIds.join(", ")}, which your access does not include. ${askAdministratorTo("grant it")}`
        : "";
    }
    function editedSubject() {
      if (selectedTab === "repositories") {
        return "repository access";
      }
      return selectedTab === "channels" ? "channel settings" : "Configuration";
    }
    function retainedConfigurationState() {
      const retained =
        selectedTab === "configuration"
          ? null
          : (context.drafts.get("configuration") as ConfigurationDraft | undefined);
      return {
        dirty: Boolean(retained && retained.text !== retained.initialText),
        reloadRequired: Boolean(retained?.outcomeUnknown || retained?.reloadRequired),
      };
    }
    const setupCredentials = !runtimeAuth
      ? button("Set up credentials", () => change("draft", "credentials"))
      : null;
    const deployAccessReason = () => {
      if (knownPermissions()?.deploy === false) {
        return AGENT_DEPLOY_DENIED;
      }
      return knownPermissions()?.configurationRead === false
        ? "Deploying requires Configuration read access."
        : undefined;
    };
    function deployIsDisabled() {
      const retainedConfiguration = retainedConfigurationState();
      return (
        deployPending ||
        sourceDestinationChecking ||
        (reviewRepositories &&
          (!repositoryReview || callerPermissions?.sandboxPolicyRead !== true)) ||
        proxyDirty ||
        proxyUnknown ||
        networkProxySaving ||
        Boolean(deployAccessReason()) ||
        Boolean(deployCredentialOperateReason()) ||
        authenticationSaveState !== "idle" ||
        directCredentialsSaveState !== "idle" ||
        Boolean(deployReloadMessage) ||
        authenticationPending ||
        managedGrantState !== "clear" ||
        authenticationUnsaved ||
        directCredentialsUnsaved ||
        retainedConfiguration.dirty ||
        retainedConfiguration.reloadRequired ||
        draftEditorState.dirty ||
        draftEditorState.saving ||
        draftEditorState.outcomeUnknown ||
        draftEditorState.reloadRequired ||
        pluginEditorState.dirty ||
        pluginEditorState.saving ||
        pluginEditorState.outcomeUnknown ||
        pluginEditorState.reloadRequired ||
        pluginApproversStale ||
        !agent.harnessAuth ||
        revisionResult.status !== "fulfilled" ||
        configurationRefusal() !== null ||
        computeEntryKeyChecking ||
        (!runtimeAuth && !credentials?.canDeploy())
      );
    }
    // OCC refuses to deploy a saved Configuration that fails one of its stored-row rules
    // (configurationSettingsRefusal: $include, a secrets.defaults alias, an unreadable gateway
    // password, workspace bootstrap, a retired setting, OpenClaw's sandbox, another spelling of the
    // codex or acpx plugin entry key; findings 2699, 2767, 2810, 3063, 3064, 3073, 3078, 3093),
    // then Compute admission's refusals: Kubernetes Compute's of another spelling of file-transfer
    // or a managed plugin key (finding 3077) or of a plugins setting that stops a Dedicated Codex
    // Gateway (finding 3105) or of a trusted-proxy allowlist or deviceAutoApprove (finding 3121),
    // each computeEntryKeyRefusal below, and one of a plugin
    // secret input OpenClaw cannot read (finding 3076), in that order and with this message, so the
    // draft says it before Deploy, with the Configuration step (findings 3076, 3086, 3090). Only
    // Kubernetes Compute refuses the plugin input, but the page does not know which Compute the
    // next version runs on, and the Gateway exits on that input on any Compute that ships the
    // plugin, so it holds Deploy on all. On SSH or Docker Compute that hold is stricter than OCC,
    // whose deploy admits the input there.
    function configurationRefusal(): { readonly message: string; readonly step: string } | null {
      const settings = configurationSettingsRefusal();
      if (settings !== null) {
        return settings;
      }
      if (computeEntryKeyRefusal !== null) {
        return computeEntryKeyRefusal;
      }
      const plugin = unreadablePluginSecretInput(values);
      return plugin === undefined
        ? null
        : {
            message: configurationSettingMessage(plugin.setting, plugin.requirement),
            step: "Fix the plugin secret input",
          };
    }
    // The refusals every Compute's deploy gives, before Compute admission: OCC's stored-row rules,
    // in deploy's order, so the page names the problem deploy's 400 names first (findings 3093,
    // 3101). Only deploy's model provider settings rule (validateModelProviderSettings), which
    // runs before these, stays server-only.
    function configurationSettingsRefusal(): {
      readonly message: string;
      readonly step: string;
    } | null {
      const problem = storedConfigurationProblem(values);
      return problem === undefined
        ? null
        : { message: problem.message, step: STORED_RULE_STEPS[problem.rule] };
    }
    // Kubernetes Compute alone also refuses another spelling of file-transfer or a managed catalog
    // plugin key (finding 3077); other Computes merge it and run. The page does not know which
    // Compute the next version runs on, so for a stored key in another spelling it asks Create
    // Agent's preflight, which runs the selected Compute's Configuration rules, as Create Agent
    // does for a Compute's refusal its capabilities do not report (finding 2427). Deploy holds
    // only when that preflight refuses one of those keys with the text deploy gives, so it never
    // holds a Configuration the Installation's Compute admits (finding 3090). A preflight that
    // gives no answer (no Agent create permission, a failed request, another refusal first)
    // holds nothing, and deploy stays the authority. The preflight needs Agent create, so a caller
    // the page knows cannot deploy or create Agents here skips it: the API would audit a 403 on
    // every load and save (finding 3094). An unknown answer still asks. Kubernetes Compute alone
    // also refuses a plugins setting on which a Dedicated Codex Gateway would not start (finding
    // 3096), so a Dedicated Codex draft with one asks the same way (finding 3105), and an invalid
    // gateway.auth.trustedProxy allowlist or deviceAutoApprove on any of its topologies (finding
    // 3032), so a draft stored with one before that rule asks too (finding 3121). Where it applies
    // the workspace node at runtime it refuses a Dedicated Codex draft without gateway.auth.password
    // (finding 3132), so a draft stored without one asks too (finding 3138).
    async function checkComputeEntryKeys() {
      const checked = values;
      computeEntryKeyValues = checked;
      computeEntryKeyRefusal = null;
      computeEntryKeyChecking = false;
      const refusals = new Map<string, string>();
      const plugins = responseFields(responseFields(checked).plugins);
      for (const key of Object.keys(responseFields(plugins.entries))) {
        const id = key.trim().toLowerCase();
        const problem = key === id ? undefined : pluginEntryKeyVariantProblem(checked, [id]);
        if (problem !== undefined) {
          refusals.set(
            configurationSettingMessage(problem.setting, problem.requirement),
            ENTRY_KEY_STEP,
          );
        }
      }
      const dedicatedCodex =
        executionMode === "dedicated" && configuredHarnessId(checked) === "codex";
      const codex = dedicatedCodex ? codexPluginPolicyProblem(plugins) : undefined;
      if (codex !== undefined) {
        refusals.set(
          configurationSettingMessage(codex.setting, codex.requirement),
          CODEX_PLUGIN_STEP,
        );
      }
      const password = dedicatedCodex ? workspaceNodeGatewayPasswordProblem(checked) : undefined;
      if (password !== undefined) {
        refusals.set(
          configurationSettingMessage(password.setting, password.requirement),
          GATEWAY_PASSWORD_STEP,
        );
      }
      const trustedProxy = responseFields(
        responseFields(responseFields(checked).gateway).auth,
      ).trustedProxy;
      const proxy =
        trustedProxy !== null && typeof trustedProxy === "object" && !Array.isArray(trustedProxy)
          ? trustedProxyIdentitiesProblem(trustedProxy as Readonly<Record<string, unknown>>)
          : undefined;
      if (proxy !== undefined) {
        refusals.set(
          configurationSettingMessage(proxy.setting, proxy.requirement),
          TRUSTED_PROXY_STEP,
        );
      }
      if (refusals.size === 0 || configurationSettingsRefusal() !== null) {
        return;
      }
      computeEntryKeyChecking = true;
      updateDeployControls();
      const [permissions, agentsCreate] = await Promise.all([
        latestPermissionsRead,
        context.agentsCreateAllowed?.().catch(() => undefined),
      ]);
      if (!context.isCurrent() || computeEntryKeyValues !== checked) {
        return;
      }
      if (permissions?.deploy === false || agentsCreate === false) {
        computeEntryKeyChecking = false;
        updateDeployControls();
        return;
      }
      let refusal: string | undefined;
      try {
        await request(`${namespacePath(namespaceId)}/agents/validate`, {
          method: "POST",
          readOnly: true,
          expectedStatus: 204,
          body: { configuration: { kind: "agent", values: checked } },
        });
      } catch (error) {
        refusal = requestFailure(error).serverMessage;
      }
      if (!context.isCurrent() || computeEntryKeyValues !== checked) {
        return;
      }
      computeEntryKeyChecking = false;
      const step = refusal === undefined ? undefined : refusals.get(refusal);
      computeEntryKeyRefusal =
        refusal !== undefined && step !== undefined ? { message: refusal, step } : null;
      updateDeployControls();
    }
    function updateDeployControls() {
      harnessControls.hidden = callerPermissions?.deploy !== true;
      harnessControls.toggleAttribute("inert", deployPending || sourceDestinationChecking);
      const channelCredentialsBusy = Boolean(credentials?.mutationPending());
      authenticationForm?.toggleAttribute(
        "inert",
        channelCredentialsBusy || directCredentialsSaveState !== "idle",
      );
      directCredentialsForm?.toggleAttribute(
        "inert",
        channelCredentialsBusy || authenticationSaveState !== "idle",
      );
      credentials?.section?.toggleAttribute(
        "inert",
        authenticationSaveState !== "idle" || directCredentialsSaveState !== "idle",
      );
      const retainedConfiguration = retainedConfigurationState();
      const access = agentSaveAccess();
      const saveReason = access.reason;
      const agentEditable = canUpdateAgent(access);
      if (managedMode.action && managedMode.control) {
        managedMode.control.hidden = callerPermissions?.update !== true;
        setText(modePermission, saveReason ?? "");
        setUnavailable(
          managedMode.action,
          !agentEditable ||
            deployPending ||
            Boolean(deployReloadMessage) ||
            Boolean(draftEditorNavigationBlock) ||
            proxyDirty ||
            proxyFields.selectingCredential ||
            networkProxySaving ||
            Boolean(credentials?.mutationPending()),
          modePermission,
        );
      }
      // A Configuration save or its recovery reload replaces the entire tab, including this editor.
      const configurationBusy =
        selectedTab === "configuration" &&
        (draftEditorState.saving ||
          draftEditorState.outcomeUnknown ||
          draftEditorState.reloadRequired);
      const proxyUnavailable =
        !agentEditable ||
        configurationBusy ||
        deployPending ||
        networkProxySaving ||
        proxyUnknown ||
        Boolean(deployReloadMessage) ||
        Boolean(credentials?.mutationPending());
      proxyFields.setDisabled(proxyUnavailable);
      proxyCancel.disabled =
        networkProxySaving ||
        proxyUnknown ||
        proxyFields.enrollmentPending ||
        (!proxyDirty && !proxyFields.selectingCredential);
      proxyClear.hidden = agent.networkProxy === undefined;
      proxyReload.disabled = networkProxySaving;
      if (configurationBusy && callerPermissions?.update === true) {
        proxyPermission.textContent = draftEditorState.saving
          ? "Wait for Configuration to finish saving."
          : "Reload the Configuration draft before editing the Network proxy.";
      } else if (callerPermissions?.update === true) {
        setText(proxyPermission, saveReason ?? "");
      } else if (callerPermissions?.update === false) {
        proxyPermission.textContent =
          "Agent update permission is required to change the Network proxy.";
      } else {
        proxyPermission.textContent = "Checking Agent update permission…";
      }
      setUnavailable(
        proxySave,
        proxyUnavailable || proxyFields.selectingCredential || !proxyDirty,
        proxyPermission,
      );
      setUnavailable(
        proxyClear,
        proxyUnavailable || proxyFields.enrollmentPending,
        proxyPermission,
      );
      const draftBlocksDeploy = deployIsDisabled();
      const deployUnavailable = draftBlocksDeploy;
      const rejectedAccess =
        !runtimeAuth && credentialRejected()
          ? credentialFixAccess(agent.harnessAuth, knownPermissions(), Boolean(bindingCheck.reason))
          : null;
      if (setupCredentials) {
        // A reader's card offers no editor's action; the status says why (finding 2421).
        setupCredentials.hidden =
          draftReadOnly() ||
          Boolean(rejectedAccess) ||
          selectedTab === "credentials" ||
          revisionResult.status !== "fulfilled" ||
          channelCredentialBlockReason(values) !== null ||
          (Boolean(agent.harnessAuth) &&
            !authenticationPending &&
            credentials?.canDeploy() === true);
        setupCredentials.disabled = deployPending || Boolean(draftEditorNavigationBlock);
      }
      const credentialReason = deployCredentialOperateReason();
      if (deployFeedbackIsCredentialRefusal) {
        // This alert follows the current Source permission answer, including a grant on refocus.
        setText(deployFeedback, credentialReason);
        deployFeedbackIsCredentialRefusal = Boolean(credentialReason);
      }
      let pendingDeploymentHint: string | null = null;
      if (!deployPending) {
        let deployMessage: string | undefined;
        const accessReason = deployAccessReason();
        if (accessReason) {
          deployMessage = accessReason;
        } else if (credentialReason) {
          // A refused deployment's alert already says it.
          const deployReason =
            deployFeedback.textContent === credentialReason ? "" : credentialReason;
          deployMessage = rejectedAccess
            ? [modelCredentialRejectedReadOnly(rejectedAccess), deployReason]
                .filter(Boolean)
                .join(" ")
            : deployReason;
        } else if (reviewRepositories && callerPermissions?.sandboxPolicyRead !== true) {
          deployMessage = "Reading the saved GitHub access requires SandboxPolicy read.";
        } else if (reviewRepositories && !repositoryReview) {
          deployMessage = "Review saved GitHub access before deploying.";
        } else if (deployReloadMessage) {
          deployMessage = deployReloadMessage;
        } else if (sourceDestinationChecking) {
          deployMessage = "Checking Credential Source destination…";
        } else if (authenticationSaveState === "saving") {
          deployMessage = "Wait for the authentication save to finish before deploying.";
        } else if (directCredentialsSaveState === "saving") {
          deployMessage = "Wait for the direct API credentials save to finish before deploying.";
        } else if (authenticationSaveState === "uncertain") {
          deployMessage = "Authentication may have been saved. Reload this draft before deploying.";
        } else if (directCredentialsSaveState === "uncertain") {
          deployMessage =
            "Direct API credentials may have been saved. Reload this draft before deploying.";
        } else if (proxyUnknown) {
          deployMessage = "Reload the Network proxy draft before deploying.";
        } else if (networkProxySaving) {
          deployMessage = "Wait for the Network proxy save before deploying.";
        } else if (proxyDirty) {
          deployMessage = "Save or cancel Network proxy edits before deploying.";
        } else if (managedGrantState === "checking") {
          deployMessage = CHECKING_CREDENTIAL_ACCESS;
        } else if (managedGrantState === "missing") {
          deployMessage = "Confirm authentication access in Credentials before deploying.";
        } else if (authenticationPending) {
          deployMessage = "Confirm authentication access in Credentials before deploying.";
        } else if (authenticationUnsaved) {
          deployMessage =
            "Save or reload the authentication source in Credentials before deploying.";
        } else if (directCredentialsUnsaved) {
          deployMessage = "Save or reload direct API credentials in Credentials before deploying.";
        } else if (retainedConfiguration.reloadRequired) {
          deployMessage = "Reload the Configuration draft before deploying.";
        } else if (retainedConfiguration.dirty) {
          deployMessage = "Save or cancel Configuration edits before deploying.";
        } else if (draftEditorState.outcomeUnknown) {
          deployMessage = `Reload this draft before deploying because the last ${editedSubject()} save outcome is unknown.`;
        } else if (draftEditorState.reloadRequired) {
          deployMessage = "Reload this draft before deploying.";
        } else if (draftEditorState.saving) {
          deployMessage = `Wait for ${editedSubject()} save to finish before deploying.`;
        } else if (draftEditorState.dirty) {
          deployMessage = `Save or cancel ${editedSubject()} edits before deploying.`;
        } else if (pluginEditorState.outcomeUnknown) {
          deployMessage =
            "Refresh this Agent before deploying because the last plugin save outcome is unknown.";
        } else if (pluginEditorState.reloadRequired) {
          deployMessage = "Reload plugin selections before deploying.";
        } else if (pluginEditorState.saving) {
          deployMessage = "Wait for plugin selections to finish saving before deploying.";
        } else if (pluginApproversStale) {
          deployMessage =
            "Default plugin approvers changed. Reload plugin selections before deploying.";
        } else if (pluginEditorState.dirty) {
          deployMessage = access.reason
            ? "Unsaved plugin changes block deployment. If you lack permission to save, the Console may discard them while Plugins is open. Select Refresh to check access again, then return to Plugins."
            : "Save or discard plugin changes before deploying.";
        } else if (deployFeedback?.textContent) {
          deployMessage = "";
        } else if (configurationRefusal() !== null) {
          deployMessage = configurationRefusal()?.message ?? "";
        } else if (computeEntryKeyChecking) {
          // A check that settles within 250 ms never shows this text, as for credential access.
          setDelayedText(deployStatus, "", CHECKING_COMPUTE_CONFIGURATION);
        } else if (revisionResult.status !== "fulfilled") {
          deployMessage = "Version history is required before deploying this new version.";
        } else if (!agent.harnessAuth) {
          deployMessage =
            "Select a harness authentication source in Credentials before deployment.";
        } else if (runtimeAuth) {
          // An operator checks this credential on the runtime host.
          deployMessage = credentialRejected()
            ? `${PREVIOUS_DEPLOYMENT_AUTH_FAILURE}. Ask an operator to check that the credential is available on the runtime host and can use the selected model before deploying again.`
            : "Configured on the runtime host; OpenClaw Enterprise does not check it. Gateway readiness does not confirm model access.";
        } else {
          const gate =
            credentials?.deployGateMessage() ?? "Credential readiness could not be confirmed.";
          // Secret values can change in place. Warn about the failed authentication without
          // blocking deployment or saying the draft is ready.
          // Channel edit access does not grant access to change the Agent's authentication source.
          const rejected = rejectedAccess
            ? modelCredentialRejectedReadOnly(rejectedAccess)
            : `${PREVIOUS_DEPLOYMENT_AUTH_FAILURE}. Check the model credential. If needed, update or replace it in Credentials before deploying again.`;
          const status = !credentialRejected()
            ? gate
            : gate === CREDENTIALS_READY
              ? rejected
              : `${gate} ${rejected}`;
          if (status === CHECKING_CREDENTIAL_ACCESS && !draftReadOnly()) {
            // A read that settles within 250 ms never shows this text (finding 2576).
            setDelayedText(deployStatus, "", status);
          } else {
            deployMessage =
              draftReadOnly() && status !== CREDENTIALS_READY && !credentialRejected()
                ? `${status} Your access does not include changing this version draft.`
                : status;
          }
        }
        if (deployMessage !== undefined) {
          if (deployMessage === CREDENTIALS_READY && !deployUnavailable) {
            pendingDeploymentHint = draftPendingDeploymentHint();
          }
          setText(
            deployStatus,
            channelsAccessUnconfirmed()
              ? "Could not check access to deploy this version."
              : (pendingDeploymentHint ?? deployMessage),
          );
        }
      }
      // An unavailable Deploy is described by the line that says why, or by a refused
      // deployment's alert when that line defers to it (finding D749), and stays in the Tab order
      // while one of them shows (finding 2878).
      const deployReason = deployStatus.textContent ? deployStatus : deployFeedback;
      setHidden(development.label, callerPermissions?.deploy === false);
      setHidden(development.help, callerPermissions?.deploy === false);
      setUnavailable(deploy, deployUnavailable, deployReason);
      // An empty visible history can hide earlier versions. Bindings can also be empty
      // with a saved policy, so the guidance describes the consequence conditionally.
      const showRepositoryWarning =
        !deployUnavailable &&
        !reviewRepositories &&
        !automaticGit &&
        callerPermissions?.deploy === true &&
        callerPermissions.sandboxPolicyRead &&
        isDedicatedCodex(values) &&
        visibleRevisions.length === 0 &&
        !currentRevisionId &&
        currentRuntimeState === "stopped" &&
        formerCurrent.size === 0 &&
        !acceptedHiddenVersion(0);
      setHidden(repositoryDeploymentWarning, !showRepositoryWarning);
      const deployDescription = showRepositoryWarning
        ? FIRST_REPOSITORY_DEPLOYMENT_WARNING
        : pendingDeploymentHint;
      if (deploy.ariaDescription !== deployDescription) {
        deploy.ariaDescription = deployDescription;
      }
      updateChecklist();
    }
    // The draft still uses the authentication source from the failed deployment.
    function credentialRejected() {
      return (
        latestDeploymentRecord?.error?.code === "RUNTIME_AUTHENTICATION_FAILED" &&
        latestRevisionDetail !== null &&
        "harnessAuth" in latestRevisionDetail &&
        latestRevisionDetail.id === visibleRevisions[0]?.id &&
        JSON.stringify(latestRevisionDetail.harnessAuth) === JSON.stringify(agent.harnessAuth)
      );
    }
    // The next step's checklist (UX spec 3.7): each step is done or still open, with one muted
    // detail line. The authentication step stays open if the draft uses the same source.
    const checklistSteps = [
      "Edit and save Configuration, plugins, or Channels",
      "Check authentication and credentials",
      "Deploy the saved draft",
    ].map((text) => {
      const state = element("span", { className: "visually-hidden" });
      const detail = element("span", { className: "checklist-detail" });
      const item = element(
        "li",
        {},
        element("span", { className: "checklist-mark", "aria-hidden": "true" }),
        element("span", { className: "checklist-text" }, state, text, detail),
      );
      return { item, state, detail };
    });
    const checklist = element(
      "ol",
      // list-style: none drops list semantics in some screen readers; keep them.
      { className: "checklist", role: "list" },
      ...checklistSteps.map((step) => step.item),
    );
    const confirmation = element("p", { className: "hint", role: "status" });
    const adjustRepositories = hasRepositoryPermissions(values)
      ? versionLink("Edit repository permissions", "draft", "repositories", { permissions: true })
      : versionLink("Open draft repositories", "draft", "repositories");
    const reviewAccess = button("Review saved GitHub access", async () => {
      const generation = repositoryReviewGeneration;
      const current = () =>
        context.isCurrent() &&
        reviewAccess.isConnected &&
        generation === repositoryReviewGeneration;
      reviewAccess.disabled = true;
      try {
        const view = await request(`${path}/sandbox-policy/networking`, { expectedStatus: 200 });
        if (!current()) {
          return;
        }
        repositoryReview = repositoryReviewFrom(view, namespaceId, agent.id);
        if (!repositoryReview) {
          deployFeedback.textContent =
            "The saved GitHub access could not be confirmed. Check this Agent’s policy before deploying.";
          return;
        }
        deployFeedback.textContent = "";
        updateDeployControls();
        confirmation.tabIndex = -1;
        confirmation.focus();
      } catch (cause) {
        if (!current()) {
          return;
        }
        if (requestFailure(cause).status === 401) {
          context.onExpired();
        } else {
          deployFeedback.textContent = rejectionMessage(cause);
        }
      } finally {
        reviewAccess.disabled = false;
      }
    });
    const draftActionsHeading = element("h2", {}, "Prepare this version");
    function setStep(
      step: (typeof checklistSteps)[number] | undefined,
      done: boolean,
      detail: string,
    ) {
      if (!step) {
        return;
      }
      const value = done ? "done" : "pending";
      if (step.item.dataset.state !== value) {
        step.item.dataset.state = value;
        step.state.textContent = done ? "Done: " : "Not done: ";
      }
      setText(step.detail, detail);
    }
    function updateChecklist() {
      // A caller who can change nothing here and cannot deploy gets no editor's checklist
      // (finding 2421); Deploy says why it is disabled.
      const reader = draftReadOnly() && callerPermissions?.deploy === false;
      checklist.hidden = reader;
      adjustRepositories.hidden = selectedTab === "repositories";
      const canReview = reviewRepositories && callerPermissions?.sandboxPolicyRead === true;
      confirmation.hidden = !canReview || !repositoryReview;
      reviewAccess.hidden = !canReview || Boolean(repositoryReview);
      if (canReview && repositoryReview) {
        const label =
          repositoryReview === linkedOnLoad?.repositoryReview
            ? "GitHub access saved at creation"
            : "Saved GitHub access";
        const grants = repositoryReview.grants
          .map((grant) => {
            const { repository, access } = grant;
            const level = githubAccessLabel(access);
            const restrictions = repositoryRestrictionText(grant);
            return `${repository} (${level}${restrictions ? ` · ${restrictions}` : ""})`;
          })
          .join(", ");
        setText(confirmation, `${label}: ${grants || "No repository grants"}`);
      } else {
        setText(confirmation, "");
      }
      setText(draftActionsHeading, reader ? "Version draft" : "Prepare this version");
      const retainedConfiguration = retainedConfigurationState();
      const saving = draftEditorState.saving || pluginEditorState.saving;
      const reload =
        draftEditorState.outcomeUnknown ||
        draftEditorState.reloadRequired ||
        pluginEditorState.outcomeUnknown ||
        pluginEditorState.reloadRequired ||
        pluginApproversStale ||
        retainedConfiguration.reloadRequired ||
        Boolean(deployReloadMessage);
      const unsaved =
        draftEditorState.dirty || pluginEditorState.dirty || retainedConfiguration.dirty;
      const refusal = configurationRefusal();
      setStep(
        checklistSteps[0],
        !saving && !reload && !unsaved && refusal === null,
        `${saving ? "Saving…" : reload ? "Reload this draft" : unsaved ? "Unsaved changes" : (refusal?.step ?? "Saved")} · Configuration ${snapshot.id} · generation ${snapshot.generation}`,
      );
      const rejected = credentialRejected();
      const authenticationReady =
        Boolean(agent.harnessAuth) &&
        authenticationSaveState === "idle" &&
        !authenticationPending &&
        managedGrantState === "clear" &&
        !authenticationUnsaved &&
        (runtimeAuth || Boolean(credentials?.credentialsReady()));
      setStep(
        checklistSteps[1],
        authenticationReady && !rejected,
        !agent.harnessAuth
          ? "No harness authentication selected"
          : rejected
            ? PREVIOUS_DEPLOYMENT_AUTH_FAILURE
            : authenticationReady
              ? `Saved · ${harnessAuthDescription(agent.harnessAuth)}`
              : authenticationSaveState === "saving" || credentials?.isSaving()
                ? "Saving…"
                : authenticationSaveState === "uncertain"
                  ? "Reload this draft"
                  : "Finish in Credentials",
      );
      setStep(checklistSteps[2], false, requestedDestination());
    }
    refreshDeployControls = updateDeployControls;
    const previousRevision =
      visibleRevisions.find((revision) => revision.id === currentRevisionId) ?? visibleRevisions[0];
    const retainedHarnessRevision =
      previousRevision?.harness?.overrides === undefined ? undefined : previousRevision;
    const harnessChoice = element(
      "select",
      {},
      element("option", { value: "default" }, "Use Installation default"),
      ...(retainedHarnessRevision
        ? [
            element(
              "option",
              { value: "retain" },
              `Retain v${retainedHarnessRevision.revision} requested overrides`,
            ),
          ]
        : []),
      element("option", { value: "custom" }, "Override model provider"),
    );
    harnessChoice.value = retainedHarnessRevision ? "retain" : "default";
    const providerUrl = element("input", {
      type: "url",
      placeholder: "https://models.example.com/v1",
    });
    const providerProtocol = element(
      "select",
      {},
      element("option", { value: "openai-responses" }, "Responses"),
      element("option", { value: "openai-completions" }, "Completions"),
    );
    const providerSearch = element("input", { type: "checkbox" });
    const providerFields = element(
      "div",
      { hidden: true },
      field({ label: "Provider base URL", control: providerUrl }),
      field({ label: "Provider protocol", control: providerProtocol }),
      field({ label: "Supports standalone web search", control: providerSearch }),
      element(
        "p",
        { className: "hint" },
        "Overrides require an API-key Credential Source authorized for this destination. Existing network restrictions apply.",
      ),
    );
    function requestedHarnessOverrides(): Record<string, unknown> {
      if (harnessChoice.value === "retain") {
        const overrides = retainedHarnessRevision?.harness.overrides;
        if (overrides === undefined) {
          throw new Error(
            "The previous version's requested overrides are unavailable. Choose the Installation default or enter an override.",
          );
        }
        return overrides;
      }
      if (harnessChoice.value === "custom") {
        return {
          modelProvider: {
            protocol: providerProtocol.value,
            baseUrl: providerUrl.value,
            supportsStandaloneWebSearch: providerSearch.checked,
          },
        };
      }
      return {};
    }
    function requestedDestination(): string {
      if (harnessChoice.value === "custom") {
        return providerUrl.value
          ? `Requested destination: ${providerUrl.value}`
          : "Enter a provider URL in Harness destination.";
      }
      const retained = retainedHarnessRevision?.harness.overrides?.modelProvider;
      return harnessChoice.value === "retain" &&
        typeof retained === "object" &&
        retained !== null &&
        "baseUrl" in retained
        ? `Requested destination: ${String(retained.baseUrl)}`
        : "Use the Installation default at deployment.";
    }
    for (const control of [harnessChoice, providerUrl, providerProtocol, providerSearch]) {
      control.addEventListener("input", () => {
        providerFields.hidden = harnessChoice.value !== "custom";
        updateChecklist();
      });
    }
    const sourceDestinationHint = element("p", { className: "hint", hidden: true });
    const harnessSettingsField = field({ label: "Harness settings", control: harnessChoice });
    const harnessControls = element(
      "details",
      { className: "card agent-harness-settings" },
      element("summary", {}, "Harness destination"),
      harnessSettingsField,
      providerFields,
      sourceDestinationHint,
      element(
        "p",
        { className: "hint" },
        "Deployment validates the request and saves the resolved settings in the new version.",
      ),
    );
    const development = developmentOption();
    const deployStatus = element("p", { className: "muted", role: "status" });
    const deployFeedback = statusBlock("danger", null, null);
    const deploy = button(
      "Deploy new version",
      async () => {
        deployFeedbackIsCredentialRefusal = false;
        deployFeedback.textContent = "";
        deploy.disabled = true;
        deploy.removeAttribute("aria-description");
        deployPending = true;
        setHidden(repositoryDeploymentWarning, true);
        deployInFlight = true;
        content.toggleAttribute("inert", true);
        updateNavigationControls();
        // One status for the whole request, shown only if it outlasts 250 ms; it takes focus
        // from the disabled button so a keyboard reader is not dropped to the page (finding 1619).
        deployStatus.replaceChildren(
          element("span", { className: "delayed-status" }, "Deploying…"),
        );
        focusSaveOutcome(draftActions, [], deployStatus);
        let submitted = false;
        try {
          const harnessOverrides = requestedHarnessOverrides();
          const freshAgent = await readAgent();
          if (!context.isCurrent()) {
            return;
          }
          assertReadableConfiguration(freshAgent);
          if (!freshAgent.harnessAuth) {
            deployFeedback.textContent =
              "Select a harness authentication source in Credentials before deployment.";
            return;
          }
          const freshConfig = await readConfiguration(freshAgent.configurationId);
          if (!context.isCurrent()) {
            return;
          }
          if (
            freshAgent.configurationId !== snapshot.id ||
            JSON.stringify(freshAgent.harnessAuth) !== JSON.stringify(agent.harnessAuth) ||
            freshConfig.generation !== snapshot.generation
          ) {
            deployReloadMessage =
              "Configuration or authentication changed. Reload this draft before deploying.";
            return;
          }
          if (
            freshAgent.executionMode !== agent.executionMode ||
            freshAgent.gatewayManagedMode !== agent.gatewayManagedMode ||
            freshAgent.backendId !== agent.backendId ||
            pluginApproversStale ||
            !sameValue(freshAgent.pluginApprovers, draftApprovers) ||
            JSON.stringify(freshAgent.plugins ?? {}) !== JSON.stringify(agent.plugins ?? {})
          ) {
            deployReloadMessage = "Agent settings changed. Reload this draft before deploying.";
            return;
          }
          if (!sameValue(freshAgent.repositoryAccess, agent.repositoryAccess)) {
            deployReloadMessage = "Repository access changed. Reload this draft before deploying.";
            return;
          }
          // TODO: require an expected Agent version at deployment admission; a change
          // after this preflight can still race with the POST.
          const credentialBlockReason = channelCredentialBlockReason(freshConfig.values);
          if (credentialBlockReason !== null) {
            deployFeedback.textContent = credentialBlockReason;
            return;
          }
          if (
            freshAgent.harnessAuth.method !== "runtime" &&
            !hasRequiredChannelCredentials(freshConfig.values, freshConfig)
          ) {
            deployFeedback.textContent =
              "Channel credential bindings changed. Refresh this Agent before deploying.";
            return;
          }
          // A grant read that landed during these rereads can show a bound Secret the Agent may
          // not use, which the worker would refuse: ask the Credentials panel again (#3686 review).
          if (!runtimeAuth && credentials?.canDeploy() !== true) {
            deployFeedback.textContent =
              credentials?.deployGateMessage() ?? "Credential readiness could not be confirmed.";
            return;
          }
          if (managedGrantState !== "clear") {
            deployFeedback.textContent =
              "Confirm authentication access in Credentials before deploying.";
            return;
          }
          if (
            reviewRepositories &&
            (!repositoryReview || callerPermissions?.sandboxPolicyRead !== true)
          ) {
            return;
          }
          if (deployAccessReason() || deployCredentialOperateReason()) {
            return;
          }
          submitted = true;
          const requestedDevelopment = development.input.checked;
          development.input.checked = false;
          const revision = revisionForPage(
            await request(`${path}/deploy`, {
              method: "POST",
              body: {
                development: requestedDevelopment,
                harnessOverrides,
                // Adding a first policy need not change these bindings.
                ...(repositoryReview || firstGitHubDraft
                  ? { expectedRepositoryPolicyVersion: repositoryReview?.version ?? null }
                  : {}),
              },
            }),
          );
          if (
            !("configurationGeneration" in revision) ||
            revision.configurationId !== snapshot.id ||
            revision.configurationGeneration !== snapshot.generation
          ) {
            throw new Error("The admitted version could not be confirmed for this Configuration.");
          }
          let deployedForPath = deployedVersions.get(path);
          if (deployedForPath === undefined) {
            deployedForPath = new Map<string, number>();
            deployedVersions.set(path, deployedForPath);
          }
          deployedForPath.set(revision.id, revision.revision);
          if (context.isCurrent()) {
            deployInFlight = false;
            content.toggleAttribute("inert", false);
            updateNavigationControls();
            change(revision.id, "configuration");
          }
        } catch (error) {
          if (!context.isCurrent()) {
            return;
          }
          if (requestFailure(error).status === 401) {
            context.onExpired();
            return;
          }
          const failure = requestFailure(error);
          if (submitted && failure.status === 409) {
            if (reviewRepositories) {
              repositoryReview = undefined;
            } else if (firstGitHubDraft && failure.code === "RESOURCE_CONFLICT") {
              deployReloadMessage = "Reload this draft before deploying again.";
            }
          }
          if (submitted && failure.status === 403) {
            await rereadPermissions();
          }
          if (!context.isCurrent()) {
            return;
          }
          const credentialReason = deployCredentialOperateReason();
          deployFeedbackIsCredentialRefusal = Boolean(credentialReason);
          deployFeedback.textContent = credentialReason || deployFailureText(error, submitted);
          if (
            !submitted ||
            deployRefusedBeforeAdmission(error) ||
            refusedWriteStatuses.includes(requestFailure(error).status)
          ) {
            deployPending = false;
          } else {
            // The request ended, not necessarily the deployment. Keep Deploy disabled and let
            // the alert explain the unknown outcome instead of leaving “Deploying…” beside it.
            deployStatus.textContent = "";
          }
        } finally {
          if (context.isCurrent()) {
            deployInFlight = false;
            content.toggleAttribute("inert", false);
            updateNavigationControls();
            if (!submitted) {
              deployPending = false;
            }
            updateDeployControls();
            // A refused or failed request stays on this draft: focus returns to Deploy, or to
            // the message when Deploy stays disabled.
            if (document.activeElement === deployStatus) {
              focusSaveOutcome(
                draftActions,
                [deploy],
                deployFeedback.textContent ? deployFeedback : deployStatus,
              );
            }
          }
        }
      },
      // .primary stays for tests that find Deploy new version by it.
      { tone: "primary", className: "primary" },
    );
    if (context.installationAdmin === true) {
      const feedback = element("p", { className: "hint", role: "status" });
      const reload = button("Reload draft", () => void reloadDraftInPlace(context, {}), {
        hidden: true,
      });
      const actionLabel = () =>
        `Turn ${agent.gatewayManagedMode ? "off" : "on"} managed mode for next deployment`;
      const action = button(
        actionLabel(),
        async () => {
          if (!canUpdateAgent()) {
            return;
          }
          const previousBlock = showDraftEditorNavigationBlock;
          const hold = (text: string, saving = false) => {
            deployReloadMessage = text;
            draftEditorNavigationBlock = text || null;
            draftEditorSaving = saving;
            showDraftEditorNavigationBlock = text
              ? () => showLeaveNote(control, text, "end")
              : previousBlock;
            content
              .querySelector(".configuration-draft-editor")
              ?.toggleAttribute("inert", Boolean(text));
            updateNavigationControls();
            updateDeployControls();
          };
          feedback.textContent = "";
          setStatusTone(feedback, null);
          hold("Saving managed mode. Wait before deploying.", true);
          try {
            const savedAgent = agentForPage(
              await request(path, {
                method: "PATCH",
                body: { gatewayManagedMode: !agent.gatewayManagedMode },
              }),
            );
            if (typeof savedAgent.gatewayManagedMode !== "boolean") {
              throw new Error("The Agent response did not include managed mode.");
            }
            if (context.isCurrent()) {
              agent = savedAgent;
              managedMode.value.textContent = agent.gatewayManagedMode ? "On" : "Off";
              action.textContent = actionLabel();
              feedback.textContent = "Managed mode saved. Deploy a new version to apply it.";
            }
          } catch (error) {
            if (!context.isCurrent()) {
              return;
            }
            if (requestFailure(error).status === 401) {
              context.onExpired();
              return;
            }
            reload.hidden = refusedWriteStatuses.includes(requestFailure(error).status);
            feedback.textContent = reload.hidden
              ? rejectionMessage(refusedSave(error, "managedMode", true), true)
              : "Managed mode may have been saved. Reload this draft before continuing.";
            setStatusTone(feedback, "danger");
          } finally {
            if (context.isCurrent() && control.isConnected) {
              hold(reload.hidden ? "" : (feedback.textContent ?? ""));
              if (feedback.textContent) {
                focusSaveOutcome(control, [reload, action], feedback);
              }
            }
          }
        },
        { disabled: true },
      );
      // Its own card on the Configuration tab, below the collaboration and safety card. The
      // button is described by the hint, which says what turning managed mode off allows.
      action.setAttribute("aria-describedby", "gateway-managed-mode-hint");
      const control = element(
        "section",
        { className: "agent-card", hidden: true },
        element("h2", {}, "Gateway managed mode"),
        element(
          "p",
          { className: "hint", id: "gateway-managed-mode-hint" },
          GATEWAY_MANAGED_MODE_HINT,
        ),
        modePermission,
        element("div", { className: "form-actions" }, action, reload),
        feedback,
      );
      managedMode.action = action;
      managedMode.control = control;
    }
    void checkComputeEntryKeys();
    updateDeployControls();
    const draftActions = element(
      "section",
      { className: "card agent-draft-actions" },
      draftActionsHeading,
      !reviewRepositories && !automaticGit && hasRepositoryPermissions(values)
        ? element(
            "p",
            { className: "hint" },
            versionLink("Set repository permissions", "draft", "repositories"),
            currentRevisionId || visibleRevisions.length
              ? " for the next deployment."
              : " before the first deployment to control this Agent’s access.",
          )
        : null,
      checklist,
      reviewRepositories ? confirmation : null,
      reviewRepositories ? reviewAccess : null,
      reviewRepositories ? adjustRepositories : null,
      repositoryDeploymentWarning,
      // The status follows Deploy in reading order; on a wide screen it shows to its left.
      element(
        "div",
        { className: "card-actions" },
        setupCredentials,
        development.label,
        deploy,
        deployStatus,
      ),
      development.help,
      deployFeedback,
    );
    // A draft refreshed in place swaps its actions in one step (finding 1445).
    const shownActions = versionSummary.querySelector(":scope > .agent-draft-actions");
    if (shownActions) {
      shownActions.replaceWith(draftActions);
    } else {
      versionSummary.append(draftActions);
    }
    const shownHarness = versionSummary.querySelector(":scope > .agent-harness-settings");
    if (shownHarness) {
      shownHarness.replaceWith(harnessControls);
    } else {
      draftActions.insertAdjacentElement("afterend", harnessControls);
    }
    renderDetailHeading();
    if (harnessSourceId) {
      void (async () => {
        try {
          const permissions = await latestPermissionsRead;
          if (
            permissions?.deploy !== true ||
            !context.isCurrent() ||
            generation !== detailsGeneration
          ) {
            return;
          }
          const delivery = permissions.modelDelivery?.dedicatedModelDelivery;
          if (embeddedStartup || delivery === "direct" || delivery === "interceptor") {
            harnessChoice.querySelector('option[value="retain"]')?.remove();
            const custom = harnessChoice.querySelector<HTMLOptionElement>('option[value="custom"]');
            if (custom) {
              custom.disabled = true;
            }
            harnessChoice.value = "default";
            harnessSettingsField.hidden = true;
            providerFields.hidden = true;
            sourceDestinationHint.textContent = embeddedStartup
              ? "Embedded OpenClaw uses its saved Configuration. Model provider overrides are unavailable."
              : STARTUP_MODEL_DESTINATION_HINT;
            sourceDestinationHint.hidden = false;
            return;
          }
          if (delivery === undefined) {
            sourceDestinationHint.textContent =
              "Model credential delivery could not be checked. Refresh this Agent to check the available destination settings. Deployment validates the requested overrides.";
            sourceDestinationHint.hidden = false;
            return;
          }
          const sourcePath = `/namespaces/${encodeURIComponent(namespaceId)}/credential-sources/${encodeURIComponent(harnessSourceId)}`;
          const source = readCredentialSourceMetadata(await request(sourcePath), namespaceId);
          if (source?.id !== harnessSourceId) {
            throw new Error("The Credential Source metadata did not match the saved Source.");
          }
          if (!context.isCurrent() || generation !== detailsGeneration) {
            return;
          }
          if (source.modelPreset === "codex-pat" || source.oauthConsentKind === "builtin_codex") {
            harnessChoice.querySelector('option[value="retain"]')?.remove();
            harnessChoice.querySelector<HTMLOptionElement>('option[value="custom"]')!.disabled =
              true;
            harnessChoice.value = "default";
            const kind = source.modelPreset === "codex-pat" ? "PAT" : "OAuth";
            sourceDestinationHint.textContent = `This Codex ${kind} Source has a fixed destination. Model provider overrides are unavailable.`;
            sourceDestinationHint.hidden = false;
          }
        } catch (cause) {
          if (!context.isCurrent() || generation !== detailsGeneration) {
            return;
          }
          if (requestFailure(cause).status === 401) {
            context.onExpired();
            return;
          }
          sourceDestinationHint.textContent = `${namedDenial(cause) ?? "Credential Source metadata is unavailable."} Deployment will check whether the requested Harness destination is compatible.`;
          sourceDestinationHint.hidden = false;
        } finally {
          if (context.isCurrent() && generation === detailsGeneration) {
            sourceDestinationChecking = false;
            updateDeployControls();
          }
        }
      })();
    }
    return {
      get snapshot() {
        return snapshot;
      },
      get values() {
        return values;
      },
      draft: true,
      executionMode,
      credentials,
      channelSourcesNote,
      managedMode,
      networkProxy,
      setAuthenticationPending(pending) {
        authenticationPending = pending;
        updateDeployControls();
      },
      setManagedGrantState(form, state) {
        // A parked form still owns its read until the draft or the form is replaced.
        if (
          !context.isCurrent() ||
          deleting ||
          generation !== detailsGeneration ||
          form !== authenticationForm
        ) {
          return false;
        }
        managedGrantState = state;
        updateDeployControls();
        return true;
      },
      setAuthenticationUnsaved(unsaved) {
        if (authenticationUnsaved !== unsaved) {
          authenticationUnsaved = unsaved;
          updateDeployControls();
        }
      },
      setDirectCredentialsUnsaved(unsaved) {
        if (directCredentialsUnsaved !== unsaved) {
          directCredentialsUnsaved = unsaved;
          updateDeployControls();
        }
      },
      setDraftEditorState(nextState) {
        Object.assign(draftEditorState, nextState);
        draftEditorSaving = Boolean(draftEditorState.saving);
        draftEditorNavigationBlock = draftEditorState.outcomeUnknown
          ? "Outcome unknown. Reload this draft before leaving the editor."
          : draftEditorState.reloadRequired
            ? "Reload this draft before leaving the editor."
            : draftEditorState.saving
              ? `Wait for ${editedSubject()} save to finish before leaving the editor.`
              : draftEditorState.dirty && selectedTab === "repositories"
                ? `Save or cancel ${editedSubject()} edits before leaving this tab.`
                : null;
        updateNavigationControls();
        updateDeployControls();
      },
      setAuthenticationSaveState(nextState) {
        authenticationSaveState = nextState;
        updateNavigationControls();
        updateDeployControls();
      },
      setDirectCredentialsSaveState(nextState) {
        directCredentialsSaveState = nextState;
        updateNavigationControls();
        updateDeployControls();
      },
      setAuthenticationForm(form) {
        authenticationForm = form;
        updateDeployControls();
      },
      setDirectCredentialsForm(form) {
        directCredentialsForm = form;
        updateDeployControls();
      },
      setPluginEditorState(nextState) {
        Object.assign(pluginEditorState, nextState);
        draftEditorSaving = Boolean(pluginEditorState.saving);
        draftEditorNavigationBlock = pluginEditorState.outcomeUnknown
          ? "Outcome unknown. Reload this Agent before leaving plugin selections."
          : pluginEditorState.reloadRequired
            ? "Reload plugin selections before leaving this tab."
            : pluginEditorState.saving
              ? "Wait for plugin selections to finish saving before leaving this tab."
              : null;
        updateNavigationControls();
        updateDeployControls();
      },
    };
  }

  // A saved draft refreshes in place: one read of its Configuration rebuilds the draft's state
  // and the shown tab, keeping the reader's place. Re-navigating to the same URL collapsed the
  // page to its summary, made about 12 reads, scrolled to the top and dropped focus with no
  // saved message (finding 1445). `focus` names the button that takes focus afterwards.
  async function refreshDraftInPlace({
    agent: value = null,
    saved = "",
    focus = null,
  }: DraftRefresh = {}) {
    if (deleting) {
      // Delete took the editors: there is nothing to rebuild, and a settled save no longer holds
      // the page (finding 2125).
      draftEditorNavigationBlock = null;
      networkProxyNavigationBlock = null;
      networkProxySaving = false;
      draftEditorSaving = false;
      authenticationSaveState = "idle";
      directCredentialsSaveState = "idle";
      if (context.isCurrent()) {
        updateNavigationControls();
      }
      return;
    }
    const freshAgent = value ? agentForPage(value) : null;
    if (freshAgent && freshAgent.configurationId !== agent.configurationId) {
      // The draft now edits another Configuration; reload the page for it.
      context.navigate(target("draft", selectedTab), namespaceId, true);
      return;
    }
    const owner = Symbol();
    refreshingDraft = owner;
    updateNavigationControls();
    try {
      await refreshDraft(freshAgent, saved, focus);
    } finally {
      if (refreshingDraft === owner) {
        refreshingDraft = null;
        if (context.isCurrent()) {
          updateNavigationControls();
        }
      }
    }
  }

  // Reload draft rereads the Agent, then refreshes in place. The read goes through the tab's
  // request, so a tab left mid-read is rebuilt rather than retained; a failed read reloads the
  // page as before.
  async function reloadDraftInPlace(
    tabContext: DetailContext,
    options: Omit<DraftRefresh, "agent">,
  ) {
    if (refreshingDraft !== null) {
      return;
    }
    // Tabs and versions wait from the click, not only once the reread is back.
    const owner = Symbol();
    refreshingDraft = owner;
    updateNavigationControls();
    const tab = mountedTab;
    const current = () => tabContext.isCurrent() && mountedTab === tab && !deleting;
    let fresh;
    try {
      fresh = await readAgent(tabContext);
    } catch {
      fresh = null;
    }
    if (refreshingDraft !== owner) {
      return;
    }
    refreshingDraft = null;
    if (!current()) {
      if (context.isCurrent()) {
        updateNavigationControls();
      }
      return;
    }
    if (fresh) {
      await refreshDraftInPlace({ agent: fresh, ...options });
    } else {
      context.navigate(target("draft", selectedTab), namespaceId, true);
    }
  }

  // Every operate-gated control follows the newest answer read, without a reload: the Stop row,
  // the shown version's Run diagnostics, and Workspace editors, shown or parked (finding 2328).
  function applyOperateAnswer(allowed: boolean | undefined, read: number) {
    stopPanel.applyOperate(allowed, read);
    const focused = document.activeElement;
    versionRecord?.applyOperate(allowed);
    if (focused && versionEvidence.contains(focused) && focused.closest("[hidden]")) {
      tabControls.get(selectedTab)?.focus({ preventScroll: true });
    }
    mountedTab?.applyOperate?.(allowed);
    for (const tab of retainedTabs.values()) {
      tab.applyOperate?.(allowed);
    }
  }

  function rereadPermissions(source?: ForegroundAgentRecheck | "draft", firstDraft = false) {
    const recheck = source === "draft" ? undefined : source;
    const target = bindingCheck.begin();
    // A save receipt or refocus snapshot can predate another change to the same binding.
    const alreadyRead = source === "draft" || recheck?.draft !== undefined;
    // Keep saves blocked for the fresh answer. A first unbound draft has no Source to compare.
    const displayed = displayedDraft();
    const verifyDraft =
      displayed !== undefined &&
      (!alreadyRead ||
        Object.keys(target ?? {}).length > 0 ||
        (bindingCheck.reason !== undefined &&
          (!firstDraft || "configurationReadError" in displayed)));
    const reread = ++permissionsRereads;
    // The checking message and the answer can each move the tab. Measure just before
    // each redraw so scrolling while the request is in flight changes the next anchor.
    function anchorChannelsTab(phase: "checking" | "answer") {
      if (deleting || selected !== "draft" || selectedTab !== "channels") {
        return;
      }
      const tab = tabControls.get("channels");
      if (!tab) {
        return;
      }
      const { top, bottom } = tab.getBoundingClientRect();
      if (bottom <= 0 || top >= window.innerHeight) {
        return;
      }
      const checking = phase === "checking";
      const section = checking ? content.querySelector(".channels-section") : null;
      const height = section?.getBoundingClientRect().height;
      return () => {
        const redrawn = mountedTab;
        // Settled details release the panel's height hold in the preceding microtask.
        queueMicrotask(() => {
          if (
            !context.isCurrent() ||
            deleting ||
            redrawn?.id !== "channels" ||
            mountedTab !== redrawn ||
            redrawn.loading ||
            (checking ? permissionsRereads : appliedReread) !== reread
          ) {
            return;
          }
          // At the bottom, the shorter checking message can clamp the scroll range.
          // Reserve the space only on the temporary section replaced by the answer.
          if (height) {
            const pending = content.querySelector<HTMLElement>(".channels-section");
            if (pending && pending !== section) {
              pending.style.minHeight = `${height}px`;
            }
          }
          restoreVerticalPosition(top, tab);
        });
      };
    }
    if (!deleting && bindingCheck.reason) {
      const restore = channelsAccessUnconfirmed() ? anchorChannelsTab("checking") : undefined;
      refreshDeploymentGuidance();
      applyDraftAccess();
      restore?.();
    } else if (!deleting) {
      redrawConfigurationAccessViews();
    }
    const previous = latestPermissionsRead;
    if (recheck) {
      ++foregroundPermissionGeneration;
      pendingForegroundPermissionScope = recheck.isCurrent;
    }
    // Reads that predate admission stay superseded after the pending scope is cleared.
    const generation = foregroundPermissionGeneration;
    const foreground = pendingForegroundPermissionScope;
    const superseded = () =>
      generation !== foregroundPermissionGeneration ||
      (foreground !== undefined && reread < permissionsRereads);
    const apply = (permissions: Permissions, draft: Configuration | null = null) => {
      if (superseded()) {
        return latestPermissionsRead;
      }
      if (context.isCurrent() && (foreground?.() ?? true) && reread > appliedReread) {
        const restore =
          callerPermissions === unconfirmedPermissions || permissions === unconfirmedPermissions
            ? anchorChannelsTab("answer")
            : undefined;
        appliedReread = reread;
        callerPermissions = permissions;
        const newest = reread === permissionsRereads;
        interimPermissions = !bindingCheck.current(target, newest);
        const correlated =
          !verifyDraft ||
          (newest &&
            draft !== null &&
            !("configurationReadError" in draft) &&
            bindingCheck.observe(draft, "preflight") &&
            draft.generation === displayedDraft()?.generation);
        bindingCheck.answer(
          displayedDraft(),
          confirmedPermissions(),
          !interimPermissions,
          correlated,
        );
        // A deleting Agent shows only the deletion row. If the page opened in that state,
        // the editor, deployment controls and native admin view were never initialized.
        if (deleting) {
          deletion.applyDelete(permissions?.delete, reread);
          return callerPermissions;
        }
        agentSaveRead = newest ? Promise.resolve(permissions) : latestPermissionsRead;
        refreshDeploymentGuidance();
        applyDraftAccess();
        renderLatestDeployment();
        deletion.applyDelete(permissions?.delete, reread);
        applyOperateAnswer(permissions?.operate, reread);
        nativeAdmin.applyPermissions(permissions);
        restore?.();
      }
      return callerPermissions;
    };
    // Permission answers identify bindings by key. Compare against the saved draft
    // after the answer arrives, keeping other grants even when that comparison fails.
    async function applyAnswer(permissions: Permissions) {
      const current = () =>
        context.isCurrent() &&
        !deleting &&
        !superseded() &&
        (foreground?.() ?? true) &&
        reread === permissionsRereads;
      if (
        !verifyDraft ||
        !permissions.configurationRead ||
        context.deniedReads?.has(draftPath) ||
        !current()
      ) {
        return apply(permissions);
      }
      // This comparison must not replace the retained view's displayed draft signature.
      const draft = await request(draftPath, { expectedStatus: 200, revalidate: false }).then(
        (value) => identifiedConfiguration(value, agent.configurationId),
        (error: unknown) => {
          if (current()) {
            const { status } = requestFailure(error);
            if (status === 401) {
              context.onExpired();
            } else if (status === 403) {
              retireSaveRead(error, "You no longer have access to this Configuration.");
            }
          }
          return null;
        },
      );
      return apply(permissions, draft);
    }
    const read = readPermissions(true).then(applyAnswer, () => {
      if (superseded()) {
        return latestPermissionsRead;
      }
      if (foreground) {
        return apply(unconfirmedPermissions);
      }
      // Ordinary readers keep their previous answer. It cannot confirm a changed binding.
      if (
        bindingCheck.reason &&
        reread === permissionsRereads &&
        context.isCurrent() &&
        !deleting
      ) {
        bindingCheck.answer(displayedDraft(), null, bindingCheck.current(target, true));
        refreshDeploymentGuidance();
        applyDraftAccess();
      }
      return previous;
    });
    latestPermissionsRead = read;
    permissionsReadSettled = false;
    const settle = () => {
      if (latestPermissionsRead === read) {
        pendingForegroundPermissionScope = undefined;
        permissionsReadSettled = true;
      }
    };
    void read.then(settle, settle);
    return read;
  }

  async function refreshDraft(freshAgent: PageAgent | null, saved: string, focus: DraftFocus) {
    if (freshAgent) {
      agent = freshAgent;
      draftApprovers = freshAgent.pluginApprovers;
      pluginApproversStale = false;
      updateCurrentAgent(freshAgent, latestRevisionResult, viewedSnapshot);
    }
    if (bindingCheck.reason) {
      refreshDeploymentGuidance();
      applyDraftAccess();
    }
    const generation = ++detailsGeneration;
    const next = loadDetails(generation);
    // A serving change can redraw Credentials during the reread. Let it join this load
    // so it cannot supersede the confirmed save and strand the navigation controls.
    details = next;
    const data = await next;
    // Other tabs draw from the last answer and follow the reread (finding 2421), but Repositories
    // draws its editor only once the reread lands. Rebuilt before that, the tab was empty at the
    // focus step below: Cancel was not found, the tab strip took focus, the shortened page lost
    // the reader's place, and the editor drawn later showed no saved status (finding 2892).
    if (selectedTab === "repositories") {
      await agentSaveReady();
    }
    if (!context.isCurrent() || generation !== detailsGeneration || deleting || !data) {
      return;
    }
    settledDetails = next;
    if ("error" in data) {
      versionSummary.querySelector(":scope > .agent-draft-actions")?.remove();
      versionSummary.querySelector(":scope > .agent-harness-settings")?.remove();
      renderDetailHeading();
    }
    // The rebuilt editors start clean; nothing is saving any more.
    draftEditorNavigationBlock = null;
    networkProxyNavigationBlock = null;
    networkProxySaving = false;
    draftEditorSaving = false;
    authenticationSaveState = "idle";
    directCredentialsSaveState = "idle";
    // Tabs built from the previous draft state would drive its replaced controls.
    retainedTabs.clear();
    if (mountedTab) {
      mountedTab.reusable = false;
    }
    savedNotice = saved;
    // When a save collapses the editor, keep the cards below it in place if visible.
    // If they were farther down the page, keep them below the viewport (finding 1482).
    const anchorBottom = Math.min(
      versionLayout.getBoundingClientRect().bottom,
      globalThis.innerHeight,
    );
    // The first summary describes the Configuration. The channel proxy has its own summary.
    const modelKeyLink = () =>
      selected === "draft" && selectedTab === "configuration"
        ? content
            .querySelector("dl.configuration-summary")
            ?.querySelector<HTMLAnchorElement>(".secret-reference a[href]")
        : null;
    const key = modelKeyLink();
    const focusedKey = key === document.activeElement ? key : null;
    const focusedKeyUrl = focusedKey?.href;
    const keyBounds = focusedKey?.getBoundingClientRect();
    const keyWasInView = keyBounds && keyBounds.bottom > 0 && keyBounds.top < window.innerHeight;
    try {
      await renderTab();
    } finally {
      if (generation === detailsGeneration) {
        savedNotice = "";
        directCredentialsSavedNotice = "";
        directCredentialsSavedTone = null;
      }
    }
    if (!context.isCurrent() || generation !== detailsGeneration) {
      return;
    }
    // The permission reread can land after the rebuilt tab was drawn.
    redrawConfigurationAccessViews();
    const scrollDelta = versionLayout.getBoundingClientRect().bottom - anchorBottom;
    if (scrollDelta < 0) {
      globalThis.scrollBy({ top: scrollDelta, behavior: "instant" });
    }
    // `focus` may list fallbacks; the first enabled, shown match in the tab takes focus. A
    // Cancel that the rebuilt editor hides falls back to the tab (finding 2386).
    const labels = "error" in data ? ["Retry"] : [focus].flat();
    const named = [...content.querySelectorAll("button")].find(
      (candidate) =>
        labels.includes(candidate.textContent) &&
        !isUnavailable(candidate) &&
        !candidate.closest("[hidden]"),
    );
    const status = saved
      ? [...content.querySelectorAll<HTMLElement>('[role="status"]')].find(
          (node) => node.textContent === saved,
        )
      : null;
    let control: HTMLElement | undefined = named ?? tabControls.get(selectedTab);
    // The rebuild removed the focused link. Only follow the reader to that same destination.
    if (focusedKeyUrl && document.activeElement === document.body) {
      const link = modelKeyLink();
      if (link?.href === focusedKeyUrl && !isUnavailable(link)) {
        link.focus({ preventScroll: true });
        if (keyWasInView) {
          link.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
        }
      }
    }
    // Disabling Save or replacing its editor can leave focus on the body. Restore it then, but
    // don't take it back from a control the reader reached while saving.
    const focusMoved = Boolean(document.activeElement) && document.activeElement !== document.body;
    if (status && focusMoved) {
      // No control we focus names the status then, so it announces itself: a live region speaks
      // when its text changes after it is shown, not when it is inserted with it (finding 1641).
      announceAfterShown(status, saved);
    } else if (status && named) {
      // A status inserted with its text is rarely announced; the focused control names it.
      status.id = "draft-save-status";
      named.setAttribute("aria-describedby", status.id);
    } else if (status) {
      // A save that leaves nothing to save disables its own button; the status takes focus
      // instead of the tab bar above, which would scroll the reader away.
      status.tabIndex = -1;
      control = status;
    }
    if (!focusMoved) {
      control?.focus();
    }
  }

  function selectedVersionExists() {
    // After a stop or redeploy the page still knows its former current version existed.
    return (
      selected === currentRevisionId ||
      listedRevisions.has(selected) ||
      deployedHere(selected) ||
      formerCurrent.has(selected)
    );
  }

  function updateVersionDenial() {
    const exists = selectedVersionExists();
    setText(denialHeading, exists ? "Access to this version was denied" : UNLISTED_VERSION_HEADING);
    setText(denialReason, exists ? VERSION_READ_DENIED : VERSION_UNAVAILABLE);
  }

  function snapshotErrorPanel(cause: unknown, tabContext: DetailContext) {
    const error = requestFailure(cause);
    if (error.status === 401) {
      tabContext.onExpired();
      return element("div");
    }
    // A 403 or 404 alone cannot tell the reader whether a linked version exists.
    // Page Refresh rechecks access. Neither response offers Retry or a request ID.
    const settled = selected !== "draft" && (error.status === 403 || error.status === 404);
    let heading = "Configuration unavailable";
    let reason = message(cause, false, DRAFT_CONFIGURATION_NEED);
    if (error.code === "SAVED_CONFIGURATION_UNREADABLE") {
      heading = "Saved configuration unreadable";
    } else if (settled && error.status === 403) {
      updateVersionDenial();
      return versionDenial;
    } else if (settled && !selectedVersionExists()) {
      heading = UNLISTED_VERSION_HEADING;
      reason = VERSION_UNAVAILABLE;
    }

    function retry() {
      context.deniedReads?.forget(snapshotPath);
      context.navigate(target(selected, selectedTab), namespaceId, true);
    }

    return element(
      "section",
      { className: "state-panel", role: "alert" },
      element("h2", {}, heading),
      element("p", {}, reason),
      !settled && responseFields(cause).remembered === true
        ? element(
            "p",
            { className: "hint" },
            "This tab remembers the earlier denial. Retry checks your access again.",
          )
        : null,
      !settled && error.requestId ? requestIdLine(error.requestId) : null,
      settled ? null : button("Retry", retry),
    );
  }

  async function renderTab({
    activated = false,
    channelReceipt,
  }: { activated?: boolean; channelReceipt?: HTMLElement } = {}) {
    const refreshingWorkspace =
      !activated && selectedTab === "workspace" && mountedTab?.id === selectedTab;
    const resumeDrafts = context.suspendDrafts();
    if (mountedTab) {
      mountedTab.resumeDrafts = resumeDrafts;
      for (const input of content.querySelectorAll<HTMLInputElement>('input[type="password"]')) {
        if (input.value) {
          mountedTab.reusable = false;
          input.value = "";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
      if (mountedTab.reusable && !mountedTab.loading && mountedTab.pending === mountedTab.keeping) {
        mountedTab.nodes = [...content.childNodes];
        // Detaching the live editor keeps its selection but resets its internal scroll.
        const editor =
          mountedTab.id === "configuration"
            ? content.querySelector<HTMLTextAreaElement>("#configuration-json")
            : null;
        if (editor) {
          const { scrollTop, scrollLeft, scrollHeight } = editor;
          mountedTab.resumeDrafts = () => {
            resumeDrafts();
            // If lines rewrapped while away, the old offset can hide the selection.
            if (content.contains(editor) && editor.scrollHeight === scrollHeight) {
              editor.scrollTo(scrollLeft, scrollTop);
            }
          };
        }
        // Its editor's block note returns with it, not the last built tab's (finding 1962).
        mountedTab.showBlock = showDraftEditorNavigationBlock;
        retainedTabs.set(mountedTab.id, mountedTab);
      }
      mountedTab = null;
    }
    // A tab the reader chose keeps its strip where it was used: the version evidence above it
    // hides for Workspace and Logs and returns for the others (finding 1518). At the top of the
    // page the heading stays in view instead.
    const stripTop = activated && window.scrollY > 0 ? tabs.getBoundingClientRect().top : null;
    renderDetailHeading();
    // A Logs visit may have just been denied: the recovery stops offering its Logs link.
    if (activated && !recovery.section.hidden) {
      updateLatestDeployment();
    }
    deploymentPanels.hidden = selectedTab !== "deployment";
    versionRecord?.render();
    content.hidden = selectedTab === "deployment" || selectedTab === "";
    pageDisclosure.hidden =
      limitedAccess() || (selected !== "draft" && !["deployment", "access"].includes(selectedTab));
    deploymentAttention.hidden =
      selectedTab === "deployment" || !deploymentAttention.dataset.message;
    setLayoutShape();
    restoreVerticalPosition(stripTop);
    const tab = selectedTab;
    content.setAttribute("aria-labelledby", `${tabIds}-${tab}`);
    content.toggleAttribute(
      "data-restore-panel-focus",
      selected === "draft" && (tab === "channels" || tab === "plugins"),
    );
    // A serving change rebuilds Workspace files in place. Keep focus and scroll in the tab
    // strip while the panel is replaced.
    if (!refreshingWorkspace) {
      const focusInStrip = tabs.contains(document.activeElement);
      for (const [id, control] of tabControls) {
        control.setAttribute("aria-selected", String(id === tab));
        control.tabIndex = id === tab ? 0 : -1;
      }
      // History can select another tab while focus is in the strip; focus follows the selection,
      // so the focused tab is the one revealed and the Tab stop.
      if (focusInStrip && document.activeElement !== tabControls.get(tab)) {
        tabControls.get(tab)?.focus({ preventScroll: true });
      }
      revealSelectedTab();
    }
    refreshDeployControls();
    const currentDetails = details;
    if (currentDetails) {
      void currentDetails.then(
        (data) => {
          if (currentDetails === details && data && "credentials" in data) {
            data.credentials?.setSourceDiscoveryActive(selectedTab === "credentials");
          }
        },
        () => {}, // The selected tab owns the details error state.
      );
    }
    const retained = retainedTabs.get(tab);
    retainedTabs.delete(tab);
    if (retained?.nodes && retained.mutations === context.mutationVersion()) {
      mountedTab = retained;
      showDraftEditorNavigationBlock = retained.showBlock ?? showBlockInPanel;
      content.replaceChildren(...retained.nodes);
      // The deployment may have settled while this tab was parked.
      renderVersionNotice();
      retained.resumeDrafts?.();
      if (configureRepositories && tab === "repositories") {
        configureRepositories = false;
        content.querySelector<HTMLButtonElement>("#manage-repository-permissions")?.click();
      }
      // So may a permission answer that changes Configuration access (finding 2421).
      redrawConfigurationAccessViews();
      return;
    }
    showDraftEditorNavigationBlock = showBlockInPanel;
    const state: MountedTab = {
      id: tab,
      reusable: true,
      loading: true,
      pending: 0,
      keeping: 0,
      mutations: context.mutationVersion(),
    };
    mountedTab = state;
    const tabContext: DetailContext = {
      ...context,
      sourceListOwner: context,
      isCurrent: () => context.isCurrent() && mountedTab === state,
      isPageCurrent: () => context.isCurrent(),
      request: async (readPath, options) => {
        const read = (options?.method ?? "GET") === "GET";
        const keeps = options?.keepsTab === true;
        const showsOutcome = keeps || options?.showsOutcome === true;
        const unchanged = state.mutations === context.mutationVersion();
        state.pending += 1;
        if (keeps) {
          state.keeping += 1;
        }
        try {
          const reply = context.request(readPath, options);
          // The tab shows this write's outcome itself, so that write alone does not make it
          // stale: a second OAuth start after a poll or Cancel login is kept too (finding 2981).
          if (showsOutcome && unchanged) {
            state.mutations = context.mutationVersion();
          }
          const result = await reply;
          if (read) {
            allowedReads.add(readPath);
          }
          return result;
        } catch (error) {
          // The tab shows this write's refusal, as of an OAuth start: it stays reusable, so a
          // retry can still be kept (finding 2980).
          if (!showsOutcome) {
            state.reusable = false;
          }
          // Any tab's refusal of a read the page had the grant for, not only Logs', makes the next
          // tab change read the page again instead of reusing tabs read before (finding 2568).
          if (read && requestFailure(error).status === 403 && readHadGrant(readPath)) {
            accessChanged = true;
          }
          throw error;
        } finally {
          state.pending -= 1;
          if (keeps) {
            state.keeping -= 1;
          }
        }
      },
    };
    // Retain the panel's height during reads so loading does not jump the scroll position.
    content.style.minHeight = `${content.getBoundingClientRect().height}px`;
    content.replaceChildren();
    if (tab === "") {
      state.loading = false;
      content.style.minHeight = "";
      return;
    }
    if (tab === "deployment") {
      if (selected !== "draft") {
        const data = await (details ??= loadDetails());
        if (!tabContext.isCurrent() || deleting) {
          return;
        }
        if (data && "error" in data && !(limitedAccess() && snapshotUnavailable())) {
          versionEvidence.replaceChildren(snapshotErrorPanel(data.error, tabContext));
        }
      }
      state.reusable = false;
      state.loading = false;
      content.style.minHeight = "";
      return;
    }
    if (tab === "automations") {
      const automations = renderAgentAutomations(
        tabContext,
        path,
        () => currentRuntimeState === "running" && Boolean(currentRevisionId),
        callerPermissions?.operate,
        (writing) => {
          automationWrite = writing;
          if (context.isCurrent()) {
            updateNavigationControls();
          }
        },
      );
      state.applyOperate = automations.applyOperate;
      state.servingChanged = automations.servingChanged;
      state.reusable = false;
      content.append(automations.section);
      state.loading = false;
      content.style.minHeight = "";
      return;
    }
    if (tab === "workspace") {
      const workspace = renderWorkspaceFiles(
        tabContext,
        currentAgent,
        path,
        latestPermissionsRead.then((permissions) => permissions?.operate),
        limitedAccess,
      );
      state.refresh = workspace.refresh;
      if (workspace.applyOperate) {
        state.applyOperate = workspace.applyOperate;
      }
      content.append(workspace.section);
      state.loading = false;
      content.style.minHeight = "";
      return;
    }
    if (tab === "access") {
      // Share Agent moved here from the overview (spec 3.8, plan D1). The panel is built once per
      // page with the page's context, as it was on the overview: a share or removal in flight
      // finishes, and its progress shows again, when the reader leaves the tab and comes back.
      state.reusable = false;
      const returning = accessPanel !== null;
      accessPanel ??= renderAgentAccess(context, agent, {
        onWriting: (writing) => {
          sharingWrite = writing;
          if (context.isCurrent()) {
            updateNavigationControls();
          }
        },
        onDenied: () => {
          // A refused policy read (the session probe could not tell) hides the tab, as the
          // panel hid on the overview; a reader on it is taken to Configuration instead. Focus
          // on the hidden tab moves to Configuration's.
          const control = tabControls.get("access");
          if (!control) {
            return;
          }
          const focused = document.activeElement === control;
          control.hidden = true;
          leaveDeniedAccess({ refocus: focused });
        },
        // Refresh sharing rereads the Agent's permission answer, so the page's controls follow
        // a grant or revoke since it loaded, and asks again whether a caller this tab settled as
        // no administrator administers the Installation (finding 2943). Neither read is audited.
        rereadAccess: () => {
          agentSaveRead = rereadPermissions();
          return Promise.all([agentSaveRead, context.recheckAdministration?.()]);
        },
      });
      if (tabControls.get("access")?.hidden) {
        // Back to a tab whose policy read was refused.
        leaveDeniedAccess();
      } else {
        content.append(accessPanel.section);
        if (returning) {
          accessPanel.recheck();
        }
      }
      state.loading = false;
      content.style.minHeight = "";
      return;
    }
    if (tab === "policy") {
      state.reusable = false;
      // A remembered denial can predate a grant, so opening the tab compares it with a fresh
      // answer, which is not audited; an answer still in flight is that fresh answer.
      const settled = permissionsReadSettled;
      const policyReadAllowed = latestPermissionsRead.then((permissions) =>
        permissions?.sandboxPolicyRead === false && settled && tabContext.isCurrent()
          ? rereadPermissions().then((fresh) => fresh?.sandboxPolicyRead)
          : permissions?.sandboxPolicyRead,
      );
      // The version's snapshot says whether it runs in a Sandbox, whose log alone records
      // policy denials; without one the tab reads no log (finding 2484). The draft reads none.
      let sandboxLogSource: Promise<boolean | undefined> | undefined;
      if (selected !== "draft") {
        details ??= loadDetails();
        sandboxLogSource = details.then((result) =>
          result && "draft" in result && !result.draft
            ? result.snapshot.sandboxDriverId !== undefined
            : undefined,
        );
      }
      content.append(
        renderAgentDriverConfigurations(tabContext, {
          agent,
          revisionId: selected,
          policyReadAllowed,
          ...(sandboxLogSource ? { sandboxLogSource } : {}),
        }),
      );
      state.loading = false;
      content.style.minHeight = "";
      return;
    }
    if (tab === "logs") {
      // The version heading still comes from the snapshot read.
      details ??= loadDetails();
      // Polling views are rebuilt on every visit instead of being retained.
      state.reusable = false;
      // An answer still in flight when this view opened is read after it, so it is fresh.
      const openingRead = permissionsReadSettled ? null : latestPermissionsRead;
      const logs = renderAgentLogs(tabContext, {
        agent,
        revisionId: selected,
        shown: revealed,
        runtimeOnly,
        // A rebuilt view asks for a fresh answer when it remembers a status denial; a read
        // still in flight, or in flight when the view opened, is that answer.
        permissions: (options) =>
          options?.fresh && permissionsReadSettled && latestPermissionsRead !== openingRead
            ? rereadPermissions()
            : latestPermissionsRead,
        // The version read is AgentRevision read: a status refusal names that grant only when
        // this read was refused (finding D753).
        versionRead: details.then((result) => {
          if (result && "snapshot" in result) {
            return true;
          }
          return result && requestFailure(result.error).status === 403 ? false : undefined;
        }),
        // Keep the failed version’s recovery action in sync with the reads available in Logs.
        onRuntimeAvailabilityChanged: () => {
          if (tabContext.isCurrent() && !recovery.section.hidden) {
            renderLatestDeployment();
          }
        },
        onAccessChanged: () => {
          accessChanged = true;
        },
        runningVersion,
      });
      state.applyLogVisibility = logs.applyLogVisibility;
      logsFailure = (line) =>
        logs.showDeploymentFailure(
          line && {
            ...line,
            link: versionLink(`View ${line.version} deployment`, line.revisionId, "deployment"),
          },
        );
      logsFailure(recoveryLine);
      clearLogsRunningVersion = logs.clearRunningVersion;
      logsServingChange = logs.showServingChange;
      logsServingChange(servingChange());
      content.append(logs.section);
      state.loading = false;
      // Reserve the previous panel height until the first Logs view is ready.
      void logs.firstView.then(() => {
        if (mountedTab === state) {
          content.style.minHeight = "";
        }
      });
      // An address, reload or sign-in landing reveals the page already at the output once it is
      // ready, rather than at the top and then jumping to it (finding 1552).
      let scrolledOnReveal = false;
      if (!activated && view.classList.contains("agent-detail-pending")) {
        revealHold = Promise.all([details, logs.firstView]).then(
          () => {
            if (!view.classList.contains("agent-detail-pending")) {
              return;
            }
            scrollOnReveal = () => {
              scrollOnReveal = null;
              if (tabContext.isCurrent() && !deleting) {
                scrollToVersionDetail();
                scrolledOnReveal = true;
              }
            };
          },
          () => {},
        );
      }
      const opener = document.activeElement;
      // Finish the overview layout and the Logs view's first reads before bringing this
      // version's output into view, so nothing above it grows afterwards (finding 1413).
      await Promise.all([details, revealed, logs.firstView]);
      // Lay the view out in one frame and scroll in the next: content below that moves in the
      // frame that scrolls counts as shifted (finding 1413).
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
      // A reader can move to another control while the first Logs read is pending.
      const focused = document.activeElement;
      if (activated && focused && focused !== document.body && focused !== opener) {
        return;
      }
      if (tabContext.isCurrent() && !deleting) {
        // A strip clicked in view with the output starting on screen stays put (finding 1518).
        // A link or address that opens Logs scrolls the output into view as before.
        const stripKept =
          activated &&
          tabs.getBoundingClientRect().top >= 0 &&
          content.getBoundingClientRect().top < innerHeight - Math.min(200, innerHeight / 3);
        if (stripKept || scrolledOnReveal) {
          tabControls.get("logs")?.focus({ preventScroll: true });
        } else {
          openVersionDetail({ animate: activated });
        }
      }
      return;
    }
    const pendingDetails = (details ??= loadDetails());
    if (pendingDetails !== settledDetails) {
      // Shown only if the read outlasts 250 ms (finding 1449).
      content.append(
        element("p", { role: "status", className: "delayed-status" }, "Loading configuration…"),
      );
    }
    const data = await pendingDetails;
    settledDetails = pendingDetails;
    if (!tabContext.isCurrent() || deleting) {
      return;
    }
    content.replaceChildren();
    if (data && "error" in data) {
      state.reusable = false;
      // The write was confirmed even if the next draft read failed.
      if (savedNotice === "Channels saved." || savedNotice === "Configuration saved.") {
        content.append(element("p", { role: "status" }, savedNotice));
      }
      content.append(snapshotErrorPanel(data.error, tabContext));
    } else if (data) {
      const needsDelivery = tab === "credentials" && data.draft;
      let permissions = needsDelivery ? callerPermissions : null;
      if (needsDelivery && !bindingCheck.reason) {
        await latestPermissionsRead;
        if (!tabContext.isCurrent() || deleting || pendingDetails !== details) {
          return;
        }
        permissions = callerPermissions;
      }
      const modelCapability = permissions?.modelDelivery;
      let grantDelivery = modelCapability?.dedicatedModelDelivery;
      if (
        needsDelivery &&
        !modelCapability &&
        permissions?.update === false &&
        permissions.deploy &&
        tabContext.installationAdmin === true
      ) {
        // A deploy-only Installation administrator can still diagnose a missing managed grant
        // through their independently authorized Installation read. The editor hint remains private.
        try {
          const installation = await tabContext.request(
            "/installation",
            INSTALLATION_ADMINISTRATION,
          );
          grantDelivery = (
            responseFields(installation).capabilities as ModelDeliveryCapabilities | undefined
          )?.dedicatedModelDelivery;
        } catch (cause) {
          if (tabContext.isCurrent() && requestFailure(cause).status === 401) {
            tabContext.onExpired();
          }
        }
      }
      if (!tabContext.isCurrent() || deleting || pendingDetails !== details) {
        return;
      }
      // A permission reread can replace the editor hint while Installation is being read.
      if (needsDelivery && permissions !== callerPermissions) {
        state.reusable = false;
        await renderTab();
        return;
      }
      renderConfigurationTab(tabContext, tab, data, modelCapability, grantDelivery, channelReceipt);
    }
    state.loading = false;
    content.style.minHeight = "";
  }

  function renderConfigurationTab(
    context: DetailContext,
    selectedTab: string,
    data: Details,
    modelCapability?: ModelDeliveryCapabilities,
    grantDelivery?: ModelDeliveryCapabilities["dedicatedModelDelivery"],
    channelReceipt?: HTMLElement,
  ) {
    const { snapshot, values, draft, executionMode } = data;
    content.append(
      statusBlock("info", null, versionNotice(), [], { className: "version-selection-notice" }),
    );
    if (selectedTab === "repositories" && draft) {
      if (hasRepositoryPermissions(values)) {
        content.append(
          renderAgentSandboxPolicy(context, {
            agent,
            revisionId: selected,
            repositoryEditor: {
              openOnLoad: configureRepositories ? revealed : undefined,
              policyReadable: () => rereadPermissions().then((fresh) => fresh?.sandboxPolicyRead),
              canOpen: () => {
                if (draftEditorBlocksNavigation()) {
                  showLeaveBlock();
                  return false;
                }
                return true;
              },
            },
          }),
        );
      }
      configureRepositories = false;
      content.append(renderRepositoryTab(context, data));
    } else if (selectedTab === "plugins") {
      const plugins = renderAgentPlugins(context, {
        agent: { ...agent, harnessAuth: agent.harnessAuth ?? null },
        snapshot,
        draft,
        path,
        onState: (state) => {
          if (data.draft) {
            data.setPluginEditorState(state);
          }
        },
        savedNotice,
        cancelAnnouncement,
        followSaveAccess: (apply) => followAgentSaveAccess(context, apply),
        defaultsChanged: () => pluginApproversStale,
        // A parked tab can show the last refusal while a newer read is still pending.
        confirmedSaveDenial: () =>
          appliedReread === permissionsRereads &&
          isAgentPermissionSummary(callerPermissions) &&
          agentReadOnly(),
        onAccountAttached: (plugins, configurationId) => {
          if (
            context.isCurrent() &&
            !deleting &&
            !agent.configurationReadError &&
            agent.configurationId === configurationId
          ) {
            agent = { ...agent, plugins };
          }
        },
        // Saves and reloads rebuild the tab in place (finding 1445's rest).
        onSaved: (savedAgent) => {
          if (!data.draft || agent.configurationReadError) {
            return;
          }
          // Rebuild from the save response: the editor confirmed its identity and settings, and
          // it carries the Agent's lifecycle, which a Stop or deployment since page load changed.
          // That identity check means agentForPage cannot throw; it only types the response.
          return refreshDraftInPlace({
            agent: agentForPage(savedAgent),
            saved: "Plugin selections saved.",
          });
        },
        onReload: () => {
          context.drafts.forget("plugins");
          return reloadDraftInPlace(context, { saved: "Plugin selections reloaded." });
        },
      });
      // Plugin blocks had no note of their own: the sidebar and Back refused in silence.
      showDraftEditorNavigationBlock = () =>
        showLeaveNote(plugins, draftEditorNavigationBlock, "after");
      content.append(plugins);
    } else if (selectedTab === "channels") {
      const { servicePrincipalId } = agent;
      // Bound Slack token Secrets this caller may not operate, which a save must replace.
      let access = draft ? channelAccess() : { replace: null, reason: undefined };
      let deferredAccess = false;
      // Reuse the live region itself. It can be temporarily empty during its announcement.
      const receipt =
        channelReceipt ??
        (savedNotice ? element("p", { className: "hint", role: "status" }, savedNotice) : null);
      const channelOptions = ({ replace, reason: readOnlyReason }: typeof access) => ({
        readOnly: !draft || Boolean(readOnlyReason),
        // Every deployment needs a model authentication source, so the drawer asks for one only
        // while the Agent has none; a deployed Agent with its key bound was told to set
        // credentials "before first deploy" (finding 2063).
        copy: {
          ...(readOnlyReason
            ? {
                readOnlyDescription: `These are the version draft’s channel settings. ${readOnlyReason}`,
                readOnlyCardMessage:
                  channelsAccessUnconfirmed() || readOnlyReason === bindingCheck.reason
                    ? "Editing is unavailable until access is checked."
                    : "Read-only with your access.",
              }
            : {}),
          drawerNotice: `New version. Changes affect future deployments using this Configuration.${
            agent.harnessAuth
              ? ""
              : " Configure model credentials in the Credentials tab before deploying."
          }${replace ? ` ${channelReplaceHint(replace, snapshot.secretBindings)}` : ""}`,
        },
        // Disable saves no bindings, so a binding it must replace refuses it (finding 2471).
        disableRefusal: channelDisableRefusal(replace, snapshot.secretBindings),
      });
      const channels = renderChannels({
        values,
        executionMode,
        ...channelOptions(access),
        // The section redraws after a refusal or dismissal. Keep its outcome and focus
        // while applying any permission change deferred during the operation.
        refreshAccess: () => {
          if (!deferredAccess || !context.isCurrent() || !details || draftEditorNavigationBlock) {
            return undefined;
          }
          deferredAccess = false;
          access = channelAccess();
          return channelOptions(access);
        },
        drawerContext: {
          drafts: context.drafts,
          baseline: JSON.stringify([
            snapshot.id,
            draft ? snapshot.generation : snapshot.configurationGeneration,
            servicePrincipalId,
          ]),
          operatorId: context.operatorId,
          ...(context.installationAdmin === null
            ? {}
            : { installationAdmin: context.installationAdmin }),
          namespace: context.namespace,
          namespaceId,
          request,
          agentName: agent.name,
          configurationId: draft ? snapshot.id : snapshot.configurationId,
          secretBindings: snapshot.secretBindings,
          isCurrent: context.isCurrent,
          onExpired: context.onExpired,
          credentialsHref: context.pageUrl(
            `agents/${agent.id}?revision=draft&tab=credentials`,
            namespaceId,
          ),
        },
        onSave: async (updatedValues, options = {}) => {
          receipt?.remove();
          if (!draft) {
            throw new Error("This version is read-only. Open the draft to edit its channels.");
          }
          const checkSave = () => {
            const current = channelAccess();
            const refusal =
              current.reason ??
              channelReplaceRefusal(
                current.replace,
                snapshot.secretBindings,
                options.secretBindings,
              );
            if (refusal) {
              throw new Error(refusal);
            }
          };
          checkSave();
          let mutationStarted = false;
          let configurationSaved = false;
          try {
            const [freshAgent, freshConfig] = await Promise.all([
              readAgent(),
              readConfiguration(snapshot.id),
            ]);
            if (!context.isCurrent()) {
              throw new Error("This view has changed. Reopen the Configuration before saving.");
            }
            assertReadableConfiguration(freshAgent);
            if (freshAgent.servicePrincipalId !== servicePrincipalId) {
              throw Object.assign(
                new Error("The Agent identity changed. Reload this draft before saving channels."),
                { reloadRequired: true },
              );
            }
            if (
              freshAgent.configurationId !== snapshot.id ||
              freshConfig.generation !== snapshot.generation
            ) {
              // The section offers Reload draft; reopening the editor kept failing against
              // the page's old generation until a browser reload (finding 1480).
              throw Object.assign(new Error(CONFIGURATION_CHANGED), { reloadRequired: true });
            }
            checkSave();
            mutationStarted = true;
            await saveConfigurationEdit(freshConfig, updatedValues, options.secretBindings);
            configurationSaved = true;
            details = null;
            if (context.isCurrent()) {
              data.setDraftEditorState({ saving: false, outcomeUnknown: false });
              context.drafts.forget("channels");
            }
          } catch (error) {
            if (!context.isCurrent()) {
              throw error;
            }
            if (!configurationSaved) {
              const named =
                mutationStarted && requestFailure(error).status === 403
                  ? (namedDenial(error) ??
                    "Saving this Configuration needs Configuration update and operate on every bound Credential Source.")
                  : undefined;
              if (!context.isCurrent()) {
                throw error;
              }
              refusedSave(error, "configuration", mutationStarted, named);
            }
            if (requestFailure(error).status === 401) {
              context.onExpired();
              throw new Error("Your session has expired.", { cause: error });
            }
            if (isStaleGeneration(error) && mutationStarted && !configurationSaved) {
              // The PATCH found a newer generation than the reread: the same recovery applies.
              throw Object.assign(new Error(CONFIGURATION_CHANGED), { reloadRequired: true });
            }
            const fields = responseFields(error);
            const { status } = requestFailure(error);
            if (
              !configurationSaved &&
              (status !== undefined ||
                fields.name === "TimeoutError" ||
                fields.name === "TypeError")
            ) {
              fields.message =
                configurationConflictMessage(error, mutationStarted) ??
                rejectionMessage(error, mutationStarted);
            }
            fields.outcomeUnknown ??= mutationStarted && !refusedWriteStatuses.includes(status);
            throw error;
          }
        },
        onStateChange: ({ pending, outcomeUnknown, reloadRequired = false }) => {
          if (draft && context.isCurrent()) {
            data.setDraftEditorState({
              dirty: false,
              saving: pending,
              outcomeUnknown,
              reloadRequired,
            });
          }
        },
        // The section calls these once its dialog has closed; both rebuild the tab in place.
        onSaved: (focus) =>
          refreshDraftInPlace({
            saved: "Channels saved.",
            focus,
          }),
        // The section forgets its editor draft first unless a save conflict carried it.
        onReload: () => reloadDraftInPlace(context, { saved: "Draft reloaded." }),
      });
      const navigationFeedback = element("p", { className: "hint", role: "status" });
      showDraftEditorNavigationBlock = () => {
        navigationFeedback.textContent = draftEditorNavigationBlock;
      };
      if (receipt) {
        content.append(receipt);
      }
      content.append(channels, navigationFeedback);
      // An answer that lands after this view changes whether it is read-only (finding 2421).
      if (draft) {
        followConfigurationAccess(() => {
          if (
            !context.isCurrent() ||
            !mountedTab ||
            !details ||
            deferredAccess ||
            sameValue(channelAccess(), access)
          ) {
            return;
          }
          // The existing section owns the in-flight dialog and any resulting Reload action.
          if (draftEditorNavigationBlock) {
            deferredAccess = true;
            return;
          }
          // A changed binding can settle after the saved notice took focus.
          const keep = receipt?.isConnected ? receipt : null;
          const focused =
            keep && (document.activeElement === keep || channels.contains(document.activeElement));
          mountedTab.reusable = false;
          void renderTab(keep ? { channelReceipt: keep } : {}).then(() => {
            if (
              focused &&
              keep?.isConnected &&
              content.contains(keep) &&
              document.activeElement === document.body
            ) {
              focusSaveOutcome(content, [], keep);
            }
          });
        });
      }
    } else if (selectedTab === "credentials" && draft) {
      const { credentials, channelSourcesNote } = data;
      const retained = context.drafts.get("authentication") as AuthenticationDraft | undefined;
      const baseline = retained?.baseline ?? {
        configurationId: agent.configurationId,
        harnessAuth: agent.harnessAuth,
        servicePrincipalId: agent.servicePrincipalId,
      };
      let syncUnsavedAuthentication = () => {};
      let recordAuthentication = () => {};
      let enrollmentPending = false;
      let applyEnrollmentPending = () => {};
      const auth = createHarnessAuthFields(
        context,
        agent.harnessAuth,
        configuredHarnessId(values),
        {
          executionMode: agent.executionMode,
          configuration: values,
          ...(modelCapability ? { capabilities: modelCapability } : {}),
          draft: retained?.fields,
          onChange: () => syncUnsavedAuthentication(),
          onStartSettled: () => recordAuthentication(),
          onEnrollmentPending(value) {
            if (context.isCurrent() && !deleting) {
              enrollmentPending = value;
              data.setAuthenticationSaveState(value ? "saving" : "idle");
              applyEnrollmentPending();
            }
          },
        },
      );
      const feedback = element("p", { role: "status", className: "hint" }, savedNotice);
      // The saved notice describes the saved source. Once the selection differs, the picker's
      // "staged" hint is the card's one status, not both at once (finding D748).
      const shownSavedNotice = savedNotice;
      let showingUnavailableMethod = false;
      // Progress stays a quiet hint; a refusal is a danger block that takes focus, and a save
      // whose Credential Source access is unconfirmed a warning (finding 1966).
      const say = (text: string, tone: "danger" | "warning" | null = null) => {
        // The tone first: a refusal or warning is written into an alert (finding 2010).
        showingUnavailableMethod = false;
        setStatusTone(feedback, tone);
        feedback.textContent = text;
        if (tone) {
          revealStatus(feedback, form);
        }
      };
      const save = element(
        "button",
        { type: "submit", className: "button button--primary" },
        "Save authentication source",
      );
      const reload = button("Reload authentication source", async () => {
        context.drafts.forget("authentication");
        reload.disabled = true;
        updateCredentialAccess();
        let fresh;
        try {
          // The tab's own request keeps this tab from being retained while the read is pending.
          fresh = await readAgent(context);
        } catch {
          if (context.isCurrent()) {
            data.setAuthenticationSaveState("idle");
            data.setAuthenticationPending(false);
            context.navigate(target("draft", "credentials"), namespaceId, true);
          }
          return;
        }
        if (context.isCurrent()) {
          // Rebuild in place; focus stays on Reload (finding 1446).
          await refreshDraftInPlace({ agent: fresh, focus: "Reload authentication source" });
        }
      });
      const updateNote = element("p", { className: "muted", role: "status", hidden: true });
      const form = element(
        "form",
        { className: "agent-card", novalidate: "" },
        auth.section,
        updateNote,
        // One action row, so Save and Reload keep the shared gap (finding 2386).
        element("div", { className: "form-actions" }, save, reload),
        feedback,
      );
      data.setAuthenticationForm(form);
      authenticationLeaveAnchor = form;
      let outcomeUnknown = retained?.outcomeUnknown ?? false;
      let pending = false;
      const grantPermissions = callerPermissions;
      let savedAuthentication = retained?.savedAuthentication ?? null;
      let grantProblem = retained?.grantProblem ?? null;
      // The shared grant wording (finding 1920), for the saved source's credential kind. A
      // refused grant request keeps Retry: it works once the reader's access is restored.
      const grantText = (problem: CredentialGrantProblem) =>
        grantWarning(problem, harnessGrantSubject()) +
        (problem === "refused" ? " Select Retry credential access once you have that access." : "");
      let managedGrantMissing = false;
      const originalFields = retained?.originalFields ?? auth.capture();
      const bindingFields = ({ method, credentialSource }: AuthenticationFields) =>
        JSON.stringify({ method, credentialSource });
      let submitted = false;
      const missingManagedGrant = (canSave: boolean) =>
        grantWarning("missing", harnessGrantSubject(), canSave);
      function applySavedGrantWarning() {
        if (submitted || savedAuthentication || outcomeUnknown) {
          return;
        }
        if (
          managedGrantMissing &&
          bindingFields(auth.capture()) === bindingFields(originalFields)
        ) {
          setStatusTone(feedback, "warning");
          feedback.textContent = missingManagedGrant(!agentSaveAccess().reason);
        } else if (
          feedback.textContent === missingManagedGrant(true) ||
          feedback.textContent === missingManagedGrant(false)
        ) {
          setStatusTone(feedback, null);
          feedback.textContent = "";
        }
      }
      syncUnsavedAuthentication = () => {
        if (showingUnavailableMethod && !auth.methodUnavailable()) {
          say("");
        }
        const changed = bindingFields(auth.capture()) !== bindingFields(originalFields);
        // Pending and saved states already gate deployment with their own messages.
        data.setAuthenticationUnsaved(
          !pending && !outcomeUnknown && !savedAuthentication && changed,
        );
        if (changed && shownSavedNotice && feedback.textContent === shownSavedNotice) {
          feedback.textContent = "";
        }
        applySavedGrantWarning();
      };
      form.addEventListener("input", () => syncUnsavedAuthentication());
      form.addEventListener("change", () => syncUnsavedAuthentication());
      syncUnsavedAuthentication();
      const captureAuthentication = () => {
        const fields = auth.capture();
        return pending ||
          outcomeUnknown ||
          savedAuthentication ||
          JSON.stringify(fields) !== JSON.stringify(originalFields)
          ? {
              fields,
              originalFields,
              baseline,
              savedAuthentication,
              outcomeUnknown: outcomeUnknown || pending,
              ...(grantProblem ? { grantProblem } : {}),
            }
          : undefined;
      };
      context.drafts.track("authentication", captureAuthentication);
      // An OAuth start answered after this tab was left updates the draft a rebuilt tab reads,
      // unless a newer Credentials tab tracks it (finding 2981).
      recordAuthentication = () => context.drafts.record("authentication", captureAuthentication);
      if (savedAuthentication) {
        save.textContent = "Retry credential access";
        setStatusTone(feedback, "warning");
        feedback.textContent = grantProblem
          ? grantText(grantProblem)
          : "Authentication source saved. Retry credential access to confirm this Agent can use the selected Credential Source.";
      }
      if (outcomeUnknown) {
        setStatusTone(feedback, "danger");
        feedback.textContent = "Outcome unknown. Reload authentication source before saving again.";
      }
      const savedModelSourceId =
        agent.harnessAuth?.method === "credential_source" ? agent.harnessAuth.sourceId : undefined;
      if (
        grantDelivery === "proxy" &&
        context.installationAdmin === true &&
        savedModelSourceId !== undefined &&
        typeof agent.servicePrincipalId === "string"
      ) {
        data.setManagedGrantState(form, "checking");
        void credentialOperateGrants(context, agent, [savedModelSourceId]).then(
          (grants) => {
            const missing = grants.get(savedModelSourceId) === false;
            if (data.setManagedGrantState(form, missing ? "missing" : "clear")) {
              managedGrantMissing = missing;
              applySavedGrantWarning();
            }
          },
          () => data.setManagedGrantState(form, "clear"),
        );
      } else {
        data.setManagedGrantState(form, "clear");
      }
      // A confirmed save leaves an independent IAM grant retry. Only a new Agent PATCH
      // needs the Agent save permission. Reload stays disabled during either save or reload.
      const authenticationUnavailable = (denied: boolean) =>
        pending ||
        enrollmentPending ||
        reload.disabled ||
        outcomeUnknown ||
        (!savedAuthentication && denied);
      const canSubmitAuthentication = () =>
        context.isCurrent() &&
        !deleting &&
        form.isConnected &&
        !authenticationUnavailable(Boolean(agentSaveAccess().reason)) &&
        !form.inert &&
        directCredentialsSaveState === "idle" &&
        !credentials?.mutationPending();
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (!canSubmitAuthentication()) {
          return;
        }
        submitted = true;
        // The console's own errors under each field, not the browser's bubble (UX plan C3).
        if (!validateFields([...form.elements])) {
          return;
        }
        let harnessAuth: HarnessAuthBinding | null;
        try {
          harnessAuth = savedAuthentication?.harnessAuth ?? (await auth.readBinding());
        } catch (error) {
          // Incomplete fields (no Source, unfinished ChatGPT sign-in) say what to do next.
          say(error instanceof Error ? error.message : message(error), "danger");
          showingUnavailableMethod = auth.methodUnavailable();
          return;
        }
        // Re-check after awaiting readBinding in case another credential card began saving.
        if (!canSubmitAuthentication()) {
          return;
        }
        pending = true;
        reload.disabled = true;
        updateCredentialAccess();
        data.setAuthenticationSaveState("saving");
        data.setAuthenticationPending(true);
        say(savedAuthentication ? "Checking credential access…" : "Saving authentication…");
        let mutationStarted = false;
        // Set once the grant request starts: a retry first rereads the Agent.
        let grantRequested = false;
        try {
          const current = await readAgent();
          if (!context.isCurrent() || deleting || !form.isConnected) {
            return;
          }
          assertReadableConfiguration(current);
          // The Agent as saved: this PATCH's response, or the fresh read on a retry.
          let savedAgent = current;
          const expected = savedAuthentication ?? baseline;
          const samePrincipal = current.servicePrincipalId === expected.servicePrincipalId;
          if (
            !samePrincipal ||
            current.configurationId !== expected.configurationId ||
            !sameValue(current.harnessAuth, expected.harnessAuth)
          ) {
            say(
              samePrincipal
                ? "The Configuration changed. Reload authentication source before saving."
                : "The Agent identity changed. Reload authentication source before continuing.",
              "danger",
            );
            outcomeUnknown = true;
            return;
          }
          let delivery = grantDelivery;
          if (savedAuthentication) {
            // A refocus can replace the summary without rebuilding this saved form. The
            // Installation fallback belongs only to the summary that authorized its read.
            const permissions = confirmedPermissions();
            if (permissions !== grantPermissions) {
              delivery = permissions?.modelDelivery?.dedicatedModelDelivery;
            }
            if (
              interimPermissions ||
              appliedReread !== permissionsRereads ||
              !isAgentPermissionSummary(permissions) ||
              (delivery !== "proxy" && delivery !== "direct" && delivery !== "interceptor")
            ) {
              say(
                "Authentication source saved. Model credential delivery could not be confirmed. Refresh this Agent, then select Retry credential access.",
                "warning",
              );
              return;
            }
          } else {
            if (agentSaveAccess().reason) {
              data.setAuthenticationPending(false);
              say("Authentication was not saved. Check your access and try again.");
              return;
            }
            const previousModelSourceId =
              current.harnessAuth?.method === "credential_source"
                ? current.harnessAuth.sourceId
                : undefined;
            const selectedModelSourceId =
              harnessAuth?.method === "credential_source" ? harnessAuth.sourceId : undefined;
            const credentialSources = (current.credentialSources ?? []).filter(
              (source) =>
                source.environment !== undefined ||
                (source.sourceId !== previousModelSourceId &&
                  source.sourceId !== selectedModelSourceId),
            );
            if (selectedModelSourceId !== undefined) {
              credentialSources.push({ sourceId: selectedModelSourceId });
            }
            mutationStarted = true;
            const updated = agentForPage(
              await request(path, {
                method: "PATCH",
                expectedStatus: 200,
                body: { configurationId: expected.configurationId, harnessAuth, credentialSources },
              }),
            );
            if (
              updated.configurationReadError ||
              updated.configurationId !== expected.configurationId ||
              updated.servicePrincipalId !== current.servicePrincipalId ||
              !sameValue(updated.harnessAuth, harnessAuth) ||
              !sameValue(updated.credentialSources ?? [], credentialSources)
            ) {
              throw new Error("The response did not confirm this Agent’s authentication settings.");
            }
            savedAuthentication = updated;
            savedAgent = updated;
            if (!context.isCurrent() || deleting || !form.isConnected) {
              return;
            }
            updateCredentialAccess();
            details = null;
          }
          const grantManagedCredential =
            delivery === "proxy" &&
            ((savedAuthentication !== null && grantProblem !== null) || auth.managedGrantRequested);
          const credential = grantManagedCredential
            ? harnessCredentialGrantTarget(harnessAuth, context.namespaceId, current.executionMode)
            : null;
          if (credential && context.installationAdmin === false) {
            // Granting writes IAM policy, which needs Installation administration. The session
            // already knows this member lacks it, so it sends no grant that would be refused, and
            // no IAM read either (findings 2109, 2259). The save is finished: the card rebuilds
            // editable, with one status that says the deploy checks the Agent's access and who
            // gives it, and Deploy is not held (findings 2547, D748).
            if (context.isCurrent()) {
              context.drafts.forget("authentication");
              await refreshDraftInPlace({
                agent: savedAgent,
                saved: `Authentication source saved. ${credentialCheckedAtDeploy()}`,
                focus: "Save authentication source",
              });
            }
            return;
          }
          if (credential) {
            say("Authentication saved. Checking Credential Source access…");
            grantRequested = true;
            await ensureCredentialOperateBinding(context, current, credential);
          }
          if (context.isCurrent()) {
            context.drafts.forget("authentication");
            await refreshDraftInPlace({
              agent: savedAgent,
              saved: "Authentication source saved.",
              focus: "Save authentication source",
            });
          }
        } catch (error) {
          if (!context.isCurrent()) {
            return;
          }
          if (requestFailure(error).status === 401) {
            context.onExpired();
          } else if (!mutationStarted && !grantRequested && requestFailure(error).status === 403) {
            // The read failed before this attempt could write or grant. Keep its causal receipt,
            // but retire every protected tab before finally can reenable the old controls.
            retireSaveRead(
              error,
              savedAuthentication
                ? "Authentication source saved. Could not read the Agent before retrying credential access. No access grant was sent."
                : rejectionMessage(refusedSave(error, "agent", false), false),
            );
          } else if (savedAuthentication) {
            const { status, requestId } = requestFailure(error);
            const requestNote = requestId ? ` ${requestIdText(requestId)}` : "";
            if (!grantRequested) {
              // A retry rereads the Agent before any grant request: its failure is about that
              // read, not the grant, and Retry stays for when the Agent reads again.
              say(
                `Authentication source saved, but this Agent could not be read before retrying its credential access. ${message(error)}${requestNote} Select Retry credential access once the Agent can be read.`,
                "warning",
              );
            } else {
              // The shared classifier: a refused grant request (403) names who grants it and
              // keeps Retry; a lost answer or a server error stays unconfirmed (findings 1920,
              // 2259).
              grantProblem = grantProblemFor(status) ?? "unconfirmed";
              say(
                grantText(grantProblem) +
                  // The grant request's own reason, never a form's "entered values".
                  (grantProblem === "refused" ? "" : ` ${describeFailure(error)}`) +
                  requestNote,
                "warning",
              );
            }
          } else {
            const fields = responseFields(error);
            const sourceId =
              harnessAuth?.method === "credential_source" ? harnessAuth.sourceId : undefined;
            const currentId =
              baseline.harnessAuth?.method === "credential_source"
                ? baseline.harnessAuth.sourceId
                : undefined;
            const named =
              (sourceId ? credentialSourceOperateDenial(error, sourceId) : undefined) ??
              (currentId ? credentialSourceOperateDenial(error, currentId, true) : undefined);
            if (!context.isCurrent()) {
              return;
            }
            outcomeUnknown =
              fields.outcomeUnknown === true ||
              (mutationStarted && !refusedWriteStatuses.includes(requestFailure(error).status));
            say(
              fields.outcomeUnknown && typeof fields.message === "string"
                ? fields.message
                : rejectionMessage(
                    refusedSave(error, "agent", mutationStarted, named),
                    mutationStarted,
                  ),
              "danger",
            );
            data.setAuthenticationPending(outcomeUnknown);
          }
        } finally {
          if (context.isCurrent()) {
            data.setAuthenticationSaveState(outcomeUnknown ? "uncertain" : "idle");
            save.textContent = savedAuthentication
              ? "Retry credential access"
              : "Save authentication source";
            pending = false;
            reload.disabled = false;
            updateCredentialAccess();
            syncUnsavedAuthentication();
          }
        }
      });
      content.append(form);
      const initialDirectSources = directCredentialSourceBindings(agent.credentialSources);
      const retainedDirect = context.drafts.get("directCredentials") as
        DirectCredentialsDraft | undefined;
      const originalDirectRows: DirectCredentialSourceRowDraft[] =
        retainedDirect?.originalRows ??
        initialDirectSources.map((entry) => ({
          sourceId: entry.sourceId,
          environment: entry.environment,
        }));
      const serializeDirectRows = (rows: readonly DirectCredentialSourceRowDraft[]) =>
        JSON.stringify(
          rows.map((row) => ({
            sourceId: row.sourceId.trim(),
            environment: row.environment.trim(),
          })),
        );
      const directFeedback = element(
        "p",
        { role: "status", className: "hint" },
        directCredentialsSavedNotice,
      );
      setStatusTone(directFeedback, directCredentialsSavedTone);
      const shownDirectSavedNotice = directCredentialsSavedNotice;
      const sayDirect = (text: string, tone: "danger" | "warning" | null = null) => {
        setStatusTone(directFeedback, tone);
        directFeedback.textContent = text;
        if (tone) {
          revealStatus(directFeedback, directForm);
        }
      };
      let directPending = false;
      let syncUnsavedDirectCredentials = () => {};
      const directEditor = createDirectCredentialSourcesEditor(context, {
        initial: retainedDirect?.rows ?? initialDirectSources,
        reservedSourceIds: () =>
          new Set(
            nonDirectCredentialSourceBindings(agent.credentialSources).map(
              (entry) => entry.sourceId,
            ),
          ),
        cardClass: "direct-credentials-editor",
        onChange() {
          syncUnsavedDirectCredentials();
        },
      });
      const directSave = element(
        "button",
        { type: "submit", className: "button button--primary" },
        "Save direct API credentials",
      );
      const directReload = button("Reload direct API credentials", async () => {
        context.drafts.forget("directCredentials");
        data.setDirectCredentialsUnsaved(false);
        directReload.disabled = true;
        updateCredentialAccess();
        let fresh;
        try {
          fresh = await readAgent(context);
        } catch {
          if (context.isCurrent()) {
            data.setDirectCredentialsSaveState("idle");
            context.navigate(target("draft", "credentials"), namespaceId, true);
          }
          return;
        }
        if (context.isCurrent()) {
          await refreshDraftInPlace({
            agent: fresh,
            focus: "Reload direct API credentials",
          });
        }
      });
      const directForm = element(
        "form",
        { novalidate: "" },
        directEditor.section,
        element("div", { className: "form-actions" }, directSave, directReload),
        directFeedback,
      );
      data.setDirectCredentialsForm(directForm);
      const directCard = element(
        "section",
        { className: "agent-card direct-credentials-card" },
        directForm,
      );
      directCredentialsLeaveAnchor = directCard;
      let directOutcomeUnknown = retainedDirect?.outcomeUnknown ?? false;
      const captureDirectCredentials = (): DirectCredentialsDraft | undefined => {
        const rows = directEditor.capture();
        return directPending ||
          directOutcomeUnknown ||
          serializeDirectRows(rows) !== serializeDirectRows(originalDirectRows)
          ? {
              rows,
              originalRows: originalDirectRows,
              ...(directOutcomeUnknown || directPending ? { outcomeUnknown: true } : {}),
            }
          : undefined;
      };
      context.drafts.track("directCredentials", captureDirectCredentials);
      syncUnsavedDirectCredentials = () => {
        const changed =
          serializeDirectRows(directEditor.capture()) !== serializeDirectRows(originalDirectRows);
        data.setDirectCredentialsUnsaved(!directPending && !directOutcomeUnknown && changed);
        context.drafts.record("directCredentials", captureDirectCredentials);
        if (
          changed &&
          shownDirectSavedNotice &&
          directFeedback.textContent === shownDirectSavedNotice
        ) {
          directFeedback.textContent = "";
        }
      };
      syncUnsavedDirectCredentials();
      if (directOutcomeUnknown) {
        setStatusTone(directFeedback, "danger");
        directFeedback.textContent =
          "Outcome unknown. Reload direct API credentials before saving again.";
      }
      const directUnavailable = (denied: boolean) =>
        directPending || directReload.disabled || directOutcomeUnknown || denied;
      // Keep both forms mounted. Once authentication is saved, only the direct form needs
      // the denial note. Disabled controls still name it for keyboard readers.
      function updateCredentialAccess() {
        const { reason } = agentSaveAccess();
        if (savedAuthentication && !directForm.contains(updateNote)) {
          directForm.prepend(updateNote);
        }
        setText(updateNote, reason ?? "");
        setHidden(updateNote, !reason);
        const note = reason ? updateNote : null;
        const authNote = savedAuthentication ? null : note;
        const blocked = authenticationUnavailable(Boolean(reason));
        setUnavailable(save, blocked, authNote);
        if (!enrollmentPending) {
          auth.setDisabled(blocked || Boolean(savedAuthentication), authNote);
        }
        const directBlocked = directUnavailable(Boolean(reason));
        setUnavailable(directSave, directBlocked, note);
        directEditor.setDisabled(directBlocked, note);
        applySavedGrantWarning();
      }
      applyEnrollmentPending = () => {
        reload.disabled = enrollmentPending;
        updateCredentialAccess();
      };
      applyEnrollmentPending();
      // Ordinary permission changes update controls in place. If the selected delivery profile
      // changes, rebuild the authentication editor from its tracked draft so its options follow
      // the authoritative hint. Removing the old picker also clears its open Source dialog.
      followConfigurationAccess(() => {
        if (!context.isCurrent() || deleting || !form.isConnected) {
          return;
        }
        const changedDelivery =
          JSON.stringify(callerPermissions?.modelDelivery) !== JSON.stringify(modelCapability);
        if (
          changedDelivery &&
          mountedTab &&
          callerPermissions !== unconfirmedPermissions &&
          !interimPermissions &&
          appliedReread === permissionsRereads &&
          !pending &&
          !enrollmentPending &&
          !outcomeUnknown &&
          !savedAuthentication &&
          !reload.disabled &&
          !directPending &&
          !directOutcomeUnknown &&
          !directReload.disabled &&
          !credentials?.mutationPending()
        ) {
          const focusedId =
            document.activeElement instanceof HTMLElement ? document.activeElement.id : "";
          recordAuthentication();
          mountedTab.reusable = false;
          const rendering = renderTab();
          const replacement = mountedTab;
          void rendering.then(() => {
            if (focusedId && context.isPageCurrent?.() && mountedTab === replacement && !deleting) {
              const target = document.getElementById(focusedId);
              if (target && content.contains(target)) {
                target.focus({ preventScroll: true });
              }
            }
          });
          return;
        }
        updateCredentialAccess();
      });
      directForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        // Serialize credential-card saves so competing Agent PATCHes cannot overwrite each other.
        if (
          directUnavailable(Boolean(agentSaveAccess().reason)) ||
          directForm.inert ||
          authenticationSaveState !== "idle" ||
          Boolean(credentials?.mutationPending()) ||
          !directEditor.validate()
        ) {
          return;
        }
        const directEntries = directEditor.entries();
        directPending = true;
        data.setDirectCredentialsSaveState("saving");
        directReload.disabled = true;
        updateCredentialAccess();
        sayDirect("Saving direct API credentials…");
        let mutationStarted = false;
        try {
          const current = await readAgent();
          if (!context.isCurrent() || deleting || !directForm.isConnected) {
            return;
          }
          assertReadableConfiguration(current);
          if (agentSaveAccess().reason) {
            sayDirect("Direct API credentials were not saved. Check your access and try again.");
            return;
          }
          if (
            serializeDirectRows(directCredentialSourceBindings(current.credentialSources)) !==
            serializeDirectRows(originalDirectRows)
          ) {
            // The Agent PATCH has no precondition: saving now would replace a direct list this
            // page never showed.
            sayDirect(
              "Direct API credentials changed since this page loaded. Reload direct API credentials before saving.",
              "danger",
            );
            return;
          }
          const credentialSources = mergeCredentialSourceBindings(
            current.credentialSources,
            directEntries,
          );
          mutationStarted = true;
          const updated = agentForPage(
            await request(path, {
              method: "PATCH",
              expectedStatus: 200,
              body: { configurationId: current.configurationId, credentialSources },
            }),
          );
          if (
            updated.configurationReadError ||
            updated.configurationId !== current.configurationId ||
            !sameValue(updated.credentialSources ?? [], credentialSources)
          ) {
            throw new Error("The response did not confirm this Agent’s direct API credentials.");
          }
          // The Agent already holds the new list: a failed grant names its Source and leaves the
          // list saved; the deploy checks the grant again.
          const grantFailures = new Map<string, string[]>();
          if (directEntries.length > 0 && context.installationAdmin !== false) {
            sayDirect("Direct API credentials saved. Checking credential source access…");
            // Refresh replaces the page signal. A refocus can also remove the editor when the
            // Agent is deleting without replacing the page. Recheck before each IAM request.
            const grantIsCurrent = () => context.isCurrent() && directForm.isConnected;
            let grantMutation = false;
            const grantContext: DetailContext = {
              ...context,
              request: (grantPath, options) => {
                if (!grantIsCurrent()) {
                  throw new DOMException("View closed", "AbortError");
                }
                grantMutation = options?.method === "POST";
                return context.request(grantPath, {
                  ...options,
                  preserveStatusOnBodyError: (status) => grantProblemFor(status) !== null,
                });
              },
            };
            for (const entry of directEntries) {
              try {
                await ensureCredentialOperateBinding(grantContext, current, {
                  kind: "credential_source",
                  namespaceId,
                  id: entry.sourceId,
                });
              } catch (error) {
                if (!grantIsCurrent()) {
                  return;
                }
                const status = requestFailure(error).status;
                if (status === 401) {
                  throw error;
                }
                const reason =
                  grantMutation && grantProblemFor(status) === "refused"
                    ? "The request to grant it was refused; an Installation administrator can grant it."
                    : describeFailure(error, { mutation: grantMutation });
                const sources = grantFailures.get(reason) ?? [];
                sources.push(directEditor.sourceName(entry.sourceId) ?? entry.sourceId);
                grantFailures.set(reason, sources);
              }
            }
          }
          if (context.isCurrent()) {
            context.drafts.forget("directCredentials");
            data.setDirectCredentialsUnsaved(false);
            if (grantFailures.size > 0) {
              const failures = Array.from(
                grantFailures,
                ([reason, sources]) => `${sources.join(", ")} is not confirmed. ${reason}`,
              ).join(" Access to ");
              directCredentialsSavedNotice = `Direct API credentials saved, but this Agent’s access to ${failures} Deploy checks it again. Select Save direct API credentials to try again.`;
              directCredentialsSavedTone = "warning";
            } else {
              directCredentialsSavedNotice =
                directEntries.length > 0 && context.installationAdmin === false
                  ? `Direct API credentials saved. ${credentialCheckedAtDeploy()}`
                  : "Direct API credentials saved.";
            }
            await refreshDraftInPlace({
              agent: updated,
              focus: "Save direct API credentials",
            });
          }
        } catch (error) {
          if (!context.isCurrent()) {
            return;
          }
          const failure = requestFailure(error);
          if (failure.status === 401) {
            context.onExpired();
            return;
          }
          const fields = responseFields(error);
          directOutcomeUnknown =
            fields.outcomeUnknown === true ||
            (mutationStarted && !refusedWriteStatuses.includes(failure.status));
          const namedDirectSource = directEntries
            .map((entry) => credentialSourceOperateDenial(error, entry.sourceId))
            .find((reason) => reason !== undefined);
          sayDirect(
            namedDirectSource ??
              explainedConflict(error) ??
              rejectionMessage(refusedSave(error, "agent", mutationStarted), mutationStarted),
            "danger",
          );
        } finally {
          directPending = false;
          if (context.isCurrent()) {
            data.setDirectCredentialsSaveState(directOutcomeUnknown ? "uncertain" : "idle");
            if (directForm.isConnected) {
              directReload.disabled = false;
              updateCredentialAccess();
              syncUnsavedDirectCredentials();
            }
          }
        }
      });
      content.append(directCard);
      const activeRevisionId = currentAgent.activeRevisionId;
      if (activeRevisionId) {
        const activeDirectSlot = element("div", {
          className: "direct-credentials-active-slot",
          hidden: true,
        });
        const renderActiveDirectPanel = (revision: AgentRevisionRead) => {
          const activeDirectSources =
            "credentialSources" in revision
              ? directCredentialSourceBindings(revision.credentialSources)
              : [];
          if (activeDirectSources.length === 0) {
            activeDirectSlot.replaceChildren();
            activeDirectSlot.hidden = true;
            return;
          }
          activeDirectSlot.hidden = false;
          activeDirectSlot.replaceChildren(
            createDirectCredentialWithdrawalPanel(context, {
              agentId: agent.id,
              revisionId: revision.id,
              sources: activeDirectSources,
              // Hidden only on a known denial: the server checks `agent:operate` either way.
              canWithdraw: callerPermissions?.operate !== false,
              isActiveRevision: currentAgent.activeRevisionId === revision.id,
              heading: "Active deployment direct API credentials",
              intro:
                "Withdraw a Credential Source to revoke access for the currently deployed Agent revision.",
            }),
          );
        };
        const knownActiveRevision =
          activeRevisionsById.get(activeRevisionId) ??
          (latestRevisionDetail?.id === activeRevisionId ? latestRevisionDetail : null) ??
          (viewedSnapshot && "revision" in viewedSnapshot && viewedSnapshot.id === activeRevisionId
            ? viewedSnapshot
            : null);
        if (knownActiveRevision) {
          activeRevisionsById.set(activeRevisionId, knownActiveRevision);
          renderActiveDirectPanel(knownActiveRevision);
        } else {
          const revisionPath = `${path}/revisions/${encodeURIComponent(activeRevisionId)}`;
          if (
            (!visibleRevisionsLoaded ||
              visibleRevisions.some((revision) => revision.id === activeRevisionId)) &&
            !context.deniedReads?.has(revisionPath)
          ) {
            void (async () => {
              try {
                const detail = revisionForPage(await request(revisionPath), activeRevisionId);
                if (!context.isCurrent() || deleting || !activeDirectSlot.isConnected) {
                  return;
                }
                activeRevisionsById.set(activeRevisionId, detail);
                renderActiveDirectPanel(detail);
              } catch (cause) {
                if (!context.isCurrent() || deleting || !activeDirectSlot.isConnected) {
                  return;
                }
                if (requestFailure(cause).status === 401) {
                  context.onExpired();
                }
              }
            })();
          }
        }
        content.append(activeDirectSlot);
      }
      if (credentials?.section) {
        content.append(credentials.section);
      } else if (channelSourcesNote) {
        content.append(
          element(
            "section",
            { className: "agent-card channel-secrets" },
            element("h2", {}, "Channel credentials"),
            element("p", { className: "hint", role: "status" }, channelSourcesNote),
          ),
        );
      }
    } else {
      // Read exact Git grants from the HTTP revision snapshot. The current draft
      // can already name a different repository or access level.
      type RevisionAccess = AgentRevision["repositoryCredentials"] &
        Pick<Static<typeof RepositoryRevisionStateSchema>, "grants">;
      const admitted: RevisionAccess | undefined = draft
        ? undefined
        : snapshot.repositoryCredentials;
      const repositoryBindings = draft
        ? repositorySelections(agent.repositoryAccess)
        : admitted?.bindings;
      const repositoryLabels =
        admitted?.grants?.map(({ repository, access }) => `${repository} · ${gitLabel(access)}`) ??
        repositoryBindings?.map((binding) =>
          draft
            ? draftRepositorySummary(binding)
            : `${binding.repositoryRef} · ${repositoryProfile(binding.profile)?.label ?? "Unknown access level"}`,
        );
      const snapshotDirectSources = draft
        ? []
        : directCredentialSourceBindings(snapshot.credentialSources);
      const details: Parameters<typeof summary>[1] = [
        ["Execution mode", executionMode === "dedicated" ? "Dedicated" : "Embedded"],
        [
          draft ? "Gateway managed mode" : "Requested Gateway managed mode",
          draft ? data.managedMode.value : snapshot.gatewayManagedMode ? "On" : "Off",
        ],
        ["Backend (experimental)", draft ? agent.backendId : snapshot.backendId],
        [
          draft && reviewRepositories
            ? "Repository credential profiles"
            : "Managed repository access",
          repositoryLabels?.join(", ") || (draft ? "None selected" : "None"),
        ],
        [
          "Harness authentication",
          harnessAuthDescription(draft ? agent.harnessAuth : snapshot.harnessAuth),
        ],
        [
          "Direct API credentials",
          renderDirectCredentialSourcesSummary(
            draft ? agent.credentialSources : snapshotDirectSources,
          ),
        ],
        ["Created", displayDate(snapshot.createdAt)],
      ];
      if (!draft) {
        details.push(
          ["Harness", `${snapshot.harness.id} · ${snapshot.harness.version}`],
          [
            "Requested Harness overrides",
            harnessDocument(snapshot.harness.overrides, "View overrides"),
          ],
          [
            "Resolved Harness settings",
            harnessDocument(snapshot.harness.configuration, "View settings"),
          ],
          ["Compute", `${snapshot.compute.id} · ${snapshot.compute.implementation}`],
        );
      }
      let currentConfigurationEntry: HTMLButtonElement | null = null;
      let snapshotHeading: HTMLElement | null = null;
      if (!draft) {
        const credentialsLink = versionLink("Draft credentials", "draft", "credentials");
        const repositoriesLink = hasRepositoryPermissions(values)
          ? versionLink("Edit repository permissions", "draft", "repositories", {
              permissions: true,
            })
          : versionLink("Draft repositories", "draft", "repositories");
        const draftLinks = element(
          "div",
          { className: "agent-toolbar-actions" },
          credentialsLink,
          repositoriesLink,
        );
        // A URL without a revision can show a different active version on Back.
        for (const link of draftLinks.querySelectorAll("a")) {
          link.dataset.returnFocusHref = `${link.href}#${selected}`;
        }
        const canReadDraft = () =>
          callerPermissions?.configurationRead === true &&
          !agent.configurationReadError &&
          draftAvailable();
        function updateDraftLinks() {
          const noDraft = !canReadDraft();
          const hideCredentials =
            noDraft || (agentReadOnly() && channelAccess().reason !== undefined);
          const hideRepositories = noDraft || agentReadOnly();
          setHidden(credentialsLink, hideCredentials);
          setHidden(repositoriesLink, hideRepositories);
          setHidden(draftLinks, hideCredentials && hideRepositories);
        }
        updateDraftLinks();
        snapshotHeading = element(
          "div",
          { className: "agent-version-heading" },
          element("h2", {}, "Configuration snapshot"),
          draftLinks,
        );
        const entry = button(
          "Edit current Configuration",
          () => navigateVersion("draft", "configuration", { edit: true }),
          { hidden: !draftAvailable() || configurationReadOnly() },
        );
        updateSnapshotAccess = () => {
          if (context.isCurrent() && entry.isConnected) {
            const hideEntry = !draftAvailable() || configurationReadOnly();
            const focused = document.activeElement;
            updateDraftLinks();
            setHidden(entry, hideEntry);
            if (
              focused instanceof HTMLElement &&
              focused.hidden &&
              (focused === entry || draftLinks.contains(focused))
            ) {
              tabControls.get("configuration")?.focus();
            }
          }
        };
        followConfigurationAccess(updateSnapshotAccess);
        currentConfigurationEntry = entry;
      }
      // One card for each part of the tab: the summary, the native document, on a draft the
      // collaboration and safety toggles and Gateway managed mode, and the Gateway channel proxy.
      content.append(
        element(
          "section",
          { className: "agent-card" },
          snapshotHeading ?? element("h2", {}, "Configuration draft"),
          summary(values, details),
          !(draft && (reviewRepositories || agent.repositoryAccess?.githubAppClientId)) &&
            !admitted?.grants &&
            repositoryBindings?.some((binding) => repositoryProfile(binding.profile)?.writes)
            ? element("p", { className: "hint repository-write-access" }, repositoryWriteAccessHelp)
            : null,
        ),
      );
      if (draft) {
        content.append(
          renderDraftConfigurationEditor(context, data),
          data.managedMode.control ??
            element(
              "section",
              { className: "agent-card" },
              element("h2", {}, "Gateway managed mode"),
              element("p", { className: "hint" }, GATEWAY_MANAGED_MODE_ADMINISTRATOR_ONLY),
            ),
        );
      } else {
        if (snapshotDirectSources.length > 0) {
          const isActiveRevision = currentAgent.activeRevisionId === snapshot.id;
          content.append(
            createDirectCredentialWithdrawalPanel(context, {
              agentId: agent.id,
              revisionId: snapshot.id,
              sources: snapshotDirectSources,
              canWithdraw: callerPermissions?.operate !== false,
              isActiveRevision,
              heading: "Direct API credentials",
              intro: isActiveRevision
                ? "Attached template-associated Credential Sources for this active revision. Withdraw a source to revoke runtime access immediately or retire staged credentials."
                : "Attached template-associated Credential Sources recorded on this revision.",
            }),
          );
        }
        content.append(
          element(
            "section",
            { className: "agent-card configuration-document" },
            element("h2", {}, "Settings"),
            element("div", { className: "form-actions" }, currentConfigurationEntry),
            nativeDocument(values, "View admitted native configuration"),
          ),
        );
      }
      content.append(
        element(
          "section",
          { className: "agent-card" },
          element("h2", {}, "Gateway channel proxy"),
          summary(
            values,
            [
              [
                "Network proxy URL (Gateway channels)",
                draft ? data.networkProxy.value : (snapshot.networkProxy?.url ?? "None"),
              ],
              [
                "Proxy Credential Source",
                draft
                  ? data.networkProxy.credential
                  : (snapshot.networkProxy?.credentialSourceId ?? "None"),
              ],
            ],
            false,
          ),
          draft ? data.networkProxy.control : null,
        ),
      );
    }
  }

  // The repository choices read needs Agent update, so a caller whose permission answer denies it
  // reads the saved repository access instead of a refused editor, and is not sent a read that
  // answers 403 (finding 2454). As on Plugins, a caller missing only a grant that each Agent update
  // also checks reads the summary too: no save could keep an edit. An unknown answer keeps the
  // editor.
  function renderRepositoryTab(context: DetailContext, data: DraftDetails) {
    const holder = element("div", {});
    let editor: ReturnType<typeof renderRepositoryEditor> | undefined;
    let shownReason: string | undefined;
    followAgentSaveAccess(context, ({ reason, temporary }) => {
      if (reason === shownReason && holder.firstChild) {
        return;
      }
      shownReason = reason;
      if (editor?.keepEdits(reason)) {
        return;
      }
      if (reason) {
        editor = undefined;
        holder.replaceChildren(repositoryAccessSummary(reason, temporary));
      } else {
        editor = renderRepositoryEditor(context, data);
        holder.replaceChildren(editor.section);
      }
    });
    return holder;
  }

  function gitLabel(access: "read" | "write") {
    return access === "write" ? "Read/write Git" : "Read-only Git";
  }
  function draftRepositorySummary(binding: { repositoryRef: string; profile: string }) {
    const selected = agent.repositoryAccess?.githubAppClientId
      ? agent.repositoryAccess.repositories.find(
          ({ repositoryRef }) => repositoryRef === binding.repositoryRef,
        )
      : undefined;
    const label = selected?.access
      ? gitLabel(selected.access)
      : (repositoryProfile(binding.profile)?.label ?? "Unknown access level");
    return `${selected?.repository ?? binding.repositoryRef} · ${label}`;
  }

  function repositoryAccessSummary(reason: string, temporary: boolean) {
    const bindings = repositorySelections(agent.repositoryAccess);
    return element(
      "section",
      { className: "agent-card" },
      element("h2", {}, "Repository access"),
      element(
        "p",
        { className: "muted" },
        bindings.length
          ? temporary
            ? "The next deployment uses these saved repository selections."
            : "These are the version draft’s repository selections, read-only with your access. The next deployment uses them as saved."
          : "This draft selects no repositories. Network policy may still allow the Agent to clone and fetch public repositories.",
      ),
      bindings.length
        ? element(
            "ul",
            { className: "repository-access-summary" },
            ...bindings.map((binding) => element("li", {}, draftRepositorySummary(binding))),
          )
        : null,
      !agent.repositoryAccess?.githubAppClientId &&
        bindings.some((binding) => repositoryProfile(binding.profile)?.writes)
        ? element("p", { className: "hint repository-write-access" }, repositoryWriteAccessHelp)
        : null,
      element("p", { className: "muted", role: "status" }, reason),
    );
  }

  function renderRepositoryEditor(context: DetailContext, data: DraftDetails) {
    // Drawn only when the permission answer allows Agent saves or is unknown: a caller it denies
    // reads the summary instead (renderRepositoryTab).
    let saveState = "idle";
    const feedback = element("p", { className: "hint", role: "status" }, savedNotice);
    // A refused save is a danger block that takes focus; other notes stay a hint (finding 1966).
    const refuse = (text: string) => {
      setStatusTone(feedback, "danger");
      feedback.textContent = text;
      revealStatus(feedback, feedback.closest("section") ?? undefined);
    };
    // Reload and Cancel reread the Agent and rebuild this tab in place (finding 1445's rest).
    // Set once Reload or Cancel starts rereading; this editor is about to be replaced.
    let reloading = false;
    function rebuild(saved: string, focus?: string) {
      reloading = true;
      update();
      void reloadDraftInPlace(context, { saved, focus });
    }
    const reload = button("Reload draft", () => rebuild("Draft reloaded."));
    const save = button("Save repository access", () => void submit(), {
      tone: "primary",
      disabled: true,
    });
    const cancel = button("Cancel", () => {
      data.setDraftEditorState({
        dirty: false,
        saving: false,
        outcomeUnknown: false,
        reloadRequired: false,
      });
      rebuild("", "Cancel");
    });
    let restricted = false;
    const permission = element("p", { className: "hint" });
    const actions = element("div", { className: "form-actions" }, save, cancel, reload);
    function update() {
      if (reloading) {
        // A Save during the reread would write the edit being discarded, and a late field
        // update (repository choices loading, say) must not enable it again.
        reload.disabled = true;
        cancel.disabled = true;
        save.disabled = true;
        fields?.setDisabled(true);
        return;
      }
      const dirty = Boolean(fields?.isDirty());
      const pending = saveState === "saving";
      const outcomeUnknown = saveState === "uncertain";
      const reloadRequired = saveState === "conflict";
      const locked = saveState !== "idle";
      data.setDraftEditorState({ dirty, saving: pending, outcomeUnknown, reloadRequired });
      save.disabled =
        restricted ||
        locked ||
        !dirty ||
        !fields?.isSettled() ||
        fields.blocksCreate() ||
        ((fields.bindings().length > 0 || fields.scoped()) && !fields.hasValidSelection());
      if (save.getAttribute("aria-busy") !== String(pending)) {
        save.setAttribute("aria-busy", String(pending));
      }
      cancel.disabled = locked;
      reload.hidden = !outcomeUnknown && !reloadRequired;
      // Without repository access in the Installation only removing every repository can be
      // saved (finding 2398). Otherwise the status says so: Save is not offered, and Cancel only
      // to undo an edit (finding 2386).
      // A control hidden while focused would drop focus to the page, so the tab takes it.
      const hide = (control: HTMLButtonElement, hidden: boolean) => {
        if (hidden && document.activeElement === control) {
          tabControls.get(selectedTab)?.focus({ preventScroll: true });
        }
        control.hidden = hidden;
      };
      hide(save, !saveOffered());
      hide(cancel, Boolean(fields?.notConfigured()) && !dirty);
      actions.hidden = save.hidden && cancel.hidden && reload.hidden;
      fields?.setDisabled(locked || restricted);
    }
    const fields = createRepositoryFields(
      context,
      (changed) => {
        if (changed) {
          setStatusTone(feedback, null);
          feedback.textContent = fields.isDirty()
            ? pendingEditGuidance("deploying")
            : "No repository changes to save.";
        }
        update();
      },
      { ...agent, agentId: agent.id },
    );
    showDraftEditorNavigationBlock = (focusFeedback) => {
      // A stale or uncertain save already explains the recovery action.
      if (saveState !== "conflict" && saveState !== "uncertain") {
        setStatusTone(feedback, null);
        feedback.textContent = draftEditorSaving
          ? draftEditorNavigationBlock
          : pendingEditGuidance("leaving this tab");
      }
      focusFeedback?.(feedback);
    };
    function saveOffered() {
      return !fields?.notConfigured() || (fields.isDirty() && fields.bindings().length === 0);
    }
    // While Save is not offered, the guidance names only what the tab offers (finding 2398).
    function pendingEditGuidance(before: string) {
      return saveOffered()
        ? `Save or cancel repository changes before ${before}.`
        : `Remove every repository and save, or cancel repository changes, before ${before}.`;
    }
    async function submit() {
      if (save.disabled || !fields.validate()) {
        return;
      }
      saveState = "saving";
      update();
      let mutationStarted = false;
      let submittedGitHubAccount = false;
      let saved = false;
      try {
        const fresh = await readAgent();
        if (!context.isCurrent() || agentSaveAccess().reason) {
          return;
        }
        if (
          fresh.configurationId !== agent.configurationId ||
          fresh.repositoryAssignmentVersion !== agent.repositoryAssignmentVersion ||
          !sameValue(fresh.repositoryAccess, agent.repositoryAccess)
        ) {
          saveState = "conflict";
          refuse(
            "Repository access changed while you were editing. Reload this draft before saving.",
          );
          return;
        }
        // Fence repository saves against changes after the preflight read.
        const repositoryAccess = fields.access();
        const expectedRepositoryAssignmentVersion = agent.repositoryAssignmentVersion;
        mutationStarted = true;
        submittedGitHubAccount = repositoryAccess.githubInstallationId !== undefined;
        const savedAgent = agentForPage(
          await request(path, {
            method: "PATCH",
            expectedStatus: 200,
            body: {
              configurationId: fresh.configurationId,
              repositoryAccess,
              ...(expectedRepositoryAssignmentVersion && { expectedRepositoryAssignmentVersion }),
            },
          }),
        );
        if (
          savedAgent.configurationReadError ||
          savedAgent.configurationId !== fresh.configurationId ||
          !sameValue(savedAgent.repositoryAccess, repositoryAccess)
        ) {
          throw new Error("The response did not confirm this Agent’s repository access.");
        }
        saved = true;
        fields.recordSuccessfulSave();
        if (context.isCurrent()) {
          data.setDraftEditorState({ dirty: false, saving: false });
          await refreshDraftInPlace({ agent: savedAgent, saved: "Repository access saved." });
        }
      } catch (error) {
        if (!context.isCurrent()) {
          return;
        }
        const failure = requestFailure(error);
        const conflict = failure.status === 409 && failure.code === "RESOURCE_CONFLICT";
        if (failure.status === 401) {
          context.onExpired();
        } else if (
          mutationStarted &&
          conflict &&
          requestErrorDetails(error).some(
            ({ path, code }) =>
              path === "/expectedRepositoryAssignmentVersion" && code === "INVALID_VALUE",
          )
        ) {
          saveState = "conflict";
          refuse("The GitHub account assignment changed. Reload this draft before saving.");
        } else if (submittedGitHubAccount && !saved && conflict) {
          // A changed GitHub approval can leave the assignment version intact. Other
          // conflicts have the same response, so let the editor choose whether to reload.
          refuse(
            "Repository access was not saved. Your edits are still here. Cancel discards them and reloads the GitHub account and repository choices.",
          );
        } else {
          refuse(
            rejectionMessage(
              saved ? error : refusedSave(error, "agent", mutationStarted),
              mutationStarted,
            ),
          );
          if (mutationStarted && !refusedWriteStatuses.includes(failure.status)) {
            saveState = "uncertain";
          }
        }
      } finally {
        if (saveState === "saving") {
          saveState = "idle";
        }
        if (context.isCurrent()) {
          update();
        }
      }
    }
    update();
    return {
      section: element(
        "section",
        { className: "agent-card" },
        fields.section,
        permission,
        actions,
        feedback,
      ),
      keepEdits(reason: string | undefined) {
        if (!fields.isDirty() && saveState === "idle" && !reloading) {
          return false;
        }
        // Keep Cancel and conflict recovery available when access changes mid-edit.
        restricted = Boolean(reason);
        setText(permission, reason ?? "");
        update();
        return true;
      },
    };
  }

  // Edits carried through a save conflict, merged over the Configuration Reload draft reread
  // (finding 1512). Returns the editor draft to open and a note on what was applied.
  function carriedConfigurationDraft(
    context: DetailContext,
    snapshot: Configuration,
    values: OpenClawConfigurationDocument,
  ) {
    const retained = context.drafts.get("configuration") as ConfigurationDraft | undefined;
    if (!retained?.carried) {
      // Refresh can retain the text even when the saved Configuration has changed.
      const current =
        retained?.baseline.id === snapshot.id &&
        retained.baseline.generation === snapshot.generation &&
        !retained.outcomeUnknown &&
        !retained.reloadRequired;
      return {
        retained,
        note: current ? (retained.reviewNote ?? "") : "",
        caret: current && retained.text !== retained.initialText ? retained.caret : undefined,
      };
    }
    const initialText = JSON.stringify(values, null, 2);
    if (retained.baseline?.id !== snapshot.id) {
      context.drafts.forget("configuration");
      return {
        retained: undefined,
        note: "Your Configuration edits were not reapplied: this Agent now uses another Configuration.",
      };
    }
    const merged = carryDocument(
      JSON.parse(retained.initialText),
      JSON.parse(retained.text),
      values,
    );
    const savedBindings = snapshot.secretBindings ?? {};
    const mergedBindings = carryDocument(
      retained.initialSecretBindings ?? savedBindings,
      retained.secretBindings ?? savedBindings,
      savedBindings,
      "/secretBindings",
    );
    const secretBindings = mergedBindings.value as SecretBindings;
    const text = JSON.stringify(merged.value, null, 2);
    if (text === initialText && sameValue(secretBindings, savedBindings)) {
      // Nothing left to apply: a plain reload of the saved Configuration.
      context.drafts.forget("configuration");
      return { retained: undefined, note: "" };
    }
    const shown = (value: unknown) => {
      const json = value === undefined ? "removed" : JSON.stringify(value);
      return json.length > 60 ? `${json.slice(0, 59)}…` : json;
    };
    const allConflicts = [...merged.conflicts, ...mergedBindings.conflicts];
    const conflicts = allConflicts
      .slice(0, 5)
      .map(({ path, saved }) => `${path} (saved: ${shown(saved)})`);
    const more = allConflicts.length > 5 ? ` and ${allConflicts.length - 5} more` : "";
    // Objects where each browser changed other keys are merged, not conflicts, but their keys
    // may belong together, so the note names them (finding 1524).
    const mixed = merged.mixed.slice(0, 5).join(", ");
    const moreMixed = merged.mixed.length > 5 ? ` and ${merged.mixed.length - 5} more` : "";
    return {
      retained: {
        text,
        initialText,
        baseline: { id: snapshot.id, generation: snapshot.generation },
        secretBindings,
        initialSecretBindings: savedBindings,
        outcomeUnknown: false,
        reloadRequired: false,
      },
      note: `Your edits are applied over the reloaded Configuration.${
        conflicts.length
          ? ` Another browser also changed ${conflicts.join(", ")}${more}; yours are shown.`
          : ""
      }${
        mixed
          ? ` Both browsers changed different keys in ${mixed}${moreMixed}; check they still fit together.`
          : ""
      } Review them, then save.`,
    };
  }

  function renderDraftConfigurationEditor(context: DetailContext, data: DraftDetails) {
    const { snapshot, values, setDraftEditorState } = data;
    // Holds the Settings card and the collaboration and safety card: a managed mode save makes
    // both inert, and a save outcome keeps focus that is in either.
    const container = element("div", { className: "configuration-draft-editor" });
    // The JSON editor and its actions. The collaboration and safety toggles below it stay in
    // place while it rerenders, so a toggle keeps focus; the editor keeps its place at the top,
    // where Edit current Configuration brings it into view (finding 2061).
    const body = element("div", {});
    // Each toggle stages its change in the Configuration JSON, through the same draft and save
    // checks as a JSON edit, as Enable gateway password access does.
    const safety = gatewaySafetyControls({
      onChange(next) {
        editor.value = JSON.stringify(next, null, 2);
        if (editing) {
          editor.dispatchEvent(new Event("input"));
        } else {
          // The editor opens above the toggle the reader just used, which stays in view.
          editing = true;
          render();
          (document.activeElement as HTMLElement | null)?.scrollIntoView({ block: "nearest" });
        }
      },
    });
    container.append(
      element(
        "section",
        { className: "agent-card configuration-document" },
        element("h2", {}, "Settings"),
        body,
      ),
      safety.node,
    );
    const {
      retained,
      note: carriedNote,
      caret,
    } = carriedConfigurationDraft(context, snapshot, values);
    const reviewReminder = "Review the merged draft. Saving may replace other changes.";
    let reviewNote = retained ? carriedNote : "";
    let baseline = retained?.baseline ?? { id: snapshot.id, generation: snapshot.generation };
    let editing = Boolean(retained);
    let pending = false;
    let outcomeUnknown = retained?.outcomeUnknown ?? false;
    let reloadRequired = retained?.reloadRequired ?? false;
    let initialText = retained?.initialText ?? JSON.stringify(values, null, 2);
    let initialSecretBindings = structuredClone(
      retained?.initialSecretBindings ?? snapshot.secretBindings ?? {},
    );
    let stagedSecretBindings = structuredClone(retained?.secretBindings ?? initialSecretBindings);
    const editor = element("textarea", {
      id: "configuration-json",
      name: "configuration",
      required: "",
      rows: "18",
      className: "configuration-editor",
      spellcheck: "false",
      "aria-describedby": "configuration-json-hint",
    });
    // Chrome can leave a textarea with selected text offscreen on Tab. Require its
    // input-device information to preserve scripted preventScroll focus.
    editor.addEventListener("focus", (event) => {
      if (!("sourceCapabilities" in event) || !event.sourceCapabilities) {
        return;
      }
      if (document.activeElement !== editor || editor.selectionStart === editor.selectionEnd) {
        return;
      }
      const box = editor.getBoundingClientRect();
      if (box.top >= window.innerHeight || box.bottom <= 0) {
        editor.scrollIntoView({ block: "center", inline: "nearest" });
      }
    });
    // Invalid JSON is reported under the editor, never by the browser's bubble (finding 1903).
    const editorError = fieldError(editor);
    editor.value = retained?.text ?? initialText;
    if (caret !== undefined) {
      // Restore just the caret so typing cannot replace a selection outside the visible area.
      editor.setSelectionRange(caret, caret);
    }
    context.drafts.track("configuration", () =>
      editing
        ? {
            text: editor.value,
            caret: configurationCaret(editor),
            initialText,
            baseline,
            secretBindings: stagedSecretBindings,
            initialSecretBindings,
            reviewNote,
            outcomeUnknown: outcomeUnknown || pending,
            reloadRequired,
          }
        : undefined,
    );
    // An open but unchanged editor is no unsaved work.
    context.drafts.unsavedWhen("configuration", (value) => {
      const draft = value as ConfigurationDraft | undefined;
      return (
        !!draft &&
        (draft.text !== draft.initialText ||
          !sameValue(draft.secretBindings ?? {}, draft.initialSecretBindings ?? {}) ||
          !!draft.outcomeUnknown)
      );
    });
    const shownSavedNotice = savedNotice;
    const feedback = element(
      "p",
      { className: "hint", role: "status", id: "configuration-editor-feedback" },
      retained ? "" : [shownSavedNotice, carriedNote].filter(Boolean).join(" "),
    );
    let feedbackLocked = false;
    // Entering the editor replaces the pressed button; focus moves to the editor (finding 1620).
    function startEditing() {
      editing = true;
      render();
      editor.focus({ preventScroll: true });
    }
    const edit = button("Edit Configuration", startEditing, {
      "data-opens": "configuration-editor",
    });
    const gateway = responseFields(values.gateway);
    const gatewayAuth = responseFields(gateway.auth);
    const password = responseFields(gatewayAuth.password);
    // A saved reference OpenClaw cannot read (no provider, other keys, a provider or allowlist that
    // cannot serve it) stops the Gateway; Configuration save and deployment refuse it with this
    // text, so it does not count as enabled and the button that replaces it stays (finding 3063).
    // A secrets.defaults alias OpenClaw refuses stops it whatever the password, and save refuses
    // any reference the button could write, so the hint names the alias and the button goes
    // (finding 3064).
    const defaultsProblem = secretProviderDefaultsProblem(values.secrets);
    const passwordRequirement = gatewayPasswordRequirement(gatewayAuth.password, values.secrets);
    const usesGeneratedGatewayPassword =
      passwordRequirement === undefined &&
      password.source === "env" &&
      password.id === "OPENCLAW_GATEWAY_PASSWORD";
    // A version admitted from this exact Configuration generation already carries the reference.
    const gatewayPasswordRevision = visibleRevisions.find(
      (revision) =>
        revision.configurationId === snapshot.id &&
        revision.configurationGeneration === snapshot.generation,
    );
    // The reference the button writes, on the default env alias. An allowlist or another source
    // on that alias can leave it unreadable, and save refuses it then, so the hint states why and
    // the button goes.
    const generatedReference = generatedGatewayPasswordReference(values.secrets);
    const generatedRequirement = gatewayPasswordRequirement(generatedReference, values.secrets);
    function gatewayPasswordHint(): string {
      if (defaultsProblem !== undefined) {
        return `Configuration setting ${defaultsProblem.setting} ${defaultsProblem.requirement}. Edit Configuration to fix it before you enable gateway password access.`;
      }
      if (usesGeneratedGatewayPassword) {
        return gatewayPasswordRevision
          ? `Gateway password access is enabled in the saved Configuration and included in v${gatewayPasswordRevision.revision}.`
          : "Gateway password access is enabled in the saved Configuration. Deploy a new version to apply it.";
      }
      if (generatedRequirement !== undefined) {
        return `The generated gateway password reference {source: "env", provider: "${generatedReference.provider}", id: "OPENCLAW_GATEWAY_PASSWORD"} ${generatedRequirement}. Edit Configuration to fix it before you enable gateway password access.`;
      }
      return passwordRequirement === undefined
        ? "Use generated credentials for direct gateway password access. Enable access, save Configuration, then deploy a new version."
        : `Configuration setting gateway.auth.password ${passwordRequirement}. Enable gateway password access to replace it, save Configuration, then deploy a new version.`;
    }
    const enableGatewayPassword = button("Enable gateway password access", () => {
      // Stage the native reference through the same draft and save checks as JSON edits.
      // The Compute Driver delivers the generated value only after deployment.
      editor.value = JSON.stringify(
        {
          ...values,
          gateway: {
            ...gateway,
            auth: {
              ...gatewayAuth,
              password: generatedReference,
            },
          },
        },
        null,
        2,
      );
      startEditing();
    });
    const save = button("Save Configuration", () => void saveConfiguration(), {
      tone: "primary",
    });
    function clearReview() {
      if (reviewNote) {
        setDescription(save, feedback.id, false);
        reviewNote = "";
      }
    }
    const cancel = button("Cancel", () => {
      clearReview();
      baseline = { id: snapshot.id, generation: snapshot.generation };
      initialText = JSON.stringify(values, null, 2);
      initialSecretBindings = structuredClone(snapshot.secretBindings ?? {});
      stagedSecretBindings = structuredClone(initialSecretBindings);
      editing = false;
      editor.value = initialText;
      gatewayCredentialBindings.reset();
      editorError.clear();
      feedback.textContent = "";
      setStatusTone(feedback, null);
      feedback.setAttribute("role", "status");
      reloadRequired = false;
      setDraftEditorState({
        dirty: false,
        saving: false,
        outcomeUnknown: false,
        reloadRequired: false,
      });
      render();
      // Cancel leaves with the editor; its replacement control keeps focus (finding 1446).
      edit.focus();
    });
    const reload = button("Reload draft", () => {
      // After a save conflict the edits are merged over the reread Configuration instead of
      // dropped (finding 1512); an unknown outcome starts from the saved state.
      const carry =
        reloadRequired && !outcomeUnknown && currentDirty() && parseEditor() !== undefined;
      if (carry) {
        const carried = {
          carried: true,
          text: editor.value,
          initialText,
          baseline,
          secretBindings: stagedSecretBindings,
          initialSecretBindings,
        };
        context.drafts.track("configuration", () => carried);
      } else {
        context.drafts.forget("configuration");
      }
      reload.disabled = true;
      void reloadDraftInPlace(context, {
        saved: "Draft reloaded.",
        focus: carry ? ["Save Configuration", "Edit Configuration"] : "Edit Configuration",
      });
    });

    function currentDirty() {
      return (
        editor.value !== initialText || !sameValue(stagedSecretBindings, initialSecretBindings)
      );
    }

    // The toggles show the document a save would keep: the editor's JSON while it is open.
    function syncSafety() {
      const shown = editing ? parseEditor() : values;
      safety.update(shown, safetyUnavailable(shown !== undefined));
    }

    function safetyUnavailable(readable: boolean) {
      if (!editing && configurationReadOnly()) {
        // The read-only note above names the grant to ask for.
        return "These settings are read-only with your access.";
      }
      if (pending) {
        return "Wait for the Configuration save to finish.";
      }
      if (outcomeUnknown || reloadRequired) {
        return "Reload this draft before changing these settings.";
      }
      return readable ? null : "Correct the Configuration JSON to change these settings.";
    }

    function parseEditor(reportInvalid = false) {
      const diagnostic = jsonObjectDiagnostic(editor.value);
      if (diagnostic.kind === "valid") {
        return diagnostic.value;
      }
      if (reportInvalid) {
        // One message, under the editor, which keeps focus so the JSON can be fixed in place.
        editorError.show(diagnostic.message);
        feedback.textContent = "";
        feedbackLocked = true;
        if (diagnostic.kind === "invalid-json" && diagnostic.offset !== undefined) {
          // Set the caret before focus so the browser scrolls it into view.
          editor.setSelectionRange(diagnostic.offset, diagnostic.offset);
          editor.focus();
          revealEditorError(editor);
        } else {
          editor.focus();
        }
      }
      return undefined;
    }

    const bindingFieldsHost = element("div", {});
    let bindingFields: HTMLFieldSetElement | undefined;
    let bindingSignature = "";
    let bindingGeneration = 0;
    let previousSlackKeys = new Set(slackCredentialBindingKeys(values));
    const gatewayCredentialBindings = createConfigurationCredentialBindings(context, {
      bindings: () => stagedSecretBindings,
      excludedKeys: () => slackCredentialBindingKeys(parseEditor()),
      disabled: () => pending || outcomeUnknown || reloadRequired || configurationReadOnly(),
      onChange(key, binding) {
        stagedSecretBindings = changeConfigurationBinding(stagedSecretBindings, key, binding);
        feedbackLocked = false;
      },
      onStateChange: () => updateState(),
    });
    function refreshBindingFields() {
      const nextValues = parseEditor();
      const keys = slackCredentialBindingKeys(nextValues);
      if (nextValues !== undefined) {
        const retainedBindings = { ...stagedSecretBindings };
        for (const key of previousSlackKeys) {
          if (
            !keys.includes(key) &&
            !sameValue(retainedBindings[key], initialSecretBindings[key])
          ) {
            const original = initialSecretBindings[key];
            if (original) {
              retainedBindings[key] = original;
            } else {
              delete retainedBindings[key];
            }
          }
        }
        stagedSecretBindings = retainedBindings;
        previousSlackKeys = new Set(keys);
      }
      const pickerKeys = slackCredentialBindingKeys(nextValues);
      const excluded = pickerKeys.filter(
        (key) =>
          !deniedBindingKeys().includes(key) &&
          slackSourceForBinding(initialSecretBindings[key], namespaceId) &&
          sameValue(stagedSecretBindings[key], initialSecretBindings[key]),
      );
      const signature = JSON.stringify(pickerKeys.filter((key) => !excluded.includes(key)));
      if (signature === bindingSignature && bindingFields) {
        return;
      }
      bindingSignature = signature;
      const generation = ++bindingGeneration;
      bindingFields = createSlackCredentialBindingFields(context, {
        values: nextValues,
        bindings: stagedSecretBindings,
        currentBindings: initialSecretBindings,
        excludeKeys: excluded,
        disabled: pending || outcomeUnknown || reloadRequired || configurationReadOnly(),
        onChange(key, binding) {
          if (generation !== bindingGeneration || !editing || !context.isCurrent()) {
            return;
          }
          stagedSecretBindings = changeConfigurationBinding(stagedSecretBindings, key, binding);
          feedbackLocked = false;
          updateState();
        },
      });
      bindingFieldsHost.replaceChildren(bindingFields);
    }

    function missingEditedBindings() {
      return slackCredentialBindingKeys(parseEditor()).filter(
        (key) => !slackSourceForBinding(stagedSecretBindings[key], namespaceId),
      );
    }

    const proxySaveReason = element("p", {
      className: "hint",
      id: "configuration-save-proxy-reason",
      hidden: true,
    });
    function retainedDenials() {
      const denied = deniedConfigurationSourceIds();
      return Object.entries(stagedSecretBindings).flatMap(([key, binding]) =>
        binding && denied.includes(binding.source.id) ? [key] : [],
      );
    }
    let configurationReady = false;
    function updateSaveAvailability() {
      const reason = configurationReady ? networkProxyNavigationBlock : null;
      setText(proxySaveReason, reason ?? "");
      setHidden(proxySaveReason, !reason);
      // Only a proxy hold stays focusable. Pending saves must keep their native busy state.
      setUnavailable(save, Boolean(reason), proxySaveReason);
      save.disabled = !configurationReady;
    }
    data.networkProxy.refreshConfigurationSave = updateSaveAvailability;
    function updateState() {
      gatewayCredentialBindings.refresh();
      const dirty = editing && (currentDirty() || !gatewayCredentialBindings.valid());
      setDraftEditorState({
        dirty,
        saving: pending || gatewayCredentialBindings.pending(),
        outcomeUnknown,
        reloadRequired,
      });
      const missingBindings = missingEditedBindings();
      const retained = retainedDenials();
      configurationReady =
        dirty &&
        !pending &&
        !outcomeUnknown &&
        !reloadRequired &&
        !configurationReadOnly() &&
        !bindingCheck.reason &&
        gatewayCredentialBindings.valid() &&
        retained.length === 0 &&
        missingBindings.length === 0;
      updateSaveAvailability();
      if (bindingFields) {
        bindingFields.disabled =
          pending || outcomeUnknown || reloadRequired || configurationReadOnly();
      }
      // A save in flight is busy, not unavailable: the progress cursor (finding 1927). Written
      // only on a change, so a rerender is no DOM mutation.
      if (save.getAttribute("aria-busy") !== String(pending)) {
        save.setAttribute("aria-busy", String(pending));
      }
      cancel.disabled =
        pending || gatewayCredentialBindings.pending() || outcomeUnknown || reloadRequired;
      edit.disabled = pending || outcomeUnknown;
      enableGatewayPassword.disabled = pending || outcomeUnknown || reloadRequired;
      editor.readOnly = pending || outcomeUnknown || reloadRequired;
      syncSafety();
      let reviewMessage = "";
      if (reviewNote) {
        // An unconfirmed permission check hides the saved values; only a denial retires them.
        const confirmed =
          callerPermissions !== unconfirmedPermissions &&
          isAgentPermissionSummary(callerPermissions);
        if (confirmed && (!callerPermissions?.configurationRead || configurationReadOnly())) {
          reviewNote = reviewReminder;
        }
        if (configurationReady && !feedbackLocked) {
          reviewMessage = [shownSavedNotice, confirmed ? reviewNote : reviewReminder]
            .filter(Boolean)
            .join(" ");
        }
        setDescription(save, feedback.id, Boolean(reviewMessage));
      }
      if (outcomeUnknown) {
        setStatusTone(feedback, "danger");
        feedback.textContent =
          "Outcome unknown. Configuration may have been saved. Reload this draft before saving again.";
        feedbackLocked = true;
      } else if (reloadRequired) {
        if (!feedbackLocked) {
          setStatusTone(feedback, "danger");
          feedback.textContent = "Reload this draft before saving again.";
        }
        feedbackLocked = true;
      } else if (pending) {
        if (!feedbackLocked) {
          feedback.textContent = "Checking Configuration…";
        }
      } else if (bindingCheck.reason && !feedbackLocked) {
        setText(feedback, bindingCheck.reason);
      } else if (retained.length && !feedbackLocked) {
        setText(
          feedback,
          `Replace or remove ${retained.join(", ")} before saving. You need operate permission on each Credential Source you keep.`,
        );
      } else if (dirty) {
        if (!feedbackLocked) {
          setText(
            feedback,
            missingBindings.length
              ? `Choose a ready static Credential Source for ${missingBindings.join(", ")} before saving Configuration.`
              : reviewMessage || "Save or cancel these Configuration edits before deploying.",
          );
        }
      } else if (!pending && editing) {
        if (!feedbackLocked) {
          feedback.textContent = "No Configuration changes to save.";
        }
      }
    }

    editor.addEventListener("input", () => {
      editorError.clear();
      feedback.textContent = "";
      setStatusTone(feedback, null);
      feedback.setAttribute("role", "status");
      if (editor.value !== retained?.text) {
        clearReview();
      }
      feedbackLocked = false;
      reloadRequired = false;
      refreshBindingFields();
      updateState();
    });
    showDraftEditorNavigationBlock = (focusFeedback) => {
      if (draftEditorNavigationBlock) {
        setStatusTone(feedback, null);
        feedback.setAttribute("role", "status");
        feedback.textContent = draftEditorNavigationBlock;
        feedbackLocked = true;
        focusFeedback?.(feedback);
      }
    };

    async function saveConfiguration() {
      if (bindingCheck.reason || networkProxyNavigationBlock || !configurationReady) {
        return;
      }
      const nextValues = parseEditor(true);
      if (nextValues === undefined) {
        updateState();
        return;
      }
      const nextBindings = sameValue(stagedSecretBindings, initialSecretBindings)
        ? undefined
        : stagedSecretBindings;
      pending = true;
      setStatusTone(feedback, null);
      feedback.setAttribute("role", "status");
      feedback.textContent = "Checking Configuration…";
      feedbackLocked = true;
      const saveFocused = document.activeElement === save;
      updateState();
      // Save is disabled while it runs; its status takes focus so a keyboard reader is not
      // dropped to the page, as Deploy's does (finding 1646).
      if (saveFocused) {
        focusSaveOutcome(container, [], feedback);
      }
      let mutationStarted = false;
      let configurationSaved = false;
      let refusedInEditor = false;
      try {
        const [freshAgent, freshConfig] = await Promise.all([
          readAgent(),
          readConfiguration(baseline.id),
        ]);
        if (!context.isCurrent()) {
          return;
        }
        assertReadableConfiguration(freshAgent);
        if (
          freshAgent.configurationId !== baseline.id ||
          freshConfig.generation !== baseline.generation
        ) {
          clearReview();
          // An alert before its text is written (finding 2010).
          setStatusTone(feedback, "danger");
          feedback.textContent = CONFIGURATION_CHANGED;
          feedbackLocked = true;
          reloadRequired = true;
          return;
        }
        if (bindingCheck.reason || configurationReadOnly() || retainedDenials().length) {
          feedbackLocked = false;
          feedback.textContent = configurationReadOnly() ? CONFIGURATION_READ_ONLY : "";
          return;
        }
        mutationStarted = true;
        await saveConfigurationEdit(freshConfig, nextValues, nextBindings);
        configurationSaved = true;
        clearReview();
        if (context.isCurrent()) {
          context.drafts.forget("configuration");
          await refreshDraftInPlace({
            saved: "Configuration saved.",
            focus: "Edit Configuration",
          });
        }
      } catch (error) {
        if (!context.isCurrent()) {
          return;
        }
        const { status } = requestFailure(error);
        // After an access refusal, never repeat the saved values from the earlier review.
        if (reviewNote && (status === 403 || status === 404)) {
          reviewNote = reviewReminder;
        }
        if (status === 401) {
          context.onExpired();
          return;
        }
        if (!mutationStarted && status === 403) {
          retireSaveRead(
            error,
            rejectionMessage(refusedSave(error, "configuration", false), false),
          );
          return;
        }
        // Every refusal below is a danger block: an alert before its text is written.
        feedback.setAttribute("role", "alert");
        if (!configurationSaved) {
          const sourceBound = Object.values(stagedSecretBindings).some(
            ({ source }) => source.kind === "credential_source",
          );
          refusedSave(
            error,
            "configuration",
            mutationStarted,
            sourceBound ? namedDenial(error) : undefined,
          );
        }
        if (isStaleGeneration(error) && mutationStarted && !configurationSaved) {
          clearReview();
          setStatusTone(feedback, "danger");
          feedback.textContent = CONFIGURATION_CHANGED;
          feedbackLocked = true;
          reloadRequired = true;
          return;
        }
        // The edited JSON holds the refused channel reference (finding 2319). Like invalid JSON,
        // it gets one message, under the editor, which takes focus (finding 2494). This editor
        // stages any missing Slack Source binding beside the JSON so both can save together.
        const channelRefusal = channelBindingRefusal(error);
        if (channelRefusal !== undefined) {
          editorError.show(
            channelMissingBindingRefusal(channelRefusal)
              ? `${channelRefusal} ${CHANNEL_BINDING_CONSOLE_REMEDY}`
              : channelRefusal,
          );
          setStatusTone(feedback, null);
          feedback.textContent = "";
          refusedInEditor = true;
        } else {
          setStatusTone(feedback, "danger");
          feedback.textContent =
            configurationConflictMessage(error, mutationStarted && !configurationSaved) ??
            rejectionMessage(error, mutationStarted);
        }
        feedbackLocked = true;
        outcomeUnknown = mutationStarted && !refusedWriteStatuses.includes(status);
        // A definite refusal leaves the same merge to review after Refresh.
        if (outcomeUnknown) {
          clearReview();
        }
      } finally {
        if (context.isCurrent()) {
          pending = false;
          updateState();
          // A conflict keeps the same editor. Rebuilding it detaches a reader's focused
          // textarea and deactivates its selection before recovery can check focus.
          if (reloadRequired && body.contains(editor)) {
            reload.id = "configuration-conflict-reload";
            cancel.after(reload);
          } else {
            render();
          }
          const refused = feedback.dataset.tone === "danger";
          feedback.setAttribute("role", refused ? "alert" : "status");
          const focusMoved =
            reloadRequired &&
            document.activeElement?.isConnected &&
            document.activeElement !== document.body &&
            document.activeElement !== feedback;
          if (refusedInEditor && container.isConnected) {
            editor.focus({ preventScroll: true });
            editor.scrollIntoView({ block: "nearest" });
          } else if (container.isConnected && refused && !outcomeUnknown && !reloadRequired) {
            // A refusal Reload cannot fix (a 403, say) is an alert that takes focus and comes
            // into view; under the fold, nothing seemed to happen (finding 1991).
            revealStatus(feedback, container);
          } else if (container.isConnected && !focusMoved) {
            // A conflict or failure leaves Reload draft (or Save again) as the next step
            // (finding 1481).
            focusSaveOutcome(container, [reload, save], feedback);
            if (refused && container.contains(document.activeElement)) {
              feedback.scrollIntoView({ block: "nearest" });
            }
          }
        }
      }
    }

    let shownReadOnly = false;
    const readOnlyHint = element("p", { className: "hint" }, CONFIGURATION_READ_ONLY);
    function render() {
      shownReadOnly = !editing && configurationReadOnly();
      syncSafety();
      if (shownReadOnly) {
        // A reader views the saved JSON; no editor whose Save would answer 403 (finding 2421).
        body.replaceChildren(
          readOnlyHint,
          nativeDocument(values, "View native Configuration"),
          ...(feedback.textContent ? [feedback] : []),
        );
        return;
      }
      if (!editing) {
        body.replaceChildren(
          element("p", { className: "hint" }, gatewayPasswordHint()),
          element(
            "div",
            { className: "form-actions" },
            edit,
            usesGeneratedGatewayPassword ||
              defaultsProblem !== undefined ||
              generatedRequirement !== undefined
              ? null
              : enableGatewayPassword,
          ),
          nativeDocument(values, "View native Configuration"),
          ...(feedback.textContent ? [feedback] : []),
        );
        return;
      }
      refreshBindingFields();
      updateState();
      body.replaceChildren(
        element(
          "div",
          { className: "form-field" },
          element("label", { for: "configuration-json" }, "Configuration JSON"),
          editor,
          editorError.node,
          element(
            "p",
            { className: "hint", id: "configuration-json-hint" },
            "Edit native JSON values for future deployments. New Slack credential references need Source bindings below; other saved bindings are preserved.",
          ),
        ),
        bindingFieldsHost,
        gatewayCredentialBindings.section,
        proxySaveReason,
        element(
          "div",
          { className: "form-actions" },
          save,
          cancel,
          outcomeUnknown || reloadRequired ? reload : null,
        ),
        feedback,
      );
    }

    render();
    // An answer that lands after this view changes whether it is read-only (finding 2421).
    followConfigurationAccess(() => {
      if (!context.isCurrent()) {
        return;
      }
      if (editing) {
        refreshBindingFields();
        updateState();
      } else if (configurationReadOnly() !== shownReadOnly) {
        render();
      }
    });
    return container;
  }

  view.append(dangerZone);
  context.setTabNavigation((next, onBlocked) => {
    const nextRevision = next.searchParams.get("revision") ?? agent.activeRevisionId ?? "draft";
    const requestedTab = next.searchParams.get("tab");
    // Let the Access panel normalize a History entry after its policy read was refused.
    const nextTab = requestedTab === "access" && sharingTab ? "access" : availableTab(requestedTab);
    if (
      !context.isCurrent() ||
      deleting ||
      next.pathname !== url.pathname ||
      next.searchParams.has("reviewRepositories") !== reviewRequested ||
      next.searchParams.get("namespace") !== namespaceId
    ) {
      return false;
    }
    if (nextRevision === selected && nextTab === selectedTab) {
      if (normalizingTabLink) {
        return true;
      }
      // The page's own reloads (a retry, a draft re-read) rebuild it: a share waits for them too.
      if (!sharingWrite && !automationWrite) {
        return false;
      }
      showLeaveBlock();
      return true;
    }
    if (draftEditorBlocksNavigation()) {
      showLeaveBlock(
        selectedTab === "repositories" && !draftWriteInFlight() ? onBlocked : undefined,
      );
      // A recovery link refused here would look dead again: its refusal shows with the editor.
      if (takeLinkedVersionView(linkedKey(nextRevision, nextTab))?.open) {
        openVersionDetail({ animate: true });
      }
      return "blocked";
    }
    if (nextRevision !== selected || accessChanged) {
      return false;
    }
    const linked = takeLinkedVersionView(linkedKey(nextRevision, nextTab));
    if (
      reviewRepositories &&
      [selectedTab, nextTab].some((tab) => tab === "repositories" || tab === "policy")
    ) {
      // Draft actions stay mounted across tabs, including any outstanding policy read.
      repositoryReviewGeneration += 1;
      repositoryReview = undefined;
    }
    configureRepositories =
      nextTab === "repositories" && next.searchParams.get("repositoryAccess") === "1";
    selectedTab = nextTab;
    showTabNotice(unavailableTabNotice(requestedTab));
    void renderTab({ activated: true });
    // Logs scrolls to its output once that has loaded.
    if (linked?.open && nextTab !== "logs") {
      openVersionDetail({ animate: true, ...linked.open });
    }
    return true;
  });
  updateDetailAccess();
  if (selectedTab === "workspace") {
    void loadOverview();
  } else {
    details ??= loadDetails();
  }
  await renderTab();
  return agent;
}
